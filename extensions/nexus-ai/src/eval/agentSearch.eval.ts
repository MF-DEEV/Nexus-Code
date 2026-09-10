/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Whether giving the agent the search changes what the agent can do.
//
// `retrieval.eval.ts` measures the retriever: hand it a question, does the right file come back.
// That is a necessary number and it is not this one. A tool is only worth its place in the prompt
// if the *model* reaches for it, writes it in a shape the parser reads, and gets something back it
// can answer from - and a retriever with an excellent recall@10 that the model never calls has
// changed nothing at all. So this drives the real loop.
//
// Real means real: `AgentSession`, `OllamaProvider`, the real `TOOLS` catalogue, the real prompt
// out of `promptFor`, the real parser, and the real `describeSearchResult`. Neither of those two
// classes touches `vscode`, which is what makes this possible outside a workbench. The only thing
// standing in for the editor is the `ToolExecutor`, which here reads the repository off disk
// instead of through open documents.
//
// The comparison is the one that justifies the feature, and it is the same shape as the one that
// justified reading AGENTS.md: the same questions, the same model, asked once with the tool and
// once without it. Without it the loop has `search_files` - a literal and a regular expression -
// which is a search you can only use if you already know the name you are looking for.
//
//   node extensions/nexus-ai/out/eval/agentSearch.eval.js
//
// Needs a live Ollama with a chat model and an embedding model. It is not a test and cannot be
// picked up by the mocha glob; it takes minutes, and its numbers go in docs/MEASUREMENTS.md.

import { mkdirSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { join, relative } from 'path';
import { AgentSession } from '../agent/agentSession';
import { OllamaProvider } from '../providers/ollamaProvider';
import { ToolExecutor, ToolOutcome, MOST_RESULT_CHARS } from '../pure/agentLoop';
import { ToolCall, TOOLS, ToolSpec, toolProtocol } from '../pure/tools';
import { promptFor } from '../pure/modes';
import { Bm25Doc, buildBm25, searchBm25 } from '../pure/index/bm25';
import { chunkFile } from '../pure/index/chunk';
import { documentText, profileFor, queryText, storedDims } from '../pure/index/embedProfiles';
import { idsOf, rrf } from '../pure/index/fuse';
import { shouldIndex } from '../pure/index/ignore';
import { citationOf, describeSearchResult, Hit, mergeHits, Passage, Rung, withinPath } from '../pure/index/retrieval';
import { cosineTop, l2Normalise, truncateMrl } from '../pure/index/vectors';

const ROOT = join(__dirname, '../../../..');
const CORPUS = [
	'extensions/nexus-ai/src', 'extensions/nexus-ai/media',
	'extensions/nexus-graph/src', 'extensions/nexus-blueprint/src',
	'src/vs/workbench/contrib/nexus', 'docs',
];
const OLLAMA = process.env['NEXUS_OLLAMA'] ?? 'http://localhost:11434';
const EMBED_MODEL = process.env['NEXUS_EMBED_MODEL'] ?? 'embeddinggemma';
const CHAT_MODEL = process.env['NEXUS_CHAT_MODEL'] ?? 'qwen2.5-coder:7b';
const BATCH = 64;
const HITS = 8;
const MAX_STEPS = 6;

/**
 * Questions phrased the way somebody dropped into this repository would phrase them.
 *
 * Every one of them describes an *effect* and names no identifier, which is the whole point: a
 * question containing the name of the thing is a question `search_files` already answers. `targets`
 * are the files that actually hold the answer, read off the feature notes CLAUDE.md points to.
 */
const QUESTIONS: readonly { q: string; targets: readonly string[] }[] = [
	{
		q: 'Where is it decided whether a command the assistant wants to run needs my permission first?',
		targets: ['extensions/nexus-ai/src/pure/commandSafety.ts'],
	},
	{
		q: 'Where does this project stop a reply from being applied to a file outside the workspace?',
		targets: ['extensions/nexus-ai/src/pure/safety.ts'],
	},
	{
		q: 'How does the panel avoid re-sending a whole answer every time a few more words arrive?',
		targets: ['extensions/nexus-ai/src/pure/markdown.ts', 'extensions/nexus-ai/src/chatViewProvider.ts'],
	},
	{
		q: 'Where is a copy of a file kept so a whole answer can be undone later?',
		targets: ['extensions/nexus-ai/src/pure/checkpoints.ts', 'extensions/nexus-ai/src/checkpointStore.ts'],
	},
	{
		q: 'How does this code work out which model on the machine is able to fill in a hole in the middle of a file?',
		targets: ['extensions/nexus-ai/src/pure/fimFamilies.ts', 'extensions/nexus-ai/src/inlineModel.ts'],
	},
	{
		q: 'Where does the drawing decide how far apart to put two boxes so a wire between them can be seen?',
		targets: ['extensions/nexus-blueprint/src/pure/layout.ts'],
	},
];

interface Piece extends Hit { readonly text: string }

function walk(directory: string, into: string[]): void {
	let entries: string[];
	try {
		entries = readdirSync(directory);
	} catch {
		return;
	}
	for (const entry of entries) {
		const full = join(directory, entry);
		const stat = statSync(full);
		const path = relative(ROOT, full).replace(/\\/g, '/');
		// The questions live in this folder and match their own text better than anything else.
		if (path.includes('/eval/')) {
			continue;
		}
		if (stat.isDirectory()) {
			walk(full, into);
		} else if (shouldIndex(path, stat.size)) {
			into.push(full);
		}
	}
}

async function embed(texts: readonly string[]): Promise<Float32Array[]> {
	const response = await fetch(`${OLLAMA}/api/embed`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			model: EMBED_MODEL,
			input: [...texts],
			truncate: true,
			keep_alive: '20m',
			options: { num_ctx: profileFor(EMBED_MODEL).contextTokens },
		}),
	});
	if (!response.ok) {
		throw new Error(`${response.status} from /api/embed: ${await response.text()}`);
	}
	return ((await response.json() as { embeddings?: number[][] }).embeddings ?? []).map(one => Float32Array.from(one));
}

