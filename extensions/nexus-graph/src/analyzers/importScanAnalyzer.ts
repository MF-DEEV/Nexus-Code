/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Nexus Code — the dependency analyzer. Finds every source file of every language the graph reads
// (src/pure/languages), keeps what each one imports, and resolves the lot in memory. The workspace
// is read once; after that a file watcher names what changed and only those files are read again.
// What .gitignore ignores is not part of the graph: a copy of the repository in a worktree, or a
// build's output, would otherwise double it.

import * as vscode from 'vscode';
import { DependencyAnalyzer, DependencyGraph } from './dependencyAnalyzer';
import { buildGraph, nodeIdOfPath } from '../pure/buildGraph';
import { globMatcher } from '../pure/glob';
import { CONFIG_GLOB, isConfigFile, languageOf, SOURCE_GLOB } from '../pure/languages';
import { baseOf, ExtractedFile } from '../pure/languages/types';

/** How many files to read at once. Each read is an RPC, so serial reads dominate the analysis. */
const READ_CONCURRENCY = 64;

const DEFAULT_EXCLUDE = '**/{node_modules,out,dist,build,.build,.git,coverage,.next,.vscode-test}/**';
const DEFAULT_MAX_FILES = 50000;

/**
 * How many created files one search confirms. Each becomes an alternative of one brace glob, which
 * goes to ripgrep as one argument, and Windows caps a command line at 32,767 characters.
 */
const VERIFY_BATCH = 50;

/** Past this many unknown paths created between two analyses (a build, an install), finding everything again is cheaper. */
const MAX_CREATED_PATHS = 50;

/** How many files a scan asks the search for: no real limit, so `maxFiles` cuts in path order and counts what it cut. */
const SEARCH_LIMIT = 10_000_000;

export class ImportScanAnalyzer implements DependencyAnalyzer, vscode.Disposable {

	readonly id = 'import-scan';

	/** Source files by node-style id. */
	private readonly sources = new Map<string, vscode.Uri>();
	/** Configuration files by node-style id. */
	private readonly configUris = new Map<string, vscode.Uri>();
	private readonly extracted = new Map<string, ExtractedFile>();
	private readonly configs = new Map<string, string>();
	/** Ids whose content has to be read again before the next graph. */
	private readonly dirty = new Set<string>();
	/** Paths created that are neither a source nor a config: possibly a directory moved in whole. */
	private readonly createdUnknown = new Map<string, vscode.Uri>();
	/** Files the watcher reported that the graph does not know yet, to be checked against .gitignore first. */
	private readonly createdFiles = new Map<string, vscode.Uri>();
	/** The workspace has been found and read once; until then every analysis is a full one. */
	private scanned = false;
	/** Watcher events are kept from the moment a scan starts, so nothing created while it searches is lost. */
	private listening = false;
	private maxFiles = DEFAULT_MAX_FILES;
	private truncated = false;
	private skippedFiles = 0;
	private queue: Promise<unknown> = Promise.resolve();
	private excludeGlob: string | undefined;
	private excludes: (path: string) => boolean = () => false;

	private readonly onDidInvalidateEmitter = new vscode.EventEmitter<void>();
	readonly onDidInvalidate = this.onDidInvalidateEmitter.event;
	private readonly disposables: vscode.Disposable[] = [];

	constructor() {
		// Everything, filtered here: a glob of source extensions would miss a deleted directory,
		// whose one event names the directory and no file in it.
		const watcher = vscode.workspace.createFileSystemWatcher('**/*');
		this.disposables.push(
			watcher,
			watcher.onDidCreate(uri => this.onCreated(uri)),
			watcher.onDidChange(uri => this.onChanged(uri)),
			watcher.onDidDelete(uri => this.onDeleted(uri)),
			vscode.workspace.onDidChangeWorkspaceFolders(() => this.invalidateAll()),
			vscode.workspace.onDidChangeConfiguration(event => {
				if (event.affectsConfiguration('nexusGraph.exclude') || event.affectsConfiguration('nexusGraph.maxFiles') || event.affectsConfiguration('files.exclude')) {
					this.invalidateAll();
				}
			}),
			this.onDidInvalidateEmitter,
		);
	}

	dispose(): void {
		for (const disposable of this.disposables) {
			disposable.dispose();
		}
	}

	/** The node a file is drawn as, whether or not the graph has it. Undefined outside the workspace. */
	nodeIdOf(uri: vscode.Uri): string | undefined {
		const path = this.idOf(uri);
		return path === undefined ? undefined : nodeIdOfPath(path);
	}

