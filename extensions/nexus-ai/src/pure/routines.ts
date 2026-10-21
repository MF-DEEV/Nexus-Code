/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// A routine: a background task that starts itself.
//
// Grok Bot's routines are a bot run on a schedule or on an event somewhere else. Here they are a task
// - the same sentence, agent and model the window would start by hand - started when the clock says
// so (every weekday at nine, every night, every hour) or when something happens in this repository:
// a commit, a file saved, the tests failing in a terminal. What it produces is what any task
// produces: a branch to review, and nothing in the reader's own files until they apply it.
//
// **A routine is the reader's, on this machine, never the repository's.** It lives in the
// extension's global state, keyed to the repository it was made in, and a cloned repository cannot
// bring one: a routine is code that runs while nobody is watching, and the one thing that may decide
// to run something unattended is the person on whose machine it runs. It is pinned to the hash of
// the agent file it runs as, so a pull that rewrites the agent's instructions pauses it rather than
// running the new ones unread.
//
// **It runs only while the editor is open.** Nothing here installs a system scheduler; a time that
// passed while the editor was closed is run once when it opens, not once per time missed.
//
// **It can never run away.** One run of a routine at a time; a routine woken by events waits ten
// minutes between runs; and every routine together starts at most `runsPerDay` tasks a day. Each
// limit is a sentence on the routine's row when it holds, never a silent skip.

export type RoutineTrigger =
	| { readonly kind: 'daily'; readonly at: string; readonly weekdays: boolean }
	| { readonly kind: 'every'; readonly hours: number }
	| { readonly kind: 'commit' }
	| { readonly kind: 'save'; readonly glob: string }
	| { readonly kind: 'testsRed' };

export interface RoutineRun {
	readonly at: number;
	/** The task it started, or the sentence saying why it did not. */
	readonly taskId?: string;
	readonly skipped?: string;
}

export interface Routine {
	readonly id: string;
	/** The repository it belongs to, as the main checkout's real path. */
	readonly repoRoot: string;
	/** What the task is asked, as it would be typed into the window. */
	readonly prompt: string;
	/** The agent it runs as, by id; empty for none. */
	readonly agent: string;
	/** Of the agent's file when the routine was made; a change pauses the routine. */
	readonly agentHash: string;
	readonly agentName: string;
	readonly model: string;
	readonly trigger: RoutineTrigger;
	readonly enabled: boolean;
	/** Why it is paused although it was left on, where it is. */
	readonly paused?: string;
	readonly createdAt: number;
	/** The last time it was due, whether or not it ran, so a time is not run twice. */
	readonly lastDueAt?: number;
	readonly runs: readonly RoutineRun[];
	/**
	 * When it started a task in the last day. Apart from `runs`, which keeps the last few of anything
	 * for the row: counted from those, an hourly routine could never be seen to pass a cap above ten.
	 */
	readonly starts?: readonly number[];
}

/** The routines' key in global state: every repository's, each tagged with its own. */
export const ROUTINES_KEY = 'nexusAi.routines';

/** How long a routine woken by events waits after its last run before another. */
export const EVENT_GAP_MS = 10 * 60 * 1000;

/** How many runs a routine remembers. */
export const MOST_RUNS_KEPT = 10;

/** How long a burst of saves is let settle before it counts as one. */
export const SAVE_SETTLE_MS = 5000;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** `09:00` as hours and minutes, or undefined where it is not a time of day. */
function clock(at: string): { readonly hours: number; readonly minutes: number } | undefined {
	const found = /^(?<hours>[01]?\d|2[0-3]):(?<minutes>[0-5]\d)$/.exec(at.trim());
	return found?.groups ? { hours: Number(found.groups.hours), minutes: Number(found.groups.minutes) } : undefined;
}

/** Whether a trigger is the clock's rather than an event's. */
export function timed(trigger: RoutineTrigger): boolean {
	return trigger.kind === 'daily' || trigger.kind === 'every';
}

/**
 * The first time after `after` the clock says to run, in the reader's own time zone. Undefined for
 * a trigger that is an event, or a time of day that is not one.
 */