/** The same two retrievers fused the same way, over a corpus read off disk. */
class Index {

	private constructor(
		private readonly pieces: readonly Piece[],
		private readonly lexical: ReturnType<typeof buildBm25>,
		private readonly vectors: Float32Array,
		private readonly dims: number,
	) { }

	static async build(): Promise<Index> {
		const files: string[] = [];
		for (const one of CORPUS) {
			walk(join(ROOT, one), files);
		}
		const pieces: Piece[] = [];
		for (const file of files.sort()) {
			const path = relative(ROOT, file).replace(/\\/g, '/');
			for (const chunk of chunkFile(path, readFileSync(file, 'utf8'))) {
				pieces.push({ path, symbol: chunk.symbol, startLine: chunk.startLine, endLine: chunk.endLine, text: chunk.text });
			}
		}
		const lexical = buildBm25(pieces.map((one): Bm25Doc => ({ path: one.path, symbol: one.symbol, content: one.text })));

		// Embedding this corpus takes minutes, and the questions below are asked over and over while
		// a prompt is being changed - which is the whole use of this file. The vectors depend on the
		// model and on the corpus and on nothing else, so they are kept beside the build output and
		// re-read while both are unchanged. A stale cache would silently measure the wrong corpus, so
		// the chunk count is part of the name and any short read throws it away.
		const cache = join(ROOT, '.build', `agent-search-vectors-${EMBED_MODEL.replace(/[^\w.-]/g, '_')}-${pieces.length}.bin`);
		if (existsSync(cache)) {
			const bytes = readFileSync(cache);
			const cached = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
			if (cached.length % pieces.length === 0 && cached.length > 0) {
				console.log(`  vectors read from ${cache}`);
				return new Index(pieces, lexical, cached, cached.length / pieces.length);
			}
		}

		// The width is whatever the model reports, cut to its Matryoshka length where it has one -
		// which is only knowable once it has answered, so the first vector settles it.
		const [probe] = await embed([documentText(EMBED_MODEL, pieces[0].path, pieces[0].text)]);
		const dims = storedDims(EMBED_MODEL, probe.length);
		const vectors = new Float32Array(pieces.length * dims);
		for (let at = 0; at < pieces.length; at += BATCH) {
			const batch = pieces.slice(at, at + BATCH);
			const got = await embed(batch.map(one => documentText(EMBED_MODEL, one.path, one.text)));
			got.forEach((vector, index) => vectors.set(truncateMrl(l2Normalise(vector), dims), (at + index) * dims));
			process.stdout.write(`\r  embedding ${Math.min(at + BATCH, pieces.length)}/${pieces.length}`);
		}
		process.stdout.write('\n');
		mkdirSync(join(ROOT, '.build'), { recursive: true });
		writeFileSync(cache, Buffer.from(vectors.buffer, vectors.byteOffset, vectors.byteLength));
		return new Index(pieces, lexical, vectors, dims);
	}

	get size(): number {
		return this.pieces.length;
	}

