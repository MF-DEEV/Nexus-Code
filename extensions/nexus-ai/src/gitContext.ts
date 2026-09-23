/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Which repositories there are, and whether git may be run in them at all.
//
// The built-in git extension is asked, not the disk. It has already found every repository in the
// window, it is what owns the box a commit message goes in, and it is what decides whether git runs
// here: it declares itself unsupported in a workspace nobody has trusted, and `git.enabled: false`
// turns it off. So a folder is read only where the git extension has opened it as a repository -
// one rule that is at once the trust check, the setting and "is this a repository" - and where it
// has not, the reason is said in words, because each of them is the reader's to fix.
//
// Its API is declared here as much as this extension uses, rather than copied: the copy the github
// extension keeps has already drifted from the original, and the original imports proposed types.

import * as path from 'path';
import * as vscode from 'vscode';
import { BranchChanges, CommitChanges, GitText } from './gitText';
import { describeDiffWithin, FilePatch, underFolder } from './pure/git';

/** One repository, as the git extension hands it over. */
export interface GitRepository {
	readonly rootUri: vscode.Uri;
	/** The Source Control box. Writing `value` is what the reader sees appear there. */
	readonly inputBox: { value: string };
	readonly state: {
		readonly HEAD?: { readonly name?: string; readonly commit?: string };
		readonly indexChanges: readonly unknown[];
		readonly workingTreeChanges: readonly unknown[];
		readonly untrackedChanges?: readonly unknown[];
		readonly mergeChanges: readonly unknown[];
	};
	/** The branch this one was made from, where the git extension can tell. Newer than the rest. */
	getBranchBase?(ref: string): Promise<{ readonly name?: string; readonly remote?: string } | undefined>;
}

interface GitApi {
	readonly state: 'uninitialized' | 'initialized';
	readonly onDidChangeState: vscode.Event<'uninitialized' | 'initialized'>;
	readonly repositories: readonly GitRepository[];
	getRepository(uri: vscode.Uri): GitRepository | null;
}

interface GitExtension {
	readonly enabled: boolean;
	getAPI(version: 1): GitApi;
}

/** How long a question waits for the git extension to finish finding repositories after the window opens. */
const DISCOVERY_PATIENCE_MS = 5000;

/**
 * More repositories than this and `@git` reads this many, the ones the git extension shows changes
 * in first - taken in the order they were opened, a parent and nine submodules read the first eight
 * and said nothing had changed in the two that had.
 */
const MOST_REPOSITORIES = 8;

/**
 * A repository, or the sentence saying why there is none to use. An empty sentence is a reader who
 * was asked which repository and pressed Escape, which needs nothing said back.
 */
export type Found<T> = { readonly ok: true; readonly found: T } | { readonly ok: false; readonly why: string };

export class GitContext {

	constructor(private readonly text: GitText) { }

	/** Every repository the git extension has open, or why there are none to read. */
	async repositories(): Promise<Found<readonly GitRepository[]>> {
		const api = await this.api();
		if (!api.ok) {
			return api;
		}
		const open = api.found.repositories;
		return open.length > 0 ? { ok: true, found: open } : { ok: false, why: vscode.l10n.t('No git repository is open in this window.') };
	}

	/**
	 * The one repository a command means.
	 *
	 * The one whose box or title the command was run from, where it was run from Source Control;
	 * else the one holding the file being edited; else the only one; else the only one with changes;
	 * else the reader is asked, since guessing between two repositories writes a message into the
	 * wrong box.
	 */
	async repositoryFor(from: vscode.Uri | undefined, editing: vscode.Uri | undefined): Promise<Found<GitRepository>> {
		const api = await this.api();
		if (!api.ok) {
			return api;
		}
		const open = api.found.repositories;
		if (open.length === 0) {
			return { ok: false, why: vscode.l10n.t('No git repository is open in this window.') };
		}
		const named = from ? api.found.getRepository(from) : null;
		if (named) {
			return { ok: true, found: named };
		}
		const holding = editing && editing.scheme === 'file' ? api.found.getRepository(editing) : null;
		if (holding) {
			return { ok: true, found: holding };
		}
		if (open.length === 1) {
			return { ok: true, found: open[0] };
		}
		const changed = open.filter(hasChanges);
		if (changed.length === 1) {
			return { ok: true, found: changed[0] };
		}
		const picked = await vscode.window.showQuickPick(
			(changed.length > 0 ? changed : open).map(repository => ({ label: path.basename(repository.rootUri.fsPath), description: repository.rootUri.fsPath, repository })),
			{ placeHolder: vscode.l10n.t('Which repository?') });
		return picked ? { ok: true, found: picked.repository } : { ok: false, why: '' };
	}

