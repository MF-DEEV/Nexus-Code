/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What a background task is, and which way it may go next.
//
// A task is a conversation pinned to a git worktree, and the one thing every surface has to agree
// on is where it is: the row in the window, the strip above the composer, the badge, the toast and
// the manager's own bookkeeping all read the same record. So the record and the rules for changing
// it live here, in a module with nothing else in it, and the rules are a table rather than a run
// of `if`s spread through the manager - a table can be pinned whole by one test, and a move that
// is not in it does nothing rather than doing something nobody wrote down.
//
// Twelve states, in three groups. Five are *live* - queued, waiting, setting up, running, needing
// somebody - and only those can be interrupted, because interruption is what the editor closing
// does to a task that was going. Five are *finished* in one way or another - done, failed, stopped,
// interrupted, applied - and from those a task can be continued, applied, kept or lost. Two are
// *over*: kept (the branch stays, the folder is gone) and lost (the folder went without anybody
// asking). Nothing moves out of those; a record is removed, not transitioned.

/** Where a task is. Written in kebab-case on the wire and as a CSS class; camelCase here. */
export type TaskStatus =
	| 'queued'       // waiting for one of maxParallel slots
	| 'waiting'      // has a slot, blocked on the per-model gate
	| 'settingUp'    // worktree being made, snapshot, includes, tasks, setupCommand
	| 'running'
	| 'needsYou'     // an approval is pending
	| 'done'
	| 'failed'
	| 'stopped'
	| 'interrupted'  // recorded as live when the editor closed
	| 'applied'      // Apply to workspace succeeded (worktree kept)
	| 'kept'         // worktree removed, branch kept
	| 'lost';        // worktree gone from disk

/**
 * What an approval is about, in the words the foreground already uses for the same question. The
 * last three are Claude Code's when it runs a task: a file outside the copy, the network, and a tool
 * the task has no rule for.
 */
export type QuestionKind = 'command' | 'change' | 'create' | 'replace' | 'mcp' | 'browserless' | 'read' | 'fetch' | 'use';

export interface TaskQuestion {
	readonly kind: QuestionKind;
	/** What it wants to do, as the card would say it: `npm test`, `src/a.ts`. */
	readonly what: string;
	readonly because: string;
	/** Whether "Always" is an answer this question takes. */
	readonly offerAlways: boolean;
	readonly askedAt: number;
}

/** What a task keeps of the agent it was started as: enough to draw it and to hold it to its tools. */
export interface TaskAgentRef {
	readonly id: string;
	readonly name: string;
	readonly icon: string;
	readonly readOnly: boolean;
	/** Where its file was read from; empty for a built-in. */
	readonly from: string;
	readonly hash: string;
}

/** `base..HEAD` in the worktree, as `git diff --numstat` counts it. */
export interface TaskCounts {
	readonly files: number;
	readonly added: number;
	readonly removed: number;
}

/** Nothing changed yet. */
export const NO_COUNTS: TaskCounts = { files: 0, added: 0, removed: 0 };

export interface TaskRecord {
	readonly id: string;
	/** `titleOf(first question)`, which is also the conversation's title. */
	readonly title: string;
	readonly conversationId: string;
	/** The main checkout, as an fsPath. */
	readonly repoRoot: string;
	readonly worktreePath: string;
	/** `nexus/<slug>-<id>`. */
	readonly branch: string;
	/** HEAD of the main checkout when the task started. */
	readonly baseHead: string;
	/** The snapshot commit, or `baseHead` when the tree was clean. */
	readonly baseCommit: string;
	/** What was carried into the worktree from the reader's uncommitted work. */
	readonly snapshot: { readonly tracked: number; readonly untracked: number };
	readonly status: TaskStatus;
	readonly model: string;
	readonly createdAt: number;
	readonly updatedAt: number;
	readonly startedAt?: number;
	readonly endedAt?: number;
	/** Turns run so far; also the commit numbering. */
	readonly turns: number;
	/** Refreshed after every turn. */
	readonly counts: TaskCounts;
	/** The current step, or the waiting sentence. */
	readonly lastLabel: string;
	/** Steps the current turn has taken out of its budget, for the bar on the card. */
	readonly stepsTaken?: number;
	/** The named agent it runs as, where it was started as one (`pure/agents.ts`). */
	readonly agent?: TaskAgentRef;
	/** The routine that started it, where one did; such a task runs with nobody asked first. */
	readonly routine?: { readonly id: string; readonly name: string };
	/** While `needsYou`. */
	readonly question?: TaskQuestion;
	readonly error?: string;
	/** While `waiting`. */
	readonly waitingOn?: { readonly model: string; readonly heldBy: string };
	/** While a 503 is being retried. */
	readonly busy?: { readonly attempt: number; readonly nextInMs: number };
	/** Dependency links setup made, removed on teardown and never followed. */
	readonly linked?: readonly string[];
	readonly setup?: { readonly copied: number; readonly tasksRun: number; readonly setupExit?: number | null };
	/**
	 * The last Apply. `head` is the worktree's HEAD at that moment, which is the base a second
	 * Apply diffs from - without it the files the first Apply wrote read as the reader's own
	 * uncommitted changes and every one of them is refused.
	 */
	readonly applied?: { readonly at: number; readonly turn: string; readonly files: number; readonly head: string };
	/** When the reader last looked at this task; a finish after it counts on the badge. */
	readonly seenAt?: number;
	/** Ended because the loop used every step it was allowed, rather than because it was done. */
	readonly outOfSteps?: boolean;
	/** Who stopped it: a Stop the reader pressed is not news, a step budget is. */
	readonly stoppedBy?: 'you' | 'steps';
}