	/** The file behind a node-style path, as the analysis found it. */
	uriOf(path: string): vscode.Uri | undefined {
		return this.sources.get(path) ?? this.configUris.get(path);
	}

	/**
	 * The graph as the workspace now stands. The first call, and every `full` one, finds every
	 * file; the rest read only what the watcher reported. Calls run one after another, never interleaved.
	 */
	analyze(token: vscode.CancellationToken, options?: { full?: boolean }): Promise<DependencyGraph> {
		const run = this.queue.then(() => this.run(token, options?.full === true));
		this.queue = run.catch(() => undefined);
		return run;
	}

	private async run(token: vscode.CancellationToken, full: boolean): Promise<DependencyGraph> {
		if (full || !this.scanned || this.createdUnknown.size > MAX_CREATED_PATHS) {
			await this.scan();
		}
		await this.scanCreatedDirectories();
		await this.admitCreatedFiles();

		const decoder = new TextDecoder();
		// Every read crosses the extension host boundary, so reading one file at a time makes a
		// large workspace take tens of seconds. Batched, the same work is a fraction of that.
		const pending = [...this.dirty];
		for (let start = 0; start < pending.length; start += READ_CONCURRENCY) {
			if (token.isCancellationRequested) {
				break; // what is left stays dirty for the next run
			}
			const batch = pending.slice(start, start + READ_CONCURRENCY);
			// Out of `dirty` before the read, not after: a change reported while it is in flight marks
			// the file again, and the stale content read here must not wipe that mark.
			for (const id of batch) {
				this.dirty.delete(id);
			}
			const contents = await Promise.all(batch.map(async id => {
				const uri = this.uriOf(id);
				if (!uri) {
					return undefined;
				}
				try {
					return decoder.decode(await vscode.workspace.fs.readFile(uri));
				} catch {
					return undefined; // unreadable or gone
				}
			}));
			for (let index = 0; index < batch.length; index++) {
				this.store(batch[index], contents[index]);
			}
		}

		return buildGraph(
			{ files: new Set(this.sources.keys()), configs: this.configs, extracted: this.extracted, folders: this.folderNames() },
			{ truncated: this.truncated, skippedFiles: this.skippedFiles },
		);
	}

	/** In a multi-root workspace, the names its ids start with; nothing for one folder, whose ids have no prefix. */
	private folderNames(): string[] | undefined {
		const folders = vscode.workspace.workspaceFolders ?? [];
		return folders.length > 1 ? folders.map(folder => folder.name) : undefined;
	}

	private store(id: string, content: string | undefined): void {
		if (this.dirty.has(id)) {
			return; // changed again while it was read: the next analysis reads it afresh
		}
		if (content === undefined) {
			this.forget(id);
			return;
		}
		if (this.configUris.has(id)) {
			this.configs.set(id, content);
		}
		if (this.sources.has(id)) {
			const language = languageOf(id);
			this.extracted.set(id, language ? language.extract(content, id) : { imports: [] });
		}
	}

	private forget(id: string): void {
		this.sources.delete(id);
		this.configUris.delete(id);
		this.extracted.delete(id);
		this.configs.delete(id);
		this.dirty.delete(id);
	}

	/**
	 * Finds every source and configuration file, and marks them all to be read. What is known is
	 * dropped before the search, not after, and the watcher is heard from then on, so a file made
	 * while the search runs is admitted after it rather than lost.
	 */
	private async scan(): Promise<void> {
		const configuration = vscode.workspace.getConfiguration('nexusGraph');
		const configured = configuration.get<unknown>('maxFiles', DEFAULT_MAX_FILES);
		const maxFiles = typeof configured === 'number' && Number.isFinite(configured) && configured >= 1 ? Math.floor(configured) : DEFAULT_MAX_FILES;
		const exclude = configuration.get<string>('exclude', DEFAULT_EXCLUDE);

		this.sources.clear();
		this.configUris.clear();
		this.extracted.clear();
		this.configs.clear();
		this.dirty.clear();
		this.createdUnknown.clear();
		this.createdFiles.clear();
		this.maxFiles = maxFiles;
		this.listening = true;

		// Everything is asked for, so the cut below is made in path order and not in whatever order
		// the search returned: the same workspace always loses the same files.
		const [sourceUris, configUris] = await Promise.all([
			this.find(SOURCE_GLOB, exclude, SEARCH_LIMIT),
			this.find(CONFIG_GLOB, exclude, SEARCH_LIMIT),
		]);

		const sources: [string, vscode.Uri][] = [];
		for (const uri of sourceUris) {
			const id = this.idOf(uri);
			if (id !== undefined) {
				sources.push([id, uri]);
			}
		}
		sources.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
		this.truncated = sources.length > maxFiles;
		this.skippedFiles = Math.max(0, sources.length - maxFiles);
		for (const [id, uri] of sources.slice(0, maxFiles)) {
			this.sources.set(id, uri);
			this.dirty.add(id);
		}
		for (const uri of configUris) {
			const id = this.idOf(uri);
			if (id !== undefined) {
				this.configUris.set(id, uri);
				this.dirty.add(id);
			}
		}
		this.scanned = true;
	}

