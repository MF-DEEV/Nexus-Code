/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What a task changed, in the editor's own multi-file diff.
//
// The same surface the panel's own Review uses, and for the same reasons: it folds what did not
// change, walks the changes with a key, and offers **Revert Block** per hunk - which the editor
// gives only where the left-hand side is read-only and the right-hand side is a real, writable
// file. So the left is `git show <base>:<path>` served through a scheme of its own, and the right
// is the file in the worktree.
//
// The base is named in the title rather than left to be guessed at: a diff whose base is not said
// is the bug every editor that shipped this before has an issue open about, where the reader merges
// their work and the panel goes on showing it as outstanding because the comparison was against the
// remote all along. Here it is against the reader's own files as they were when the task started.
//
// One thing follows from Revert Block being real: reverting a hunk edits the worktree's buffer, and
// the commit after it reads the disk. So a document under a task's worktree is saved shortly after
// it changes - there is no reader's half-typed line to protect in there, and a revert nobody saved
// is a revert the task's next commit undoes.

import * as path from 'path';
import * as vscode from 'vscode';
import { ChangesReview } from '../changesReview';
import { fileReviewTitle, reviewTitle } from '../pure/tasks/words';
import { TaskRecord } from '../pure/tasks/taskState';
import { WorktreeGit } from './worktreeGit';

/** Where a file's text before the task is served from. Read-only by construction. */
export const TASK_BASE_SCHEME = 'nexus-task-base';

/** The identity of a task's review tab: one per task, so two finished tasks can both be read. */
const SOURCE_SCHEME = 'nexus-changes';

/** How long a worktree document sits changed before it is put on disk. */
const SAVE_AFTER_MS = 500;

/**
 * The text a file had before the task touched it.
 *
 * Addressed by task and path with the commit in the query, where it cannot be mistaken for part of
 * the name; answered from git, and cached, because the editor asks for the same document again on
 * every scroll and a `git show` per keystroke is a process per keystroke.
 */
export class TaskBaseProvider implements vscode.TextDocumentContentProvider {

	private readonly cache = new Map<string, string>();

	constructor(
		private readonly git: WorktreeGit,
		private readonly worktreeOf: (taskId: string) => string | undefined,
	) { }

	async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
		const held = this.cache.get(uri.toString());
		if (held !== undefined) {
			return held;
		}
		const [taskId, ...rest] = uri.path.replace(/^\//, '').split('/');
		const worktree = this.worktreeOf(taskId);
		const ref = new URLSearchParams(uri.query).get('ref');
		if (!worktree || !ref || rest.length === 0) {
			return '';
		}
		try {
			const text = (await this.git.show(worktree, ref, rest.join('/'))).toString('utf8');
			this.cache.set(uri.toString(), text);
			return text;
		} catch {
			// A file the task created has no text before it, which the editor draws as an addition.
			return '';
		}
	}

	/** Forgotten when its worktree goes, so a path reused by a later task cannot answer with the old text. */
	forget(taskId: string): void {
		for (const key of [...this.cache.keys()]) {
			if (key.includes(`/${taskId}/`)) {
				this.cache.delete(key);
			}
		}
	}
}

export class TaskReview implements vscode.Disposable {

	private readonly saving = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly watch: vscode.Disposable;

	constructor(
		private readonly git: WorktreeGit,
		private readonly review: ChangesReview,
		private readonly worktrees: () => readonly string[],
	) {
		this.watch = vscode.workspace.onDidChangeTextDocument(event => this.saveLater(event.document));
	}

	dispose(): void {
		for (const timer of this.saving.values()) {
			clearTimeout(timer);
		}
		this.saving.clear();
		this.watch.dispose();
	}

	/**
	 * Opens the diff of one task. False where the task has changed nothing, which is the caller's
	 * cue to say so rather than to open an empty tab.
	 */
	async open(record: TaskRecord): Promise<boolean> {
		const rows = await this.git.nameStatus(record.worktreePath, record.baseCommit).catch(() => []);
		if (rows.length === 0) {
			return false;
		}
		const binary = new Set((await this.git.numstat(record.worktreePath, record.baseCommit).catch(() => []))
			.filter(one => one.binary).map(one => one.path));
		const resources = rows.filter(one => !binary.has(one.path)).map(one => ({
			// A file the task made has nothing before it; one it deleted has nothing after it. Both
			// halves absent rather than pointed at something that is not there - the shape the git
			// extension's own multi-diff uses, and the one the editor draws correctly.
			...(one.kind === 'A' ? {} : { originalUri: this.baseUri(record, one.path) }),
			...(one.kind === 'D' ? {} : { modifiedUri: vscode.Uri.file(path.join(record.worktreePath, one.path)) }),
		}));
		if (resources.length === 0) {
			return false;
		}
		return await this.review.openWith(
			reviewTitle(record.title),
			resources,
			vscode.Uri.from({ scheme: SOURCE_SCHEME, path: `/task/${record.id}` }),
			tab => this.isOwnTab(tab, record.id));
	}

	/**
	 * Opens one file's change, base against the worktree, for a row in the window's list of files.
	 * A file the task made is opened as itself, and one it deleted as its text before: a diff with
	 * one side missing says nothing the plain file does not.
	 */
	async openFile(record: TaskRecord, relative: string, kind: string): Promise<void> {
		const after = vscode.Uri.file(path.join(record.worktreePath, relative));
		if (kind === 'A') {
			await vscode.window.showTextDocument(after, { preview: true });
			return;
		}
		const before = this.baseUri(record, relative);
		if (kind === 'D') {
			await vscode.window.showTextDocument(before, { preview: true });
			return;
		}
		await vscode.commands.executeCommand('vscode.diff', before, after, fileReviewTitle(record.title, relative), { preview: true });
	}

	private baseUri(record: TaskRecord, relative: string): vscode.Uri {
		return vscode.Uri.from({
			scheme: TASK_BASE_SCHEME,
			path: `/${record.id}/${relative}`,
			query: `ref=${record.baseCommit}`,
		});
	}

	/** Whether a tab is this task's own review, so opening it again replaces only that one. */
	private isOwnTab(tab: vscode.Tab, taskId: string): boolean {
		const input = tab.input;
		if (!(input instanceof vscode.TabInputTextMultiDiff)) {
			return false;
		}
		return input.textDiffs.some(one => one.original?.scheme === TASK_BASE_SCHEME && one.original.path.startsWith(`/${taskId}/`));
	}

	/**
	 * A worktree document put on disk shortly after it changes.
	 *
	 * Only under a task's own worktree: everything else in the window is the reader's, and saving
	 * somebody's file because they looked at it is not this feature's business.
	 */
	private saveLater(document: vscode.TextDocument): void {
		if (document.uri.scheme !== 'file' || !document.isDirty) {
			return;
		}
		if (!this.worktrees().some(one => document.uri.fsPath.startsWith(one + path.sep))) {
			return;
		}
		const key = document.uri.toString();
		clearTimeout(this.saving.get(key));
		this.saving.set(key, setTimeout(() => {
			this.saving.delete(key);
			void document.save();
		}, SAVE_AFTER_MS));
	}
}