	async search(query: string, limit: number): Promise<{ hits: readonly Hit[]; rung: Rung; literal: boolean }> {
		const words = searchBm25(this.lexical, query, limit * 4);
		const [vector] = await embed([queryText(EMBED_MODEL, query)]);
		const asked = truncateMrl(l2Normalise(vector), this.dims);
		const semantic = idsOf(cosineTop(this.vectors, this.dims, this.pieces.length, asked, limit * 4));
		const fused = rrf([idsOf(words), semantic], limit * 2);
		return {
			hits: mergeHits(fused.map(one => this.pieces[one.id])).slice(0, limit),
			rung: 'hybrid',
			literal: words.length > 0,
		};
	}

	textAt(hit: Hit): string | undefined {
		try {
			return readFileSync(join(ROOT, hit.path), 'utf8').split('\n').slice(Math.max(0, hit.startLine - 1), hit.endLine).join('\n');
		} catch {
			return undefined;
		}
	}
}

/**
 * The editor's side of the tools, off disk.
 *
 * `search_codebase` here is the same code the runner runs: `withinPath`, then the passages, then
 * `describeSearchResult` with the same budget. Nothing about what the model is shown is invented
 * for the measurement.
 */
class DiskTools implements ToolExecutor {

	readonly called: string[] = [];

	constructor(private readonly index: Index) { }

	async run(call: ToolCall): Promise<ToolOutcome> {
		this.called.push(call.name);
		switch (call.name) {
			case 'read_file': return this.readFile(call);
			case 'list_files': return this.listFiles(call);
			case 'search_files': return this.searchFiles(call);
			case 'search_codebase': return await this.searchCodebase(call);
			default: return { ok: false, body: `${call.name} is not available in this evaluation.`, label: call.name };
		}
	}

	private readFile(call: ToolCall): ToolOutcome {
		const path = (call.args['path'] ?? '').trim();
		try {
			const lines = readFileSync(join(ROOT, path), 'utf8').split('\n');
			const from = Math.max(1, Number(call.args['start'] ?? 1) || 1);
			const to = Math.min(lines.length, Number(call.args['end'] ?? lines.length) || lines.length);
			return { ok: true, body: `${path} lines ${from}-${to} of ${lines.length}\n\n${lines.slice(from - 1, to).join('\n').slice(0, MOST_RESULT_CHARS)}`, label: `Read ${path}` };
		} catch {
			return { ok: false, body: `There is no file at ${path}.`, label: `${path} is not there` };
		}
	}

	private listFiles(call: ToolCall): ToolOutcome {
		const path = (call.args['path'] ?? '').trim();
		try {
			const names = readdirSync(join(ROOT, path)).slice(0, 200);
			return { ok: true, body: `${path || '.'}\n${names.join('\n')}`, label: `Listed ${path || 'the workspace'}` };
		} catch {
			return { ok: false, body: `There is no folder at ${path}.`, label: `${path} is not there` };
		}
	}