export function nextDue(trigger: RoutineTrigger, after: number, createdAt: number): number | undefined {
	if (trigger.kind === 'every') {
		const step = Math.max(1, Math.round(trigger.hours)) * HOUR;
		const passed = Math.floor((after - createdAt) / step) + 1;
		return createdAt + Math.max(1, passed) * step;
	}
	if (trigger.kind !== 'daily') {
		return undefined;
	}
	const time = clock(trigger.at);
	if (!time) {
		return undefined;
	}
	const from = new Date(after);
	for (let tries = 0; tries < 8; tries++) {
		// Built afresh for each day rather than moved along: a time that does not exist on the day the
		// clocks go forward is pushed an hour on, and a date moved from there would keep that hour.
		const day = new Date(from.getFullYear(), from.getMonth(), from.getDate() + tries, time.hours, time.minutes, 0, 0);
		const weekday = day.getDay();
		if (day.getTime() > after && (!trigger.weekdays || (weekday !== 0 && weekday !== 6))) {
			return day.getTime();
		}
	}
	return undefined;
}

/**
 * Whether a timed routine is due now: a time came after the last one it was due at. A time that
 * passed while the editor was closed is due once, however many passed.
 */
export function isDue(routine: Routine, now: number): boolean {
	if (!timed(routine.trigger)) {
		return false;
	}
	const from = routine.lastDueAt ?? routine.createdAt;
	const next = nextDue(routine.trigger, from, routine.createdAt);
	return next !== undefined && next <= now;
}

export interface FireCheck {
	readonly enabled: boolean;
	readonly trusted: boolean;
	/** One of this routine's tasks is still going. */
	readonly running: boolean;
	/** Tasks every routine started in the last day. */
	readonly startedToday: number;
	readonly runsPerDay: number;
	/** The agent's file hash now, or undefined where it runs as none or the agent is gone. */
	readonly agentHash: string | undefined;
	readonly agentGone: boolean;
}

/** Whether a routine may start a task now, and the sentence for its row where it may not. */
export function mayRun(routine: Routine, now: number, check: FireCheck): { readonly run: true } | { readonly run: false; readonly because: string; readonly pause?: true } {
	if (!check.enabled || routine.paused) {
		return { run: false, because: routine.paused ?? 'It is turned off.' };
	}
	if (!check.trusted) {
		return { run: false, because: 'Skipped: this workspace is not trusted, and a routine runs commands unattended.' };
	}
	if (routine.agent && check.agentGone) {
		return { run: false, because: `Paused: the agent ${routine.agentName} is gone. Pick another agent or delete this routine.`, pause: true };
	}
	if (routine.agent && check.agentHash !== routine.agentHash) {
		return { run: false, because: `Paused: ${routine.agentName}'s instructions changed since this routine was made. Turn it on again to run the new ones.`, pause: true };
	}
	if (check.running) {
		return { run: false, because: 'Skipped: the last run is still going.' };
	}
	const last = routine.runs.find(one => one.taskId)?.at;
	if (!timed(routine.trigger) && last !== undefined && now - last < EVENT_GAP_MS) {
		return { run: false, because: `Skipped: it ran ${Math.max(1, Math.round((now - last) / 60000))} min ago, and waits ten minutes between runs.` };
	}
	if (check.startedToday >= check.runsPerDay) {
		return { run: false, because: `Skipped: routines already started ${check.runsPerDay} tasks today, the most nexusAi.tasks.routineRunsPerDay allows.` };
	}
	return { run: true };
}

/** A run written down, newest first, as many as are kept. */
export function withRun(routine: Routine, run: RoutineRun): Routine {
	const starts = run.taskId ? [...(routine.starts ?? []).filter(at => run.at - at < DAY), run.at] : routine.starts;
	return { ...routine, runs: [run, ...routine.runs].slice(0, MOST_RUNS_KEPT), ...(starts ? { starts } : {}) };
}

/** How many tasks routines started in the day before `now`. */
export function startedInLastDay(routines: readonly Routine[], now: number): number {
	return routines.reduce((sum, one) => sum + (one.starts ?? []).filter(at => now - at < DAY).length, 0);
}

