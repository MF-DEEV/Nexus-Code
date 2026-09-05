/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The whole-workspace search, from the outside.
//
// Everything about how it is built is in here; everything about how it decides is in `pure/index`.
// Three things about the shape of this are deliberate and worth stating, because each of them is a
// decision that could reasonably have gone the other way.
//
// **Nothing starts on its own.** The index is built the first time somebody asks a question of it,
// or asks for it by name from the command palette - never on activation. This extension already
// holds that line elsewhere for the same reason: the dependency graph is reached lazily so that
// merely opening the chat panel does not set a whole-workspace scan going.
//
// **The lexical half needs no model, so it comes first and answers on its own.** A first build gets
// through the reading and chunking in seconds and search works from that moment; the embedder fills
// in behind it, over minutes, and the rung the answer came from is reported rather than smoothed
// over. Copilot documents its own ladder in the same way, and the reason to copy the habit is that a
// lexical-only search answers a question full of identifiers just as well and a question phrased in
// prose much worse - a reader who knows which one they got can rephrase.
//
// **The build yields to the panel.** Ollama serves one request at a time per model, and loading an
// embedder evicts whatever the panel was chatting with. An index that quietly makes every answer pay
// a cold model load is worse than no index, so the builder waits while an answer is streaming.

import * as vscode from 'vscode';
import { EmbedModelChooser, NoEmbedModel, describeNoEmbedModel } from './index/embedModel';
import { IndexStore, sha256 } from './index/indexStore';
import { Bm25Doc, buildBm25, emptyBm25, Bm25Index, searchBm25 } from './pure/index/bm25';
import { CHUNKER_VERSION, chunkFile } from './pure/index/chunk';
import { queryText, documentText, storedDims, profileFor } from './pure/index/embedProfiles';
import { idsOf, rrf } from './pure/index/fuse';
import { MAX_FILE_BYTES, normalisePath, parseGitignore, shouldIndex } from './pure/index/ignore';
import { StoredChunk } from './pure/index/manifest';
import { Hit, Rung, mergeHits } from './pure/index/retrieval';
import { TextStore } from './pure/index/textStore';
import { cosineTop, l2Normalise, truncateMrl } from './pure/index/vectors';
import { ModelRouter } from './providers/modelRouter';

/** How many chunks go to the embedder at once. Small enough that one failure is cheap. */
const EMBED_BATCH = 64;
/** How many files are read at once. Each read crosses the extension-host boundary. */
const READ_CONCURRENCY = 64;
/** How long a file has to stay unedited before its change is folded into the index. */
const SETTLE_MS = 3000;
/** Past this many pending changes the index is stale rather than nearly right. */
const MOST_PENDING = 500;
/** How long a question may wait for its own vector before the answer goes out lexical-only. */
const QUERY_PATIENCE_MS = 1500;

export interface IndexState {
	/** False where there is nothing to index or nowhere to keep it. */
	readonly available: boolean;
	readonly building: boolean;
	readonly files: number;
	readonly chunks: number;
	readonly embedded: number;
	readonly rung: Rung;
	readonly model?: string;
	/** Why the rung is what it is, in words, where that is not obvious. */
	readonly note?: string;
	readonly stale: boolean;
}

export interface SearchOutcome {
	readonly hits: Hit[];
	readonly rung: Rung;
	/** False where no word of the question appears anywhere - the hits are guesses at meaning. */
	readonly literal: boolean;
}

interface FileRange {
	readonly sha: string;
	readonly first: number;
	readonly count: number;
}

export class RepoIndex implements vscode.Disposable {

	private readonly store: IndexStore;
	private readonly chooser: EmbedModelChooser;
	private readonly changed = new vscode.EventEmitter<IndexState>();
	readonly onDidChangeState = this.changed.event;

	private readonly disposables: vscode.Disposable[] = [];

	/** Paths in the order their chunks appear, and where each one's chunks are. */
	private order: string[] = [];
	private files = new Map<string, FileRange>();
	private chunks: StoredChunk[] = [];
	private texts = TextStore.of([]);
	private vectors: Float32Array = new Float32Array(0);
	private lexical: Bm25Index = emptyBm25();
	private dims = 0;
	private embedded = 0;
	private model = '';
	private note: string | undefined;
	private sealed = true;