	private searchFiles(call: ToolCall): ToolOutcome {
		const query = (call.args['query'] ?? '').trim();
		if (!query) {
			return { ok: false, body: 'The query was empty.', label: 'Empty search' };
		}
		let matcher: RegExp;
		try {
			matcher = new RegExp(/^(true|yes|1)$/i.test(call.args['regex'] ?? '') ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
		} catch {
			return { ok: false, body: 'That is not a valid regular expression.', label: 'Bad pattern' };
		}
		const files: string[] = [];
		for (const one of CORPUS) {
			walk(join(ROOT, one), files);
		}
		const hits: string[] = [];
		for (const file of files) {
			if (hits.length >= 100) {
				break;
			}
			const path = relative(ROOT, file).replace(/\\/g, '/');
			readFileSync(file, 'utf8').split('\n').forEach((line, at) => {
				if (hits.length < 100 && matcher.test(line)) {
					hits.push(`${path}:${at + 1}: ${line.trim().slice(0, 200)}`);
				}
			});
		}
		return hits.length === 0
			? { ok: true, body: `Nothing matches ${query}.`, label: `No match for ${query}` }
			: { ok: true, body: `${hits.length} matches for ${query}:\n${hits.join('\n').slice(0, MOST_RESULT_CHARS)}`, label: `Searched for ${query}` };
	}

	private async searchCodebase(call: ToolCall): Promise<ToolOutcome> {
		const query = (call.args['query'] ?? '').trim();
		if (!query) {
			return { ok: false, body: 'The query was empty.', label: 'Empty search' };
		}
		const scope = (call.args['path'] ?? '').trim().replace(/\\/g, '/').replace(/^\.?\//, '');
		const found = await this.index.search(query, scope ? HITS * 4 : HITS);
		const passages: Passage[] = [];
		for (const hit of withinPath(found.hits, scope).slice(0, HITS)) {
			const text = this.index.textAt(hit);
			if (text !== undefined) {
				passages.push({ hit, text });
			}
		}
		const body = describeSearchResult({
			passages, query, rung: found.rung, literal: found.literal,
			budget: Math.floor(MOST_RESULT_CHARS * 0.66), path: scope || undefined,
		});
		return { ok: true, body, label: `Searched the codebase for "${query}"`, detail: passages.map(one => citationOf(one.hit)).join('\n') };
	}
}

interface Result {
	readonly q: string;
	/** Every tool it reached for, in order. The whole diagnosis is in this list. */
	readonly calls: readonly string[];
	readonly answer: string;
	readonly calledTheSearch: boolean;
	readonly steps: number;
	/** Whether a file that actually holds the answer was named in the final answer. */
	readonly citedATarget: boolean;
	/** Whether it read, searched or cited any path that does not exist. */
	readonly invented: string[];
}

async function ask(session: AgentSession, tools: DiskTools, offered: readonly ToolSpec[], question: string, targets: readonly string[]): Promise<Result> {
	tools.called.length = 0;
	const system = promptFor('agent', {
		shell: 'zsh',
		root: ROOT,
		listing: CORPUS.join('\n'),
	}, toolProtocol(offered));

	const outcome = await session.run(CHAT_MODEL, [
		{ role: 'system', content: system },
		{ role: 'user', content: question },
	], {
		maxSteps: MAX_STEPS,
		contextWindow: 16384,
		replyTokens: 1024,
		tools: offered,
	}, {
		onText: () => { },
		onThought: () => { },
		onSteps: () => { },
	}, AbortSignal.timeout(300000));

	const said = outcome.text;
	const paths = [...said.matchAll(/[\w./-]+\.(?:ts|js|json|md|css)/g)].map(one => one[0]);
	return {
		q: question,
		calls: [...tools.called],
		answer: said,
		calledTheSearch: tools.called.includes('search_codebase'),
		steps: outcome.used,
		citedATarget: targets.some(one => said.includes(one) || said.includes(one.split('/').pop()!)),
		invented: [...new Set(paths.filter(one => {
			try {
				statSync(join(ROOT, one));
				return false;
			} catch {
				// Only a path shaped like one from this repository; a bare `index.ts` in prose is not
				// a claim about where anything is.
				return one.includes('/');
			}
		}))],
	};
}

function report(name: string, results: readonly Result[]): void {
	const of = (n: number) => `${n}/${results.length}`;
	console.log(`\n### ${name}`);
	console.log(`  reached for search_codebase : ${of(results.filter(one => one.calledTheSearch).length)}`);
	console.log(`  named a file that answers it: ${of(results.filter(one => one.citedATarget).length)}`);
	console.log(`  invented a path             : ${of(results.filter(one => one.invented.length > 0).length)}`);
	console.log(`  steps, median               : ${[...results].map(one => one.steps).sort((a, b) => a - b)[Math.floor(results.length / 2)]}`);
	for (const one of results) {
		const marks = [one.calledTheSearch ? 'searched' : '        ', one.citedATarget ? 'answered' : '        '].join(' ');
		console.log(`    ${marks}  ${one.q.slice(0, 72)}`);
		console.log(`                        called: ${one.calls.join(' -> ') || '(nothing)'}`);
		console.log(`                        said:   ${one.answer.replace(/\s+/g, ' ').slice(0, 200)}`);
		if (one.invented.length) {
			console.log(`                        invented: ${one.invented.join(', ')}`);
		}
	}
}

async function main(): Promise<void> {
	try {
		if (!(await fetch(`${OLLAMA}/api/version`, { signal: AbortSignal.timeout(2000) })).ok) {
			throw new Error('bad status');
		}
	} catch {
		console.log(`skipped: no Ollama at ${OLLAMA}`);
		return;
	}

	console.log(`chat ${CHAT_MODEL} · embed ${EMBED_MODEL}`);
	const started = Date.now();
	const index = await Index.build();
	console.log(`  ${index.size} chunks in ${((Date.now() - started) / 1000).toFixed(0)}s`);

	const provider = new OllamaProvider(() => OLLAMA, fetch);
	const tools = new DiskTools(index);
	const session = new AgentSession(provider, tools);

	const withTool = TOOLS;
	const withoutTool = TOOLS.filter(one => one.name !== 'search_codebase');

	const after: Result[] = [];
	const before: Result[] = [];
	for (const one of QUESTIONS) {
		before.push(await ask(session, tools, withoutTool, one.q, one.targets));
		after.push(await ask(session, tools, withTool, one.q, one.targets));
	}

	report('without search_codebase — the loop as it was, literal and regex only', before);
	report('with search_codebase', after);
}

void main();