	/**
	 * What `@git` sends: everything since the last commit in every repository that has any, fitted
	 * to `budget`. Every repository and not the first one, for the reason `@problems` reads every
	 * folder - a change in the second one is still a change somebody made, and a model told there
	 * were none there answers about a workspace that is not the one on screen. With several, each
	 * path starts with its repository's folder.
	 */
	async describeChanges(budget: number): Promise<Found<string>> {
		const listed = await this.repositories();
		if (!listed.ok) {
			return listed;
		}
		const read: { repository: GitRepository; files: FilePatch[] }[] = [];
		try {
			for (const repository of changedFirst(listed.found)) {
				read.push({ repository, files: await this.text.sinceLastCommit(repository.rootUri.fsPath) });
			}
		} catch (error) {
			return { ok: false, why: vscode.l10n.t('Git could not read the changes: {0}', error instanceof Error ? error.message : String(error)) };
		}
		const changed = read.filter(one => one.files.length > 0);
		if (changed.length === 0) {
			const heading = read.length > 1 ? `Changes since the last commit in ${read.length} repositories:` : headingFor(read[0].repository, 1);
			return { ok: true, found: describeDiffWithin([], budget, heading) };
		}
		if (changed.length === 1) {
			return { ok: true, found: describeDiffWithin(changed[0].files, budget, headingFor(changed[0].repository, read.length)) };
		}
		const names = foldersOf(changed.map(one => one.repository));
		const pooled = changed.flatMap((one, at) => underFolder(one.files, names[at]));
		const heading = `Changes since the last commit in ${changed.length} repositories: ${names.join(', ')}. Each path starts with its repository's folder.`;
		return { ok: true, found: describeDiffWithin(pooled, budget, heading) };
	}

	/** Whether anything in any repository differs from its last commit, for a command that has nothing to say otherwise. */
	async anythingChanged(): Promise<Found<boolean>> {
		const listed = await this.repositories();
		if (!listed.ok) {
			return listed;
		}
		try {
			for (const repository of changedFirst(listed.found)) {
				if ((await this.text.sinceLastCommit(repository.rootUri.fsPath)).length > 0) {
					return { ok: true, found: true };
				}
			}
			return { ok: true, found: false };
		} catch (error) {
			return { ok: false, why: vscode.l10n.t('Git could not read the changes: {0}', error instanceof Error ? error.message : String(error)) };
		}
	}

	/** What a commit made now in `repository` would take. See `GitText.forCommit`. */
	forCommit(repository: GitRepository): Promise<CommitChanges> {
		// What the editor's own smart commit takes: the new files too, unless it has been told to take
		// tracked files only or shows new files apart from the rest (`extensions/git/src/commands.ts`).
		const git = vscode.workspace.getConfiguration('git', repository.rootUri);
		const withUntracked = git.get<string>('smartCommitChanges', 'all') !== 'tracked' && git.get<string>('untrackedChanges', 'mixed') === 'mixed';
		return this.text.forCommit(repository.rootUri.fsPath, withUntracked);
	}

	recentMessages(repository: GitRepository, most: number): Promise<string[]> {
		return this.text.recentMessages(repository.rootUri.fsPath, most);
	}

	branchRefs(repository: GitRepository): Promise<{ remoteHead?: string; branches: string[]; remotes: string[] }> {
		return this.text.branchRefs(repository.rootUri.fsPath);
	}