/** The ledger's key in `workspaceState`: `TaskRecord[]`, kilobytes, never text. */
export const TASKS_KEY = 'nexusAi.tasks';

/** What the manager broadcasts. Not the transition alphabet - a surface reads these, a record obeys those. */
export interface TaskEvent {
	readonly kind: 'started' | 'changed' | 'finished' | 'failed' | 'stopped' | 'needsYou' | 'removed';
	readonly task: TaskRecord;
}

/**
 * The transition alphabet. `queue` is how a record begins and is legal from nowhere: a task is
 * born queued, and continuing one is `continue`, which is a different thing said differently.
 */
export type TaskEventKind =
	| 'queue' | 'wait' | 'setup' | 'run' | 'ask' | 'answered'
	| 'finish' | 'fail' | 'stop' | 'continue' | 'interrupt' | 'apply' | 'keep' | 'lose';

/** What a surface may offer on a task in a given state. */
export type TaskVerb =
	| 'stop' | 'allow' | 'always' | 'deny'
	| 'review' | 'apply' | 'keep' | 'discard' | 'open' | 'continue'
	| 'forget' | 'openWindow';

const LIVE: Record<TaskStatus, boolean> = {
	queued: true, waiting: true, settingUp: true, running: true, needsYou: true,
	done: false, failed: false, stopped: false, interrupted: false, applied: false, kept: false, lost: false,
};

/** Every status, in the order a list would show them. Derived from a record so none can be missed. */
export const TASK_STATUSES: readonly TaskStatus[] = Object.keys(LIVE) as TaskStatus[];

/** Something is still happening, or about to. */
export function isLive(status: TaskStatus): boolean {
	return LIVE[status];
}

/** A folder on disk belongs to this task, or is about to. Only kept and lost have given theirs up. */
export function hasWorktree(status: TaskStatus): boolean {
	return status !== 'kept' && status !== 'lost';
}

/** The states a finished task rests in, from which it can be continued, applied, kept or lost. */
const FINISHED: readonly TaskStatus[] = ['done', 'failed', 'stopped', 'interrupted', 'applied'];

/**
 * The table. Each event names where it may start and where it ends; anything not written here is
 * not a move. Read against `TASK_STATUSES` by the tests, which pin every cell.
 */
const MOVES: Record<TaskEventKind, { readonly from: readonly TaskStatus[]; readonly to: TaskStatus }> = {
	queue: { from: [], to: 'queued' },
	wait: { from: ['queued', 'running'], to: 'waiting' },
	setup: { from: ['queued'], to: 'settingUp' },
	run: { from: ['queued', 'waiting', 'settingUp'], to: 'running' },
	ask: { from: ['running'], to: 'needsYou' },
	answered: { from: ['needsYou'], to: 'running' },
	finish: { from: ['running'], to: 'done' },
	fail: { from: ['settingUp', 'running'], to: 'failed' },
	stop: { from: ['queued', 'waiting', 'settingUp', 'running', 'needsYou'], to: 'stopped' },
	continue: { from: FINISHED, to: 'queued' },
	interrupt: { from: TASK_STATUSES.filter(isLive), to: 'interrupted' },
	apply: { from: FINISHED, to: 'applied' },
	keep: { from: FINISHED, to: 'kept' },
	lose: { from: TASK_STATUSES.filter(hasWorktree), to: 'lost' },
};

/** Every event, for a test that walks the whole table. */
export const TASK_EVENTS: readonly TaskEventKind[] = Object.keys(MOVES) as TaskEventKind[];

/** Whether the table has a cell for this move. */
export function canTransition(status: TaskStatus, event: TaskEventKind): boolean {
	return MOVES[event].from.includes(status);
}

/** The record without these keys, so a field that belongs to a state it has left is gone rather than `undefined`. */
function without<K extends keyof TaskRecord>(record: TaskRecord, keys: readonly K[]): TaskRecord {
	const copy: Partial<TaskRecord> = { ...record };
	for (const key of keys) {
		delete copy[key];
	}
	return copy as TaskRecord;
}

