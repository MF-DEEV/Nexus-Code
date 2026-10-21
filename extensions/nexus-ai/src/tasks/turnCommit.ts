/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { countsOf } from '../pure/tasks/gitPlan';
import { turnMessageFor } from '../pure/tasks/naming';
import { TaskCounts } from '../pure/tasks/taskState';
import { commitFailedLabel, committedLabel, hooksSkippedLabel } from '../pure/tasks/words';
import { Step } from '../pure/reasoning';
import { WorktreeGit } from './worktreeGit';

// The commit at the end of every turn of a background task, whoever answered it.
//
// The panel's own loop, Claude Code and Codex all end a turn here, so the review means the same thing
// for each: a task's changes are always `baseCommit..HEAD`, whatever happened in between and however
// the turn ended. Nothing here imports `vscode`, for the reason nothing in a task's run does.

export interface TurnCommitDeps {
	readonly worktreePath: string;
	readonly branch: string;
	readonly title: string;
	/** The commit the counts are measured from. */
	readonly baseCommit: string;
	readonly git: WorktreeGit;
}

export class TurnCommitter {

	/** How many turns have been committed, which is also what the next commit is numbered. */
	private committed = 0;
	/** Said once per task: every git call runs with the repository's hooks switched off. */
	private saidAboutHooks = false;

	constructor(private readonly deps: TurnCommitDeps) { }

	get count(): number {
		return this.committed;
	}

	/** Set when a conversation is put back after a reload, so the numbering carries on. */
	set count(value: number) {
		this.committed = value;
	}

	/**
	 * The turn's own commit, and what the task has changed altogether, with the rows that say so
	 * pushed onto `rows`. Counted from `baseCommit` rather than from the last commit: the row and the
	 * review are about the task, not about its most recent minute. A commit that fails is a row and
	 * not an exception: the work is still in the worktree, and saying so is more use than throwing
	 * the answer away.
	 */
	async commit(rows: Step[], ending?: 'stopped' | 'interrupted'): Promise<TaskCounts> {
		const number = this.committed + 1;
		try {
			const done = await this.deps.git.commitAll(this.deps.worktreePath, turnMessageFor(number, this.deps.title, ending));
			this.committed = number;
			const counts = countsOf(await this.deps.git.numstat(this.deps.worktreePath, this.deps.baseCommit));
			if (done.committed) {
				rows.push({ kind: 'tool', label: committedLabel(number, this.deps.branch, counts), state: 'done' });
				if (!this.saidAboutHooks) {
					this.saidAboutHooks = true;
					rows.push({ kind: 'tool', label: hooksSkippedLabel(), state: 'done' });
				}
			}
			return counts;
		} catch (error) {
			const because = error instanceof Error ? error.message : String(error);
			rows.push({ kind: 'tool', label: commitFailedLabel(number), detail: because, state: 'failed' });
			// The counts are still worth asking for - they are simply of the last commit rather than of
			// this turn. An index left locked by a killed editor is the ordinary reason to be here.
			return await this.counted();
		}
	}

	/** What the task has changed altogether, or nothing where even that cannot be asked. */
	async counted(): Promise<TaskCounts> {
		try {
			return countsOf(await this.deps.git.numstat(this.deps.worktreePath, this.deps.baseCommit));
		} catch {
			return { files: 0, added: 0, removed: 0 };
		}
	}
}