	/** The workspace's files matching a glob, less what `exclude`, files.exclude and .gitignore leave out. */
	private find(include: vscode.GlobPattern, exclude: string, maxResults: number): Thenable<vscode.Uri[]> {
		return vscode.workspace.findFiles2([include], {
			exclude: [exclude],
			useExcludeSettings: vscode.ExcludeSettingOptions.FilesExclude,
			useIgnoreFiles: { local: true, parent: true },
			maxResults,
		});
	}

	/** A directory created whole (moved in, checked out) brings files the watcher may not name one by one. */
	private async scanCreatedDirectories(): Promise<void> {
		const created = [...this.createdUnknown.values()];
		this.createdUnknown.clear();
		const exclude = vscode.workspace.getConfiguration('nexusGraph').get<string>('exclude', DEFAULT_EXCLUDE);
		for (const uri of created) {
			try {
				if ((await vscode.workspace.fs.stat(uri)).type & vscode.FileType.Directory) {
					const found = await Promise.all([
						this.find(new vscode.RelativePattern(uri, SOURCE_GLOB), exclude, SEARCH_LIMIT),
						this.find(new vscode.RelativePattern(uri, CONFIG_GLOB), exclude, SEARCH_LIMIT),
					]);
					for (const file of found.flat()) {
						this.admit(file);
					}
				}
			} catch {
				// gone again before it could be looked at
			}
		}
	}