/** Whether a file saved at `relative` is one a save routine watches. `*` stays in one folder, `**` crosses them. */
export function globMatches(glob: string, relative: string): boolean {
	const pattern = glob.trim().replace(/\\/g, '/').replace(/^\.\//, '');
	if (!pattern) {
		return false;
	}
	let source = '';
	for (let at = 0; at < pattern.length; at++) {
		const char = pattern[at];
		if (char === '*' && pattern[at + 1] === '*') {
			source += pattern[at + 2] === '/' ? '(?:.*/)?' : '.*';
			at += pattern[at + 2] === '/' ? 2 : 1;
		} else if (char === '*') {
			source += '[^/]*';
		} else if (char === '?') {
			source += '[^/]';
		} else {
			source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
		}
	}
	return new RegExp(`^${source}$`).test(relative.replace(/\\/g, '/').replace(/^\.\//, ''));
}

/**
 * Whether the last line of a reflog says a commit was made: `commit`, `commit (amend)`,
 * `commit (merge)`, `commit (initial)`. A checkout, a reset or a pull moves HEAD too, and none of
 * them is somebody committing.
 */
export function reflogSaysCommit(lastLine: string): boolean {
	const tab = lastLine.indexOf('\t');
	return tab >= 0 && /^commit(?: \([a-z]+\))?:/.test(lastLine.slice(tab + 1));
}

/** What the trigger is, as the routine's row says it. */
export function triggerSentence(trigger: RoutineTrigger): string {
	switch (trigger.kind) {
		case 'daily': return `${trigger.weekdays ? 'Every weekday' : 'Every day'} at ${trigger.at}`;
		case 'every': return trigger.hours === 1 ? 'Every hour' : `Every ${trigger.hours} hours`;
		case 'commit': return 'After every commit';
		case 'save': return `When a file matching ${trigger.glob} is saved`;
		case 'testsRed': return 'When the tests fail in a terminal';
	}
}

/** The codicon a trigger wears. */
export function triggerIcon(trigger: RoutineTrigger): string {
	switch (trigger.kind) {
		case 'daily': case 'every': return 'clock';
		case 'commit': return 'git-commit';
		case 'save': return 'save';
		case 'testsRed': return 'beaker';
	}
}

function timeOfDay(at: number): string {
	const date = new Date(at);
	return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/** When it runs next, or what it is waiting for. */
export function nextSentence(routine: Routine, now: number): string {
	if (!routine.enabled) {
		return 'Off';
	}
	if (routine.paused) {
		return routine.paused;
	}
	if (!timed(routine.trigger)) {
		return routine.trigger.kind === 'commit' ? 'Waiting for a commit' : routine.trigger.kind === 'save' ? 'Waiting for a save' : 'Waiting for a failing test run';
	}
	const next = nextDue(routine.trigger, Math.max(now, routine.lastDueAt ?? routine.createdAt), routine.createdAt);
	if (next === undefined) {
		return 'Never: the time is not one';
	}
	const today = new Date(now).toDateString() === new Date(next).toDateString();
	const tomorrow = new Date(now + DAY).toDateString() === new Date(next).toDateString();
	const day = today ? 'today' : tomorrow ? 'tomorrow' : new Date(next).toLocaleDateString(undefined, { weekday: 'long' });
	return `Next ${day} at ${timeOfDay(next)}`;
}

/** What its last run did, or that it has not run yet. */
export function lastSentence(routine: Routine): string {
	const last = routine.runs[0];
	if (!last) {
		return 'Has not run yet';
	}
	return last.skipped ?? `Last ran at ${timeOfDay(last.at)}`;
}

/** The choices the window's "When" offers, each a trigger, with "now" as none. */
export const WHEN_CHOICES: readonly { readonly id: string; readonly label: string; readonly trigger?: RoutineTrigger }[] = [
	{ id: 'now', label: 'Now, once' },
	{ id: 'weekdays-9', label: 'Every weekday at 09:00', trigger: { kind: 'daily', at: '09:00', weekdays: true } },
	{ id: 'daily-9', label: 'Every day at 09:00', trigger: { kind: 'daily', at: '09:00', weekdays: false } },
	{ id: 'nightly-2', label: 'Every night at 02:00', trigger: { kind: 'daily', at: '02:00', weekdays: false } },
	{ id: 'hourly', label: 'Every hour', trigger: { kind: 'every', hours: 1 } },
	{ id: 'commit', label: 'After every commit', trigger: { kind: 'commit' } },
	{ id: 'tests-red', label: 'When the tests fail in a terminal', trigger: { kind: 'testsRed' } },
	{ id: 'save', label: 'When a source file is saved', trigger: { kind: 'save', glob: 'src/**' } },
];