	branch(repository: GitRepository, base: string): Promise<BranchChanges | undefined> {
		return this.text.branch(repository.rootUri.fsPath, base);
	}

	/**
	 * The branch this one was made from, as the git extension answers Compare with Merge Base - read
	 * from `branch.<name>.vscode-merge-base` and the reflog. As `origin/main`, the form `baseFor`
	 * compares, whether the extension gave the remote as part of the name or beside it.
	 */
	async branchBase(repository: GitRepository): Promise<string | undefined> {
		const name = repository.state.HEAD?.name;
		if (!name || !repository.getBranchBase) {
			return undefined;
		}
		try {
			const base = await repository.getBranchBase(name);
			if (!base?.name) {
				return undefined;
			}
			return base.remote && !base.name.startsWith(`${base.remote}/`) ? `${base.remote}/${base.name}` : base.name;
		} catch {
			return undefined;
		}
	}

	/**
	 * The git extension's API, or why it cannot be had. Waits a moment for it to finish looking for
	 * repositories, since a question asked just after the window opened is asked before it has.
	 */
	private async api(): Promise<Found<GitApi>> {
		if (!vscode.workspace.isTrusted) {
			return { ok: false, why: vscode.l10n.t('Git does not run in a workspace you have not trusted, so there are no changes to read.') };
		}
		if (!vscode.workspace.getConfiguration('git').get<boolean>('enabled', true)) {
			return { ok: false, why: vscode.l10n.t('Git is turned off (git.enabled), so there are no changes to read.') };
		}
		const extension = vscode.extensions.getExtension<GitExtension>('vscode.git');
		if (!extension) {
			return { ok: false, why: vscode.l10n.t('The Git extension is disabled, so there are no changes to read.') };
		}
		let api: GitApi;
		try {
			const exports = extension.isActive ? extension.exports : await extension.activate();
			// The setting was on, read above; so this is the git extension having found no git to run.
			if (!exports.enabled) {
				return { ok: false, why: vscode.l10n.t('Git was not found on this machine, so there are no changes to read.') };
			}
			api = exports.getAPI(1);
		} catch {
			return { ok: false, why: vscode.l10n.t('The Git extension is disabled, so there are no changes to read.') };
		}
		if (api.state !== 'initialized') {
			await new Promise<void>(resolve => {
				const timer = setTimeout(done, DISCOVERY_PATIENCE_MS);
				const listening = api.onDidChangeState(state => state === 'initialized' && done());
				function done() {
					clearTimeout(timer);
					listening.dispose();
					resolve();
				}
			});
		}
		return { ok: true, found: api };
	}
}

/** Whether the git extension shows anything changed in a repository - its own view, which is enough to choose between two. */
function hasChanges(repository: GitRepository): boolean {
	const state = repository.state;
	return state.indexChanges.length + state.workingTreeChanges.length + (state.untrackedChanges?.length ?? 0) + state.mergeChanges.length > 0;
}

function folderOf(repository: GitRepository): string {
	return path.basename(repository.rootUri.fsPath);
}

/** The repositories to read, the ones with changes first, at most `MOST_REPOSITORIES`. */
function changedFirst(repositories: readonly GitRepository[]): GitRepository[] {
	return [...repositories.filter(hasChanges), ...repositories.filter(one => !hasChanges(one))].slice(0, MOST_REPOSITORIES);
}

/** What each repository's paths are put under: its folder, and its parent's too where two share a name. */
function foldersOf(repositories: readonly GitRepository[]): string[] {
	const names = repositories.map(folderOf);
	return repositories.map((one, at) => names.filter(name => name === names[at]).length > 1
		? `${path.basename(path.dirname(one.rootUri.fsPath))}/${names[at]}`
		: names[at]);
}

/** What the model is told the changes are, and where: the folder and the branch, since both are in the question somebody asks. */
function headingFor(repository: GitRepository, repositories: number): string {
	const branch = repository.state.HEAD?.name;
	const where = repositories > 1 ? ` in ${folderOf(repository)}` : '';
	return `Changes since the last commit${where}${branch ? `, on the branch ${branch}` : ''}:`;
}