/** The record with an end time, where there is one to give it. */
function ended(record: TaskRecord, at: number | undefined): TaskRecord {
	return at === undefined ? record : { ...record, endedAt: at };
}

/**
 * The record after this event, or the same record where the event is not a move from where it is.
 *
 * Fields that only mean something in a state are dropped on the way out of it: a question does
 * not outlive `needsYou`, and a task continued after a failure does not carry the failure's
 * `error`, its `startedAt` or its `endedAt` into the queue. Given `now`, timestamps are stamped;
 * without it they are left alone, so a test can walk the whole table with one fixed record.
 */
export function transition(record: TaskRecord, event: TaskEventKind, now?: number): TaskRecord {
	if (!canTransition(record.status, event)) {
		return record;
	}
	const status = MOVES[event].to;
	const stamped: TaskRecord = { ...record, status, updatedAt: now ?? record.updatedAt };
	switch (event) {
		case 'setup':
			// This run's start, not the first one's: a continued task is sorted and timed by it.
			return now === undefined ? stamped : { ...stamped, startedAt: now };
		case 'answered':
			return without(stamped, ['question']);
		case 'run':
			// Out of the queue is a start too: a continued task has its worktree already and goes
			// straight to running, and a row sorted and timed by `startedAt` would otherwise show the
			// first run's clock on the second. From `waiting` or `settingUp` the run is the same run.
			return without(record.status === 'queued' && now !== undefined ? { ...stamped, startedAt: now } : stamped, ['waitingOn']);
		case 'finish':
		case 'fail':
		case 'stop':
		case 'interrupt':
			return without(ended(stamped, now ?? record.endedAt), ['question', 'waitingOn', 'busy']);
		case 'continue':
			return without(stamped, ['question', 'waitingOn', 'busy', 'startedAt', 'endedAt', 'error', 'outOfSteps', 'stoppedBy']);
		case 'keep':
		case 'lose':
			// A task that already ended keeps its end; one that had not is over now.
			return without(ended(stamped, record.endedAt ?? now), ['question', 'waitingOn', 'busy']);
		default:
			return stamped;
	}
}

/**
 * What may be offered on a task in this state, primary first.
 *
 * `open` is on every row: the task is its conversation, and watching a live one in the panel is
 * the whole reason the mirror exists. `openWindow` follows `hasWorktree`; a state that has not
 * made its folder yet answers to it here, and the manager masks it against the disk.
 */
export function verbsFor(status: TaskStatus): readonly TaskVerb[] {
	switch (status) {
		case 'queued':
		case 'waiting':
		case 'settingUp':
		case 'running':
			return ['stop', 'open', 'openWindow'];
		case 'needsYou':
			return ['allow', 'always', 'deny', 'stop', 'open', 'openWindow'];
		case 'done':
		case 'failed':
		case 'stopped':
			return ['review', 'apply', 'open', 'continue', 'keep', 'discard', 'openWindow'];
		case 'interrupted':
			return ['continue', 'review', 'apply', 'open', 'keep', 'discard', 'openWindow'];
		case 'applied':
			return ['review', 'open', 'continue', 'keep', 'discard', 'openWindow'];
		case 'kept':
		case 'lost':
			return ['discard', 'forget', 'open'];
	}
}

/**
 * The ledger as it should read after the editor comes back.
 *
 * Anything recorded as live was cut off by the editor closing - nothing else leaves a live record
 * behind - so it is interrupted, which is the state that offers a way on. Then the disk is asked:
 * a task whose folder is gone is lost, whatever it was. In that order, because a task that was
 * running when its folder went is lost and not interrupted, and only the disk can say so.
 *
 * `now` is when the editor came back, which is the nearest thing to when the task ended that
 * anybody can know: the moment it was cut off was never written down, and a row that says a task
 * ended at its last label change is a row that says it ended before its last step.
 */
export function reconcile(records: readonly TaskRecord[], exists: (path: string) => boolean, now: number): TaskRecord[] {
	return records.map(record => {
		let next = record;
		if (isLive(next.status)) {
			next = transition(next, 'interrupt', now);
		}
		if (hasWorktree(next.status) && !exists(next.worktreePath)) {
			next = transition(next, 'lose', now);
		}
		return next;
	});
}

/**
 * True while one more worktree may be made. Everything that has a folder, or is queued to make
 * one, counts; kept and lost have given theirs up and do not.
 */
export function withinWorktreeLimit(records: readonly TaskRecord[], most: number): boolean {
	let held = 0;
	for (const record of records) {
		if (hasWorktree(record.status)) {
			held++;
		}
	}
	return held < most;
}