	/**
	 * Takes in the files the watcher reported as new, once a search says .gitignore does not ignore
	 * them. One search per batch: every path is an alternative of one brace glob, with the characters
	 * a glob would read (`[id].tsx` is a Next.js route) widened to `?` and the results held to the
	 * paths asked about.
	 */
	private async admitCreatedFiles(): Promise<void> {
		if (this.createdFiles.size === 0) {
			return;
		}
		const created = [...this.createdFiles.values()];
		this.createdFiles.clear();
		const exclude = vscode.workspace.getConfiguration('nexusGraph').get<string>('exclude', DEFAULT_EXCLUDE);
		const byFolder = new Map<vscode.WorkspaceFolder, vscode.Uri[]>();
		for (const uri of created) {
			const folder = vscode.workspace.getWorkspaceFolder(uri);
			if (folder) {
				byFolder.set(folder, [...byFolder.get(folder) ?? [], uri]);
			}
		}
		for (const [folder, uris] of byFolder) {
			for (let start = 0; start < uris.length; start += VERIFY_BATCH) {
				const batch = uris.slice(start, start + VERIFY_BATCH);
				const wanted = new Set(batch.map(uri => uri.toString()));
				const alternatives = batch.map(uri => vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/').replace(/[[\]{}*?,!]/g, '?'));
				try {
					const found = await this.find(new vscode.RelativePattern(folder, `{${alternatives.join(',')}}`), exclude, batch.length * 4);
					for (const uri of found) {
						if (wanted.has(uri.toString())) {
							this.admit(uri);
						}
					}
				} catch {
					// a search that fails admits nothing; Refresh finds them
				}
			}
		}
	}

	/**
	 * Adds a file known to be one the graph reads, and marks it to be read. The exclude is checked
	 * again from the workspace folder: a search under a created directory matched it from there.
	 */
	private admit(uri: vscode.Uri): void {
		const id = this.idOf(uri);
		if (id === undefined || this.isExcluded(uri)) {
			return;
		}
		if (languageOf(id) !== undefined && !this.sources.has(id)) {
			if (this.sources.size >= this.maxFiles) {
				this.truncated = true;
				this.skippedFiles++;
				return;
			}
			this.sources.set(id, uri);
		}
		if (isConfigFile(id)) {
			this.configUris.set(id, uri);
		}
		this.dirty.add(id);
	}

	/**
	 * A created path the graph reads is tracked; one that may be a directory (no extension, not
	 * hidden, not excluded as a folder) is looked into at the next analysis. A build writing
	 * `out.log` or `.cache/` costs nothing.
	 */
	private onCreated(uri: vscode.Uri): void {
		if (this.track(uri) !== undefined || !this.listening) {
			return;
		}
		const path = this.idOf(uri);
		if (path === undefined || languageOf(path) || isConfigFile(path)) {
			return;
		}
		if (baseOf(path) === '.gitignore') {
			this.invalidateAll();
			return;
		}
		const name = baseOf(path);
		const relative = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/');
		if (name.startsWith('.') || name.includes('.') || this.excludesPath(relative) || this.excludesPath(`${relative}/x`)) {
			return;
		}
		this.createdUnknown.set(path, uri);
		this.onDidInvalidateEmitter.fire();
	}

	private onChanged(uri: vscode.Uri): void {
		const id = this.idOf(uri);
		if (id !== undefined && baseOf(id) === '.gitignore') {
			this.invalidateAll(); // what the scan let in has changed
			return;
		}
		if (id !== undefined && (this.sources.has(id) || this.configUris.has(id))) {
			this.dirty.add(id);
			this.onDidInvalidateEmitter.fire();
		} else {
			this.track(uri);
		}
	}

	private onDeleted(uri: vscode.Uri): void {
		const id = this.idOf(uri);
		if (id === undefined || !this.listening) {
			return;
		}
		if (baseOf(id) === '.gitignore') {
			this.invalidateAll();
			return;
		}
		// A deleted directory is one event for everything that was in it.
		const prefix = `${id}/`;
		let removed = false;
		for (const created of [...this.createdFiles.keys()]) {
			if (created === id || created.startsWith(prefix)) {
				this.createdFiles.delete(created);
			}
		}
		for (const known of [...this.sources.keys(), ...this.configUris.keys()]) {
			if (known === id || known.startsWith(prefix)) {
				this.forget(known);
				removed = true;
			}
		}
		if (removed) {
			this.onDidInvalidateEmitter.fire();
		}
	}

	/**
	 * Notes a file the watcher reported, when it is one the graph reads: read again if known, else
	 * held until a search confirms .gitignore lets it in. Returns its id.
	 */
	private track(uri: vscode.Uri): string | undefined {
		const id = this.idOf(uri);
		if (id === undefined || !this.listening) {
			return undefined;
		}
		if (languageOf(id) === undefined && !isConfigFile(id)) {
			return undefined;
		}
		if (this.sources.has(id) || this.configUris.has(id)) {
			this.dirty.add(id);
		} else if (this.isExcluded(uri)) {
			return undefined;
		} else {
			this.createdFiles.set(id, uri);
		}
		this.onDidInvalidateEmitter.fire();
		return id;
	}

	private invalidateAll(): void {
		this.scanned = false;
		this.listening = false;
		this.onDidInvalidateEmitter.fire();
	}

	private isExcluded(uri: vscode.Uri): boolean {
		return this.excludesPath(vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/'));
	}

	/** Whether `nexusGraph.exclude` takes a path relative to its workspace folder. */
	private excludesPath(relative: string): boolean {
		const exclude = vscode.workspace.getConfiguration('nexusGraph').get<string>('exclude', DEFAULT_EXCLUDE);
		if (exclude !== this.excludeGlob) {
			this.excludeGlob = exclude;
			this.excludes = globMatcher(exclude);
		}
		return this.excludes(relative);
	}

	/**
	 * A file's node-style id: relative to its workspace folder, behind the folder's name when the
	 * workspace has several, so `a/src/index.ts` and `b/src/index.ts` stay two nodes. Undefined for
	 * anything outside the workspace. Two folders of the same name still share ids, as they share
	 * `asRelativePath`'s answer everywhere else in the editor.
	 */
	private idOf(uri: vscode.Uri): string | undefined {
		if (!vscode.workspace.getWorkspaceFolder(uri)) {
			return undefined;
		}
		// Left to its default, which adds the folder's name only when there are several; `true`
		// adds it always and put every id of a single-folder workspace under one more level.
		return vscode.workspace.asRelativePath(uri).replace(/\\/g, '/');
	}
}