	private loading: Promise<void> | undefined;
	private building: Promise<void> | undefined;
	private cancellation: vscode.CancellationTokenSource | undefined;
	/**
	 * Resolved once the half of a build that needs no model has finished.
	 *
	 * The reason there is a second promise here rather than one: a build is two builds. Reading and
	 * chunking the workspace takes about a second and answers questions from that moment; embedding
	 * every chunk took 409 seconds when it was measured on this repository, and takes an hour on a
	 * large one. Anybody asking a question waits for the first and must never wait for the second -
	 * so `ensure` waits on this, and the vectors fill in behind whoever asked.
	 *
	 * Starts resolved, because a window whose index is already loaded is a window with nothing to
	 * wait for.
	 */
	private wordsReady: Promise<void> = Promise.resolve();
	private holds = 0;
	private pending = new Set<string>();
	private settle: NodeJS.Timeout | undefined;
	private stale = false;

	constructor(
		context: vscode.ExtensionContext,
		private readonly provider: ModelRouter,
	) {
		this.store = new IndexStore(context.storageUri);
		this.chooser = new EmbedModelChooser(provider);

		this.disposables.push(vscode.workspace.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration('nexusAi.index')) {
				this.chooser.forget();
				// Every setting here changes what the pieces are or what a vector means, so the
				// index built under the old one is not a smaller version of the right answer.
				void this.discard();
			}
		}));
	}

	dispose(): void {
		this.cancellation?.cancel();
		if (this.settle) {
			clearTimeout(this.settle);
		}
		for (const one of this.disposables) {
			one.dispose();
		}
		this.changed.dispose();
	}

	/**
	 * Whether a search asked of this index could answer at all.
	 *
	 * Deliberately not `state().available`, and the difference is the whole of a bug. `available`
	 * means *there is somewhere to keep an index and something to put in it*, and the status bar
	 * depends on it staying true while indexing is switched off - that is how it says so. Whether a
	 * search can answer is a different question, and it includes the setting: with `index.enabled`
	 * off, `ensure` returns at once, every search comes back `none`, and a tool offered on the
	 * strength of `available` is a tool that spends a step to refuse.
	 */
	searchable(): boolean {
		return this.enabled();
	}

	state(): IndexState {
		return {
			available: this.store.available && (vscode.workspace.workspaceFolders?.length ?? 0) > 0,
			building: this.building !== undefined,
			files: this.files.size,
			chunks: this.chunks.length,
			embedded: this.embedded,
			rung: this.chunks.length === 0 ? 'none' : (this.embedded > 0 ? 'hybrid' : 'lexical'),
			model: this.model || undefined,
			note: this.note,
			stale: this.stale,
		};
	}

	/**
	 * Stops the builder from taking the model out from under an answer.
	 *
	 * Held by the panel for as long as it is streaming. Dispose to let go; a hold that is never let
	 * go stops indexing for the session, which is why the panel takes it in a `finally`.
	 */
	hold(): vscode.Disposable {
		this.holds++;
		let released = false;
		return {
			dispose: () => {
				if (!released) {
					released = true;
					this.holds--;
				}
			},
		};
	}

	/**
	 * Builds if there is nothing usable yet, and waits only for the half that needs no model.
	 *
	 * The build is deliberately **not** awaited. It used to be, and the comment above it already
	 * said this - which is how the gap survived: with no embedding model on the machine `embedAll`
	 * returns at once and the two are indistinguishable, and with one installed the first question
	 * asked of a cold index blocked until every chunk had a vector. Their own measurement of that
	 * wait is 409 seconds. The agent's `search_codebase` made it worse than slow: the panel holds
	 * the model for the length of a run, `embedAll` waits on that hold, and the tool call waited on
	 * the embedder - a run that never finished, on a step that only wanted the words.
	 */
	async ensure(): Promise<void> {
		if (!this.enabled()) {
			return;
		}
		this.loading ??= this.load();
		await this.loading;
		if (this.chunks.length === 0 && !this.building) {
			void this.build();
		}
		await this.wordsReady;
	}

	/** Throws the index away and builds it again from nothing. */
	async rebuild(): Promise<void> {
		await this.discard();
		this.chooser.forget();
		await this.ensure();
	}

	/**
	 * The best passages for a question.
	 *
	 * Two retrievers, fused by rank rather than by score, and the semantic one is raced against the
	 * same patience the rest of this extension uses for anything that crosses a boundary. A cold
	 * embedder takes seconds to load; a question does not wait for it, it answers on the words and
	 * says that is what it did.
	 */
	async search(query: string, limit: number, signal?: AbortSignal): Promise<SearchOutcome> {
		await this.ensure();
		if (this.chunks.length === 0) {
			return { hits: [], rung: 'none', literal: false };
		}

		const words = searchBm25(this.lexical, query, limit * 4);
		const lists = [idsOf(words)];

		if (this.dims > 0 && this.embedded > 0) {
			const semantic = await this.searchSemantic(query, limit * 4, signal);
			if (semantic) {
				lists.push(semantic);
			}
		}

		const fused = rrf(lists, limit * 2);
		const hits = mergeHits(fused.map(one => this.hitOf(one.id))).slice(0, limit);
		return { hits, rung: this.state().rung, literal: words.length > 0 };
	}

	private async searchSemantic(query: string, limit: number, signal?: AbortSignal): Promise<number[] | undefined> {
		const timeout = AbortSignal.timeout(QUERY_PATIENCE_MS);
		const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
		try {
			const [vector] = await this.provider.embed(this.model, [queryText(this.model, query)], combined, {
				contextWindow: profileFor(this.model).contextTokens,
				truncate: true,
				keepAlive: '5m',
			});
			if (!vector) {
				return undefined;
			}
			const asked = truncateMrl(l2Normalise(vector), this.dims);
			return idsOf(cosineTop(this.vectors, this.dims, this.chunks.length, asked, limit));
		} catch {
			// Not reachable, not loaded in time, or cancelled. The words half already answered.
			return undefined;
		}
	}

	private hitOf(id: number): Hit {
		const chunk = this.chunks[id];
		return { path: chunk.path, symbol: chunk.symbol, startLine: chunk.startLine, endLine: chunk.endLine };
	}

	// --- Building -------------------------------------------------------------------------------

	private enabled(): boolean {
		return vscode.workspace.getConfiguration('nexusAi').get<boolean>('index.enabled', true)
			&& this.store.available
			&& (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
	}

	private folders(): string[] {
		return (vscode.workspace.workspaceFolders ?? []).map(one => one.uri.toString()).sort();
	}

	private async load(): Promise<void> {
		const chosen = await this.chooser.chosen();
		this.setModel(chosen);
		const loaded = await this.store.load(this.model, this.folders());
		if (!loaded) {
			return;
		}
		const texts = await this.store.loadTexts();
		if (!texts || texts.count !== loaded.chunks.length) {
			// The lexical index cannot be updated without them, and an index that cannot be updated
			// would go quietly stale. Better to build again than to be right only until the next save.
			await this.store.clear();
			return;
		}
		this.chunks = [...loaded.chunks];
		this.texts = texts;
		this.vectors = loaded.vectors;
		this.lexical = loaded.lexical;
		this.dims = loaded.manifest.dims;
		this.embedded = loaded.manifest.embedded;
		this.sealed = loaded.manifest.vectorsSha256 !== '';
		this.files = new Map(Object.entries(loaded.manifest.files));
		this.order = [...this.files.keys()];
		this.watch();
		this.announce();
		if (!this.sealed || this.embedded < this.chunks.length) {
			// A build that was interrupted resumes rather than starting over: everything already
			// embedded stays embedded.
			void this.build();
		}
	}

	private setModel(chosen: string | NoEmbedModel): void {
		if (chosen === 'offline' || chosen === 'none-capable') {
			this.model = '';
			this.note = describeNoEmbedModel(chosen);
		} else {
			this.model = chosen;
			this.note = undefined;
		}
	}

	private async discard(): Promise<void> {
		this.cancellation?.cancel();
		await this.store.clear();
		this.order = [];
		this.files = new Map();
		this.chunks = [];
		this.texts = TextStore.of([]);
		this.vectors = new Float32Array(0);
		this.lexical = emptyBm25();
		this.dims = 0;
		this.embedded = 0;
		this.stale = false;
		this.loading = undefined;
		this.announce();
	}

	private build(): Promise<void> {
		this.building ??= this.runBuild().finally(() => {
			this.building = undefined;
			this.announce();
		});
		return this.building;
	}

	private async runBuild(): Promise<void> {
		this.cancellation?.cancel();
		const cancellation = new vscode.CancellationTokenSource();
		this.cancellation = cancellation;
		const token = cancellation.token;
		// Assigned before the first `await`, so a caller that starts a build and then waits on this
		// cannot slip between the two and wait on the *previous* build's promise instead.
		let wordsDone = () => { };
		this.wordsReady = new Promise<void>(resolve => { wordsDone = resolve; });
		this.announce();

		try {
			if (this.chunks.length === 0) {
				await this.collect(token);
			}
			// Settled here whatever happened next, including a cancellation and including a failure:
			// a question waiting on the words has to be released even when there turn out to be
			// none, or the panel hangs on the one path where it can say least about why.
			wordsDone();
			if (token.isCancellationRequested) {
				return;
			}
			await this.embedAll(token);
		} catch (error) {
			this.note = error instanceof Error ? error.message : String(error);
			this.announce();
		} finally {
			wordsDone();
			cancellation.dispose();
			if (this.cancellation === cancellation) {
				this.cancellation = undefined;
			}
		}
	}

	/** Reads and cuts the whole workspace. No model is involved, and search works once it is done. */
	private async collect(token: vscode.CancellationToken): Promise<void> {
		const configuration = vscode.workspace.getConfiguration('nexusAi');
		const maxFiles = configuration.get<number>('index.maxFiles', 5000);
		const maxBytes = configuration.get<number>('index.maxFileBytes', MAX_FILE_BYTES);
		const exclude = configuration.get<string>('index.exclude', '');
		const ignored = await this.gitignores();

		const found = await vscode.workspace.findFiles('**/*', exclude || null, maxFiles * 4);
		const wanted = found
			.map(uri => ({ uri, path: normalisePath(vscode.workspace.asRelativePath(uri, false)) }))
			// The size is not known yet, so the name is what filters here; the byte length is
			// checked after the read, which costs one round trip instead of two.
			.filter(one => shouldIndex(one.path, 1, ignored, maxBytes))
			.sort((left, right) => left.path.localeCompare(right.path))
			.slice(0, maxFiles);

		const order: string[] = [];
		const files = new Map<string, FileRange>();
		const chunks: StoredChunk[] = [];
		const texts: string[] = [];

		for (let at = 0; at < wanted.length && !token.isCancellationRequested; at += READ_CONCURRENCY) {
			const batch = wanted.slice(at, at + READ_CONCURRENCY);
			const read = await Promise.all(batch.map(async one => {
				try {
					const bytes = await vscode.workspace.fs.readFile(one.uri);
					return bytes.byteLength <= maxBytes ? { one, bytes } : undefined;
				} catch {
					return undefined;
				}
			}));
			for (const entry of read) {
				if (!entry) {
					continue;
				}
				const text = new TextDecoder().decode(entry.bytes);
				const cut = chunkFile(entry.one.path, text);
				if (cut.length === 0) {
					continue;
				}
				order.push(entry.one.path);
				files.set(entry.one.path, { sha: sha256(entry.bytes), first: chunks.length, count: cut.length });
				for (const piece of cut) {
					chunks.push({
						path: entry.one.path,
						symbol: piece.symbol,
						kind: piece.kind,
						startLine: piece.startLine,
						endLine: piece.endLine,
					});
					texts.push(piece.text);
				}
			}
			this.files = files;
			this.chunks = chunks;
			this.announce();
			await breathe();
		}
		if (token.isCancellationRequested) {
			return;
		}

		this.order = order;
		this.files = files;
		this.chunks = chunks;
		this.texts = TextStore.of(texts);
		this.lexical = buildBm25(chunks.map((chunk, index) => docOf(chunk, texts[index])));
		this.dims = 0;
		this.embedded = 0;
		this.vectors = new Float32Array(0);
		this.sealed = false;
		this.stale = false;
		this.watch();
		await this.persist();
		this.announce();
	}

	/** Fills in the vectors, batch by batch, yielding to anything the panel is doing. */
	private async embedAll(token: vscode.CancellationToken): Promise<void> {
		if (!this.model || this.chunks.length === 0) {
			await this.persist(true);
			return;
		}
		const profile = profileFor(this.model);
		let since = Date.now();

		for (let at = 0; at < this.chunks.length && !token.isCancellationRequested;) {
			if (this.embeddedAt(at)) {
				at++;
				continue;
			}
			await this.whenFree(token);
			if (token.isCancellationRequested) {
				return;
			}

			const batch: number[] = [];
			for (let index = at; index < this.chunks.length && batch.length < EMBED_BATCH; index++) {
				if (!this.embeddedAt(index)) {
					batch.push(index);
				}
			}
			const asked = batch.map(index => documentText(this.model, this.chunks[index].path, this.texts.at(index)));
			const vectors = await this.provider.embed(this.model, asked, toSignal(token), {
				contextWindow: profile.contextTokens,
				truncate: true,
				keepAlive: '5m',
			});

			if (this.dims === 0) {
				this.dims = storedDims(this.model, vectors[0]?.length ?? 0);
				if (this.dims === 0) {
					throw new Error(`${this.model} answered with an empty vector.`);
				}
				this.vectors = new Float32Array(this.chunks.length * this.dims);
			}
			for (let index = 0; index < batch.length; index++) {
				const stored = truncateMrl(l2Normalise(vectors[index]), this.dims);
				this.vectors.set(stored.subarray(0, this.dims), batch[index] * this.dims);
			}
			this.embedded += batch.length;
			at = batch[batch.length - 1] + 1;

			this.announce();
			// Written out from time to time so that a window closed halfway through resumes rather
			// than starting again; not on every batch, because the file is written whole.
			if (Date.now() - since > 60000) {
				since = Date.now();
				await this.persist();
			}
		}

		if (!token.isCancellationRequested) {
			await this.persist(true);
			this.announce();
		}
	}

	private embeddedAt(index: number): boolean {
		if (this.dims === 0) {
			return false;
		}
		const base = index * this.dims;
		for (let at = 0; at < this.dims; at++) {
			if (this.vectors[base + at] !== 0) {
				return true;
			}
		}
		return false;
	}

	/** Waits while the panel has a model loaded, so the embedder does not evict it mid-answer. */
	private async whenFree(token: vscode.CancellationToken): Promise<void> {
		while (this.holds > 0 && !token.isCancellationRequested) {
			await new Promise(resolve => setTimeout(resolve, 250));
		}
	}

	private async persist(seal = false): Promise<void> {
		await this.store.save({
			indexVersion: 1,
			chunkerVersion: CHUNKER_VERSION,
			embedModel: this.model,
			dims: this.dims,
			chunkCount: this.chunks.length,
			embedded: this.embedded,
			vectorsSha256: seal ? sha256(new Uint8Array(this.vectors.buffer, this.vectors.byteOffset, this.vectors.byteLength)) : '',
			folders: this.folders(),
			files: Object.fromEntries(this.files),
		}, this.chunks, this.vectors, this.lexical, this.texts);
		this.sealed = seal;
	}

	private async gitignores(): Promise<RegExp[]> {
		const patterns: RegExp[] = [];
		for (const folder of vscode.workspace.workspaceFolders ?? []) {
			try {
				const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(folder.uri, '.gitignore'));
				patterns.push(...parseGitignore(new TextDecoder().decode(bytes)));
			} catch {
				// A project without one is the ordinary case.
			}
		}
		return patterns;
	}

	// --- Keeping up -----------------------------------------------------------------------------

	private watching = false;

	/**
	 * Follows the workspace after the first build.
	 *
	 * The eligibility test runs before the debounce rather than after it, because a build writing
	 * into `out/` fires thousands of events and a queue that filters them later has already paid for
	 * them. Past `MOST_PENDING` the index says it is stale instead of pretending to keep up: a
	 * branch switch is not something to fold in one file at a time.
	 */
	private watch(): void {
		if (this.watching) {
			return;
		}
		this.watching = true;
		const watcher = vscode.workspace.createFileSystemWatcher('**/*');
		const note = (uri: vscode.Uri) => {
			const path = normalisePath(vscode.workspace.asRelativePath(uri, false));
			if (!this.files.has(path) && !shouldIndex(path, 1)) {
				return;
			}
			this.pending.add(path);
			if (this.pending.size > MOST_PENDING) {
				this.pending.clear();
				this.stale = true;
				this.announce();
				return;
			}
			if (this.settle) {
				clearTimeout(this.settle);
			}
			this.settle = setTimeout(() => void this.foldIn(), SETTLE_MS);
		};
		this.disposables.push(watcher,
			watcher.onDidCreate(note), watcher.onDidChange(note), watcher.onDidDelete(note));
	}

	/** Re-cuts what changed, rebuilds the word index around it, and re-embeds only the new pieces. */
	private async foldIn(): Promise<void> {
		const changed = [...this.pending];
		this.pending.clear();
		if (changed.length === 0 || this.chunks.length === 0) {
			return;
		}

		const maxBytes = vscode.workspace.getConfiguration('nexusAi').get<number>('index.maxFileBytes', MAX_FILE_BYTES);
		const replacement = new Map<string, { sha: string; chunks: StoredChunk[]; texts: string[] } | undefined>();
		for (const path of changed) {
			replacement.set(path, await this.recut(path, maxBytes));
		}

		const order: string[] = [];
		const files = new Map<string, FileRange>();
		const chunks: StoredChunk[] = [];
		const texts: string[] = [];
		const carried: (number | undefined)[] = [];

		const paths = [...new Set([...this.order, ...changed])].sort((left, right) => left.localeCompare(right));
		for (const path of paths) {
			const fresh = replacement.get(path);
			if (replacement.has(path)) {
				if (!fresh) {
					continue; // Deleted, unreadable, or now excluded.
				}
				order.push(path);
				files.set(path, { sha: fresh.sha, first: chunks.length, count: fresh.chunks.length });
				for (let at = 0; at < fresh.chunks.length; at++) {
					chunks.push(fresh.chunks[at]);
					texts.push(fresh.texts[at]);
					carried.push(undefined);
				}
				continue;
			}
			const previous = this.files.get(path);
			if (!previous) {
				continue;
			}
			order.push(path);
			files.set(path, { sha: previous.sha, first: chunks.length, count: previous.count });
			for (let at = 0; at < previous.count; at++) {
				chunks.push(this.chunks[previous.first + at]);
				texts.push(this.texts.at(previous.first + at));
				carried.push(previous.first + at);
			}
		}

		const vectors = this.dims > 0 ? new Float32Array(chunks.length * this.dims) : new Float32Array(0);
		let embedded = 0;
		if (this.dims > 0) {
			for (let at = 0; at < carried.length; at++) {
				const from = carried[at];
				if (from === undefined || !this.embeddedAt(from)) {
					continue;
				}
				vectors.set(this.vectors.subarray(from * this.dims, (from + 1) * this.dims), at * this.dims);
				embedded++;
			}
		}

		this.order = order;
		this.files = files;
		this.chunks = chunks;
		this.texts = TextStore.of(texts);
		this.vectors = vectors;
		this.embedded = embedded;
		this.lexical = buildBm25(chunks.map((chunk, index) => docOf(chunk, texts[index])));
		this.sealed = false;
		await this.persist();
		this.announce();

		if (this.model && embedded < chunks.length) {
			void this.build();
		}
	}

	private async recut(path: string, maxBytes: number): Promise<{ sha: string; chunks: StoredChunk[]; texts: string[] } | undefined> {
		const found = await vscode.workspace.findFiles(path, undefined, 1);
		if (found.length === 0) {
			return undefined;
		}
		try {
			const bytes = await vscode.workspace.fs.readFile(found[0]);
			if (!shouldIndex(path, bytes.byteLength, [], maxBytes)) {
				return undefined;
			}
			const cut = chunkFile(path, new TextDecoder().decode(bytes));
			if (cut.length === 0) {
				return undefined;
			}
			return {
				sha: sha256(bytes),
				chunks: cut.map(piece => ({
					path, symbol: piece.symbol, kind: piece.kind,
					startLine: piece.startLine, endLine: piece.endLine,
				})),
				texts: cut.map(piece => piece.text),
			};
		} catch {
			return undefined;
		}
	}

	private announce(): void {
		this.changed.fire(this.state());
	}
}

function docOf(chunk: StoredChunk, text: string): Bm25Doc {
	return { path: chunk.path, symbol: chunk.symbol, content: text };
}

/**
 * Lets the event loop run, so reading and cutting ten thousand files does not stop the editor.
 *
 * Once per batch, unconditionally. This was a counter that yielded every eighth call, which sounds
 * thriftier and is not: the counter was shared by every index in the process and the calls it was
 * counting were already batches of sixty-four files, so it yielded once every five hundred files
 * and the saving was one `setImmediate` against several seconds of synchronous parsing.
 */
async function breathe(): Promise<void> {
	await new Promise(resolve => setImmediate(resolve));
}

function toSignal(token: vscode.CancellationToken): AbortSignal {
	const controller = new AbortController();
	token.onCancellationRequested(() => controller.abort());
	return controller.signal;
}
