/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What an index is an index *of*, and the one thing every index in the window shares.
//
// The index began as an index of the workspace and nothing else, and ten places in it said so. The
// documentation of installed packages is the same problem - cut the text, weigh the words, embed
// the pieces, answer with coordinates - over a different set of files that live somewhere the
// workspace search refuses to look. So what differs is here, behind one interface, and everything
// that decides stays in `pure/index` untouched.

import * as vscode from 'vscode';
import { normalisePath, parseGitignore, shouldIndex } from '../pure/index/ignore';

/** One file an index should read, with the path it is known by in the index and in every citation. */
export interface CorpusFile {
	readonly uri: vscode.Uri;
	readonly path: string;
}

/** What an index reads, and how a path it handed out is found again. */
export interface IndexCorpus {
	/** Whether there could be anything here at all - a window with no folder has no workspace. */
	available(): boolean;
	/**
	 * What the index was built from, written into its manifest. An index whose identity no longer
	 * matches is dropped whole on load, which is the rule for anything else in the manifest.
	 */
	identity(): Promise<string[]>;
	/**
	 * Whether the identity is asked again before each search. For a corpus nobody watches - the
	 * packages in `node_modules` change under an `npm install`, not under an editor - this is how
	 * the index notices it describes versions that are no longer there.
	 */
	readonly recheck: boolean;
	/** Every file worth reading, sorted, with its size not yet known. */
	list(token: vscode.CancellationToken): Promise<CorpusFile[]>;
	/** Whether a file of this size, at this path, is worth reading. */
	accepts(path: string, bytes: number, maxBytes: number): boolean;
	/** Where a path this corpus handed out is now, or nothing where it has gone. */
	resolve(path: string): Promise<vscode.Uri | undefined>;
	/**
	 * Follows changes, calling back with each path that changed. `known` says whether a path is
	 * already in the index, which is how a deletion of an indexed file is noticed at all. Absent for
	 * a corpus that nothing edits.
	 */
	watch?(known: (path: string) => boolean, changed: (path: string) => void): vscode.Disposable;
}

/**
 * The one hold every index in the window waits on.
 *
 * Ollama serves one request at a time per model, and an embedder loading while an answer streams
 * evicts the model that is answering. With two indexes each keeping its own count, holding one would
 * leave the other free to do exactly that - so the count lives here and every index yields to it.
 */
export class IndexGate {
	private holds = 0;

	/** Held for as long as an answer is streaming. Dispose to let go; disposing twice is harmless. */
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

	/** Waits while anything holds the gate. */
	async whenFree(token: vscode.CancellationToken): Promise<void> {
		while (this.holds > 0 && !token.isCancellationRequested) {
			await new Promise(resolve => setTimeout(resolve, 250));
		}
	}
}

/** The workspace: what `@codebase` and the agent's `search_codebase` search. */
export class WorkspaceCorpus implements IndexCorpus {

	readonly recheck = false;

	available(): boolean {
		return (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
	}

	async identity(): Promise<string[]> {
		return (vscode.workspace.workspaceFolders ?? []).map(one => one.uri.toString()).sort();
	}

	async list(): Promise<CorpusFile[]> {
		const configuration = vscode.workspace.getConfiguration('nexusAi');
		const maxFiles = configuration.get<number>('index.maxFiles', 5000);
		const exclude = configuration.get<string>('index.exclude', '');
		const ignored = await this.gitignores();

		const found = await vscode.workspace.findFiles('**/*', exclude || null, maxFiles * 4);
		return found
			.map(uri => ({ uri, path: normalisePath(vscode.workspace.asRelativePath(uri, false)) }))
			// The size is not known yet, so the name is what filters here; the byte length is
			// checked after the read, which costs one round trip instead of two.
			.filter(one => shouldIndex(one.path, 1, ignored))
			.sort((left, right) => left.path.localeCompare(right.path))
			.slice(0, maxFiles);
	}

	accepts(path: string, bytes: number, maxBytes: number): boolean {
		return shouldIndex(path, bytes, [], maxBytes);
	}

	async resolve(path: string): Promise<vscode.Uri | undefined> {
		const found = await vscode.workspace.findFiles(path, undefined, 1);
		return found[0];
	}

	/**
	 * The eligibility test runs before the debounce rather than after it, because a build writing
	 * into `out/` fires thousands of events and a queue that filters them later has already paid for
	 * them.
	 */
	watch(known: (path: string) => boolean, changed: (path: string) => void): vscode.Disposable {
		const watcher = vscode.workspace.createFileSystemWatcher('**/*');
		const note = (uri: vscode.Uri) => {
			const path = normalisePath(vscode.workspace.asRelativePath(uri, false));
			if (known(path) || shouldIndex(path, 1)) {
				changed(path);
			}
		};
		return vscode.Disposable.from(watcher, watcher.onDidCreate(note), watcher.onDidChange(note), watcher.onDidDelete(note));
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
}
