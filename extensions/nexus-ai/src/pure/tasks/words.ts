/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { countLabel, filesLabel } from '../changes';
import { runsTaskItself, splitModel, taskRefused } from '../cloud';
import type { ModelFace } from '../models';
import type { TaskAgent } from '../agents';
import { titleOf } from '../history';
import { lastSentence, nextSentence, Routine, triggerIcon, triggerSentence, WHEN_CHOICES } from '../routines';
import { isLive, TASK_STATUSES, TaskCounts, TaskQuestion, TaskRecord, TaskStatus, TaskVerb, verbsFor } from './taskState';

// Every word a person reads or hears about a background task.
//
// A task is drawn in five places - the row in the tasks window, the strip above the panel's
// composer, the status bar, the badge on the panel's icon and a toast - and the rule from
// `pure/changes.ts` holds for all of them: the surface draws and nothing else. Whether a row says
// "1 file" or "1 files", whether Apply is offered, what a refusal says and whether it offers the
// panel instead, are decided here, once, where they can be read and tested without a browser. A
// surface that composed its own sentence would be a second place saying the same thing, and the
// two would drift the first time either changed.
//
// Two strings for anything a row shows, deliberately. What is on screen is short and laid out -
// `3 files`, `+42`, `-7`, a middle dot between clauses - because the window is a list and the
// panel can be 170px wide. What a screen reader is given is a sentence, because a reader reads
// `+42` as "plus forty two" and `·` as "middle dot", and a row that sounds like punctuation is a
// row nobody can use. Every spoken form is scanned by a test for those characters.
//
// The sentences read the record as it is, never a fact inferred from one. `Applied to the
// workspace at 14:12` is said only where the record carries the Apply; `Used all its steps` only
// where the loop said so; and a task that was applied and then continued says both, because the
// one sentence that reads as success - "applied" over a row holding work that was not - is the
// failure this product has paid for before. Where a fact is not on the record (how long a 503 has
// been retried, how many commits the branch moved) the sentence says less rather than guessing.

// --- what a state is called ------------------------------------------------------------------------

const WIRE: Record<TaskStatus, string> = {
	queued: 'queued',
	waiting: 'waiting',
	settingUp: 'setting-up',
	running: 'running',
	needsYou: 'needs-you',
	done: 'done',
	failed: 'failed',
	stopped: 'stopped',
	interrupted: 'interrupted',
	applied: 'applied',
	kept: 'kept',
	lost: 'lost',
};

/** The status as the wire and the stylesheet spell it: kebab-case, so `is-needs-you` is a class. */
export function stateOf(status: TaskStatus): string {
	return WIRE[status];
}

/** Every wire token in `TaskStatus` order, for a test that walks the stylesheet's rules over them. */
export const WIRE_STATES: readonly string[] = TASK_STATUSES.map(stateOf);

const WORDS: Record<TaskStatus, string> = {
	queued: 'Queued',
	waiting: 'Waiting',
	settingUp: 'Setting up',
	running: 'Running',
	needsYou: 'Needs you',
	done: 'Finished',
	failed: 'Failed',
	stopped: 'Stopped',
	interrupted: 'Interrupted',
	applied: 'Applied',
	kept: 'Kept',
	lost: 'Gone',
};

/** The one word on the row: `Running`, `Needs you`, `Finished`, `Gone`. */
export function wordFor(status: TaskStatus): string {
	return WORDS[status];
}

// --- time ----------------------------------------------------------------------------------------------

/** `14:02`, in the reader's own clock, as the session window writes a time. */
export function timeOfDay(ms: number): string {
	const when = new Date(ms);
	return `${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`;
}

function piecesOf(ms: number): { readonly hours: number; readonly minutes: number; readonly seconds: number } {
	const whole = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0;
	return { hours: Math.floor(whole / 3600), minutes: Math.floor((whole % 3600) / 60), seconds: whole % 60 };
}

/** `12 s` · `4 min` · `1 h` · `1 h 12 min`: the elapsed column, and the same format the window's own ticker writes. */
export function elapsedLabel(ms: number): string {
	const { hours, minutes, seconds } = piecesOf(ms);
	if (hours > 0) {
		return minutes > 0 ? `${hours} h ${minutes} min` : `${hours} h`;
	}
	return minutes > 0 ? `${minutes} min` : `${seconds} s`;
}

/** `1 file`, `3 files`: a count with its noun agreeing. */
function plural(count: number, one: string, many = `${one}s`): string {
	return `${count} ${count === 1 ? one : many}`;
}

/** `12 seconds` · `3 minutes` · `1 hour 12 minutes`: no abbreviation, because this is read aloud. */
function durationWords(ms: number): string {
	const { hours, minutes, seconds } = piecesOf(ms);
	if (hours > 0) {
		return minutes > 0 ? `${plural(hours, 'hour')} ${plural(minutes, 'minute')}` : plural(hours, 'hour');
	}
	return minutes > 0 ? plural(minutes, 'minute') : plural(seconds, 'second');
}

/** `running for 3 minutes` while it goes, `took 12 seconds` once it has stopped. */
export function spokenElapsed(ms: number, live: boolean): string {
	return `${live ? 'running for' : 'took'} ${durationWords(ms)}`;
}

// --- counts --------------------------------------------------------------------------------------------

/** `+42 -7 in 3 files`, or nothing at all where no file changed. Zeros are written: `+1 -0` says a line was added and none taken. */
export function countsLabel(counts: TaskCounts): string {
	return counts.files > 0 ? `+${counts.added} -${counts.removed} in ${filesLabel(counts.files)}` : '';
}

/** `3 files changed, 42 lines added, 7 lines removed`, a zero left out rather than read as "zero lines", `nothing changed` where no file did. */
export function spokenCounts(counts: TaskCounts): string {
	if (counts.files === 0) {
		return 'nothing changed';
	}
	const said = [`${filesLabel(counts.files)} changed`];
	if (counts.added > 0) {
		said.push(`${plural(counts.added, 'line')} added`);
	}
	if (counts.removed > 0) {
		said.push(`${plural(counts.removed, 'line')} removed`);
	}
	return said.join(', ');
}

/** `a` · `a and b` · `a, b and c`: every item named, because a list a reader must act on is not one to count. */
function listOf(items: readonly string[]): string {
	if (items.length <= 1) {
		return items[0] ?? '';
	}
	return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** The first letter up, so a clause can start a sentence. */
function capital(text: string): string {
	return text.length === 0 ? text : `${text[0].toUpperCase()}${text.slice(1)}`;
}

/** `because` as the foreground's modal writes its detail: a capital and a full stop. */
function sentenceOf(text: string): string {
	const trimmed = text.trim();
	if (trimmed.length === 0) {
		return '';
	}
	return /[.!?]$/.test(trimmed) ? capital(trimmed) : `${capital(trimmed)}.`;
}

// --- what it is asking ---------------------------------------------------------------------------------
//
// The foreground's modal says "Nexus Agent wants to run: npm test", and what the executor hands it
// is the thing itself for a command and the verb with the path for a write - `change src/a.ts`,
// `create src/b.ts`. Both shapes are read here, and a verb already on the front is not doubled, so
// the engine may store the bare path or the modal's own words and the row reads the same.

/** The thing itself, after "allow: " - `npm test`, `change src/a.ts`, `call files__read_text_file`. */
function questionSubject(question: TaskQuestion): string {
	const what = question.what.trim();
	switch (question.kind) {
		case 'command':
		case 'browserless':
			// A browser question already completes "wants to …" in the browser's own words.
			return what;
		case 'mcp':
			return what.startsWith('call ') ? what : `call ${what}`;
		default:
			return what.startsWith(`${question.kind} `) ? what : `${question.kind} ${what}`;
	}
}

/** What it wants to do, completing "wants to …": `run npm test`, `change src/a.ts`, `call files__read_text_file`. */
export function questionWords(question: TaskQuestion): string {
	return question.kind === 'command' ? `run ${questionSubject(question)}` : questionSubject(question);
}

// --- the row ------------------------------------------------------------------------------------------

/** When it ended, or 0 while it is still going. A finished record with no end time - `reconcile` stamps none - ended at its last update rather than never. */
function endOf(record: TaskRecord): number {
	return record.endedAt ?? (isLive(record.status) ? 0 : record.updatedAt);
}

function startOf(record: TaskRecord): number {
	return record.startedAt ?? record.createdAt;
}

/** Whether the reader has looked at this task since it ended. */
function unseen(record: TaskRecord): boolean {
	return endOf(record) > (record.seenAt ?? 0);
}

function doneLabel(record: TaskRecord): string {
	if (record.outOfSteps) {
		return 'Used all the steps it had; it may not be finished';
	}
	const changed = record.counts.files > 0 ? `${filesLabel(record.counts.files)} changed` : 'Nothing changed';
	// A done record carrying an Apply was applied and then continued: the Apply is a fact worth
	// keeping on the row, and so is that it came before the work the row now counts.
	return record.applied
		? `${changed}; applied to the workspace at ${timeOfDay(record.applied.at)}, before it continued`
		: changed;
}

function labelOf(record: TaskRecord): string {
	switch (record.status) {
		case 'queued':
			// The manager writes a richer sentence once it knows the slot counts.
			return record.lastLabel || 'Waiting for a slot';
		case 'waiting':
			return record.waitingOn ? waitingLabel(record.waitingOn.model, record.waitingOn.heldBy) : 'Waiting for the model';
		case 'settingUp':
			return record.lastLabel || setupLabel('worktree');
		case 'running':
			if (record.busy) {
				return busyLabel(record.busy.attempt, record.busy.nextInMs);
			}
			return record.lastLabel || 'Working';
		case 'needsYou':
			return record.question ? `Wants to ${questionWords(record.question)}` : 'Waiting for you';
		case 'done':
			return doneLabel(record);
		case 'failed':
			return record.error || 'Failed';
		case 'stopped':
			return record.stoppedBy === 'steps' ? 'Used all its steps' : 'Stopped by you';
		case 'interrupted':
			return 'The editor was closed while it ran';
		case 'applied':
			return record.applied ? `Applied to the workspace at ${timeOfDay(record.applied.at)}` : 'Applied to the workspace';
		case 'kept':
			return `Kept as ${record.branch}`;
		case 'lost':
			return 'Its worktree is no longer on disk';
	}
}

/**
 * The row's second line: the first sentence that applies to where the task is.
 *
 * `now` is in the signature because the row is built with one and a label that comes to need it
 * must not change every caller; nothing here reads it yet - the elapsed time is a column of its
 * own, and a 503 retry is written with the delay the manager chose rather than counted down.
 */
export function labelFor(record: TaskRecord, _now: number): string {
	return labelOf(record);
}

function spokenTime(record: TaskRecord, now: number): string {
	const ended = endOf(record);
	if (ended > 0) {
		return spokenElapsed(ended - startOf(record), false);
	}
	if (record.status === 'queued' || record.status === 'waiting') {
		// Not "running for": nothing has run yet, and a reader told a queued task is running would
		// go looking for what it is doing.
		return `in the queue for ${durationWords(now - startOf(record))}`;
	}
	return spokenElapsed(now - startOf(record), true);
}

/**
 * `Running, Editing src/net.ts. 1 file changed, 12 lines added.` - the state, the label and the
 * counts as sentences. A label that says only what the counts say (`2 files changed`, `Nothing
 * changed`) is left out, or a finished task is read as "Finished, 2 files changed. 2 files changed".
 */
function spokenHeart(record: TaskRecord): string {
	const label = labelOf(record);
	const plain = label === `${filesLabel(record.counts.files)} changed` || label === 'Nothing changed';
	return `${wordFor(record.status)}${plain ? '' : `, ${label}`}. ${capital(spokenCounts(record.counts))}.`;
}

/** The whole row as one sentence, for anyone listening rather than looking. */
export function spokenOf(record: TaskRecord, now: number): string {
	return `${record.title}. ${spokenHeart(record)} ${capital(spokenTime(record, now))}.`;
}

/**
 * One row of the tasks window, as it crosses to core. Flat on purpose: a drift test reads the
 * interface body a field per line and holds it against the core's copy.
 */
export interface TaskRow {
	readonly id: string;
	readonly title: string;
	readonly model: string;
	/** `stateOf(status)`: kebab-case, the row's class. */
	readonly state: string;
	readonly word: string;
	readonly label: string;
	/** Why it is asking, as a sentence, while it asks; empty otherwise. */
	readonly because: string;
	/** `3 files`, `+42`, `-7`; empty where there is nothing to draw. */
	readonly files: string;
	readonly added: string;
	readonly removed: string;
	readonly branch: string;
	readonly startedAt: number;
	/** 0 while it is still going; the window's ticker branches on it. */
	readonly endedAt: number;
	readonly spoken: string;
	/** Its conversation is the one in the panel. */
	readonly current: boolean;
	readonly canStop: boolean;
	readonly canAnswer: boolean;
	readonly canReview: boolean;
	readonly canApply: boolean;
	readonly canKeep: boolean;
	readonly canDiscard: boolean;
	readonly canOpenWindow: boolean;
	readonly canContinue: boolean;
	readonly canForget: boolean;
	readonly canOpen: boolean;
	/** Whether "Always" is an answer the question it is asking takes. */
	readonly canAllowAlways: boolean;
	/** How far into its step budget the turn is, 0 to 1; -1 where there is no bar to draw. */
	readonly progress: number;
	/** `Step 7 of 25`, beside the bar; empty with it. */
	readonly step: string;
	/** The named agent it runs as, and the codicon it wears; both empty where it runs as none. */
	readonly agent: string;
	readonly agentIcon: string;
	/** The routine that started it, by name; empty where it was started by hand. */
	readonly routine: string;
}

/** The whole window as it crosses to core: the rows, and the sentences around them. */
export interface TasksState {
	/** The task read in full beside the list, by id; empty with none. */
	readonly selected: string;
	readonly tasks: readonly TaskRow[];
	readonly summary: string;
	readonly footer: string;
	readonly empty: string;
	/** The model the next task starts with. */
	readonly model: string;
	/** What the picker offers instead. */
	readonly models: readonly TaskChoice[];
	/** The agent the next task runs as, by id; empty for none. */
	readonly agent: string;
	/** The agents it may run as, which the welcome draws as cards too. */
	readonly agents: readonly TaskAgentCard[];
	/** Why the project's own agents are missing, where they are; empty otherwise. */
	readonly agentsNote: string;
	/** When the next task runs: `now`, or a routine's trigger. */
	readonly when: string;
	readonly whens: readonly TaskChoice[];
	/** This repository's routines. */
	readonly routines: readonly RoutineRow[];
	readonly newTaskNote: string;
}

/** One routine, as the window lists it above the tasks. */
export interface RoutineRow {
	readonly id: string;
	readonly title: string;
	/** `Every weekday at 09:00`. */
	readonly trigger: string;
	readonly icon: string;
	/** When it runs next, or what it waits for, or why it is paused. */
	readonly next: string;
	readonly last: string;
	readonly enabled: boolean;
	readonly paused: boolean;
	readonly agent: string;
	readonly agentIcon: string;
	readonly model: string;
}

/** The routines, as the window lists them. */
export function routineRowsOf(routines: readonly Routine[], agents: readonly TaskAgent[], now: number): RoutineRow[] {
	return routines.map(one => {
		const agent = agents.find(candidate => candidate.id === one.agent);
		return {
			id: one.id,
			title: titleOf(one.prompt),
			trigger: triggerSentence(one.trigger),
			icon: triggerIcon(one.trigger),
			next: nextSentence(one, now),
			last: lastSentence(one),
			enabled: one.enabled && !one.paused,
			paused: !!one.paused,
			agent: one.agentName,
			agentIcon: agent?.icon ?? (one.agent ? 'hubot' : ''),
			model: one.model,
		};
	});
}

/** The "When" picker's choices. */
export function whenChoicesOf(): TaskChoice[] {
	return WHEN_CHOICES.map(one => ({ id: one.id, label: one.label, detail: one.trigger ? 'routine' : '', disabled: false, because: '' }));
}

/** The note under the field while the next start saves a routine rather than starting a task. */
export function routineNote(trigger: string, model: string, agent?: string): string {
	return `Saves a routine: ${trigger.charAt(0).toLowerCase()}${trigger.slice(1)}, a fresh worktree each time${agent ? `, as ${agent}` : ''}, with ${model}. It runs while the editor is open.${codexFence(model)}`;
}

/**
 * Codex cannot ask, so it is fenced in instead, and the reader is told before it starts - including
 * the one thing the fence does not cover: measured, its sandbox lets it read outside the copy.
 */
function codexFence(model: string): string {
	return splitModel(model)?.service === 'codex-cli' ? ' Codex works in a sandbox: it writes only to this copy, has no network and asks nothing. It can still read files outside the copy.' : '';
}

/** One agent as the window draws it: in the picker, and as a card on the welcome. */
export interface TaskAgentCard {
	readonly id: string;
	readonly name: string;
	readonly description: string;
	readonly icon: string;
	/** The sentence its card fills the field with. */
	readonly starter: string;
	readonly readOnly: boolean;
	/** `project`, `Claude`, `personal` or `built-in`. */
	readonly source: string;
}

/** The agents, as the window draws them. */
export function agentCardsOf(agents: readonly TaskAgent[]): TaskAgentCard[] {
	const sources: Record<TaskAgent['source'], string> = { nexus: 'project', claude: 'Claude', personal: 'personal', builtIn: 'built-in' };
	return agents.map(one => ({
		id: one.id,
		name: one.name,
		description: one.description,
		icon: one.icon,
		starter: one.starter,
		readOnly: one.readOnly,
		source: sources[one.source],
	}));
}

/** Said under the agents where the project keeps some and they were not read. */
export function agentsBlockedSentence(): string {
	return 'This project has agents of its own, which are not read until you trust the workspace.';
}

/**
 * The row for a record. Which buttons it carries comes from `verbsFor`, with two of them also
 * asking whether there is anything to look at: Review and Apply on a task that changed no file
 * would open an empty diff and write nothing. Apply is offered whenever there are changes; the
 * engine masks it where nothing is new since the last Apply, because only it knows that.
 */
export function rowOf(record: TaskRecord, now: number, current: boolean, maxSteps = 0): TaskRow {
	const verbs = new Set(verbsFor(record.status));
	const changed = record.counts.files > 0;
	const progress = progressOf(record, maxSteps);
	return {
		id: record.id,
		title: record.title,
		model: record.model,
		state: stateOf(record.status),
		word: wordFor(record.status),
		label: labelOf(record),
		because: record.question ? sentenceOf(record.question.because) : '',
		files: changed ? filesLabel(record.counts.files) : '',
		added: countLabel(record.counts.added, '+'),
		removed: countLabel(record.counts.removed, '-'),
		branch: record.branch,
		startedAt: startOf(record),
		endedAt: endOf(record),
		spoken: spokenOf(record, now),
		current,
		canStop: verbs.has('stop'),
		canAnswer: verbs.has('allow'),
		canReview: verbs.has('review') && changed,
		canApply: verbs.has('apply') && changed,
		canKeep: verbs.has('keep'),
		canDiscard: verbs.has('discard'),
		canOpenWindow: verbs.has('openWindow'),
		canContinue: verbs.has('continue'),
		canForget: verbs.has('forget'),
		canOpen: verbs.has('open'),
		canAllowAlways: verbs.has('allow') && record.question?.offerAlways === true,
		progress: progress?.value ?? -1,
		step: progress?.label ?? '',
		agent: record.agent ? `${record.agent.name}${record.agent.readOnly ? ' (read-only)' : ''}` : '',
		agentIcon: record.agent?.icon ?? '',
		routine: record.routine?.name ?? '',
	};
}

/**
 * How far into its step budget the current turn is, for the bar on the card. Undefined where there
 * is no budget to be part of: before the first step, once it is not running, and on Claude Code or
 * Codex, which take as many steps as they take - `maxSteps` is the panel's own loop's, and a bar
 * saying "Step 14 of 25" over Codex was a limit nothing enforced.
 */
export function progressOf(record: TaskRecord, maxSteps: number): { readonly value: number; readonly label: string } | undefined {
	const taken = record.stepsTaken ?? 0;
	if (record.status !== 'running' || taken <= 0 || maxSteps <= 0 || runsTaskItself(record.model)) {
		return undefined;
	}
	const step = Math.min(taken, maxSteps);
	return { value: step / maxSteps, label: `Step ${step} of ${maxSteps}` };
}

// --- the window's head and foot ----------------------------------------------------------------------

interface Tally {
	running: number;
	needsYou: number;
	queued: number;
	waiting: number;
	finished: number;
	failed: number;
	stopped: number;
	interrupted: number;
	kept: number;
	gone: number;
}

function tallyOf(records: readonly TaskRecord[]): Tally {
	const tally: Tally = { running: 0, needsYou: 0, queued: 0, waiting: 0, finished: 0, failed: 0, stopped: 0, interrupted: 0, kept: 0, gone: 0 };
	for (const record of records) {
		switch (record.status) {
			case 'running':
			case 'settingUp':
				tally.running++;
				break;
			case 'needsYou':
				tally.needsYou++;
				break;
			case 'queued':
				tally.queued++;
				break;
			case 'waiting':
				tally.waiting++;
				break;
			case 'done':
			case 'applied':
				tally.finished++;
				break;
			case 'failed':
				tally.failed++;
				break;
			case 'stopped':
				tally.stopped++;
				break;
			case 'interrupted':
				tally.interrupted++;
				break;
			case 'kept':
				tally.kept++;
				break;
			case 'lost':
				tally.gone++;
				break;
		}
	}
	return tally;
}

/** `1 needs you` · `2 need you`. */
function needYou(count: number): string {
	return `${count} ${count === 1 ? 'needs' : 'need'} you`;
}

/** The window's head: `2 running · 1 needs you · 3 finished`, zero counts left out, nothing at all with no tasks. */
export function summaryOf(records: readonly TaskRecord[]): string {
	const tally = tallyOf(records);
	const said: string[] = [];
	const say = (count: number, word: string) => {
		if (count > 0) {
			said.push(`${count} ${word}`);
		}
	};
	say(tally.running, 'running');
	if (tally.needsYou > 0) {
		said.push(needYou(tally.needsYou));
	}
	say(tally.queued + tally.waiting, 'queued');
	say(tally.finished, 'finished');
	say(tally.failed, 'failed');
	say(tally.stopped, 'stopped');
	say(tally.interrupted, 'interrupted');
	say(tally.kept, 'kept');
	say(tally.gone, 'gone');
	return said.join(' · ');
}

/** What the footer's sentence is made from: the slot counts and who is sharing which model. */
export interface ParallelismInput {
	readonly maxParallel: number;
	/** Tasks running or setting up. */
	readonly running: number;
	readonly queued: number;
	/** Per model anybody is on: its holder first, then the queue behind it. */
	readonly sharing: readonly { readonly model: string; readonly holders: readonly string[]; readonly local: boolean }[];
}

/**
 * The honest footer. Measured, one local model answers one request at a time, so a second task on
 * the same model waits rather than runs; the sentence says so and names the model, and says it
 * only for a local model, since a service on the other end runs requests side by side.
 */
export function parallelismSentence(input: ParallelismInput): string {
	const waiting = input.sharing
		.filter(line => line.local && line.holders.length > 1)
		.map(line => `${line.holders.length - 1} waiting for ${line.model}`);
	if (input.running === 0 && input.queued === 0 && waiting.length === 0) {
		return 'Nothing is running.';
	}
	const said = [`${input.running} of ${input.maxParallel} running`];
	if (input.queued > 0) {
		said.push(`${input.queued} queued`);
	}
	if (waiting.length === 1) {
		said.push(`${waiting[0]}, which answers one request at a time`);
	} else if (waiting.length > 1) {
		said.push(`${listOf(waiting)}, each of which answers one request at a time`);
	}
	return `${said.join(' · ')}.`;
}

/** The chord that starts a task from the composer, as the platform writes it. */
export function keyName(isMac: boolean): string {
	return isMac ? '⌘⇧Enter' : 'Ctrl+Shift+Enter';
}

/** The window with nothing in it. */
export function emptySentence(isMac: boolean): string {
	return `No background task yet. Write one below, or press ${keyName(isMac)} in the panel's composer in Agent mode to run what is written there in a worktree of its own.`;
}

/** Under the window's input: which model a new task would run with, or that none is chosen. */
export function newTaskNote(model: string, fromPanel = true, agent?: { readonly name: string; readonly because?: string }): string {
	if (!model) {
		return 'Choose a model in the panel first.';
	}
	if (taskRefused(model)) {
		return `${model} cannot run a background task: it does not report its steps. Pick another model.`;
	}
	const fenced = codexFence(model);
	if (agent) {
		const runs = `Runs as ${agent.name} with ${model} in a fresh worktree of this repository.${fenced}`;
		return agent.because ? `${runs} ${agent.name} asks for another model, but ${agent.because}.` : runs;
	}
	return fromPanel
		? `Runs with ${model}, the model chosen in the panel, in a fresh worktree of this repository.${fenced}`
		: `Runs with ${model} in a fresh worktree of this repository.${fenced}`;
}

/** One model the window's picker offers for the next task. */
export interface TaskChoice {
	readonly id: string;
	readonly label: string;
	/** `7B · 4.7 GB`, or the service it is answered by. */
	readonly detail: string;
	readonly disabled: boolean;
	/** Why it cannot run a task, where it cannot; empty otherwise. */
	readonly because: string;
}

/**
 * The models a task can be started with: every one that chats, in the panel's own order, with the
 * ones that cannot drive a task left in and switched off, so the reader sees why rather than
 * wondering where their model went.
 */
export function modelChoicesOf(faces: readonly ModelFace[]): TaskChoice[] {
	return faces.filter(one => one.chats).map(one => {
		const split = splitModel(one.name);
		const refused = taskRefused(one.name);
		return {
			id: one.name,
			label: one.name,
			detail: split ? split.service : [one.parameters, one.size].filter(Boolean).join(' · '),
			disabled: refused,
			because: refused ? `${one.name} does not report its steps, so it cannot run a background task.` : '',
		};
	});
}

// --- status bar, badge, toasts, announcements --------------------------------------------------------

export interface StatusItem {
	/** With its codicon: `$(bell-dot) 1 needs you`. */
	readonly text: string;
	readonly tooltip: string;
	/** Drawn on the warning background: something is waiting for a person. */
	readonly warning: boolean;
}

/** Up to this many tasks are named in the status bar's tooltip; the rest are counted. */
const MOST_TOOLTIP_LINES = 6;

/**
 * The status bar item, or nothing where there are no tasks and the item should be hidden. The
 * text is the most pressing thing first: a question waiting for a person outranks anything
 * running, and something running outranks anything finished.
 */
export function statusItemOf(records: readonly TaskRecord[]): StatusItem | undefined {
	if (records.length === 0) {
		return undefined;
	}
	const tally = tallyOf(records);
	const toReview = records.filter(record => record.status === 'done' && unseen(record)).length;
	let text: string;
	let warning = false;
	if (tally.needsYou > 0) {
		text = `$(bell-dot) ${needYou(tally.needsYou)}`;
		warning = true;
	} else if (tally.running > 0) {
		text = `$(tasklist) ${tally.running} running`;
	} else if (tally.waiting > 0) {
		text = `$(tasklist) ${tally.waiting} waiting`;
	} else if (tally.queued > 0) {
		text = `$(tasklist) ${tally.queued} queued`;
	} else if (toReview > 0) {
		text = `$(tasklist) ${toReview} to review`;
	} else if (tally.failed > 0) {
		text = `$(tasklist) ${tally.failed} failed`;
	} else if (tally.stopped > 0) {
		text = `$(tasklist) ${tally.stopped} stopped`;
	} else if (tally.interrupted > 0) {
		text = `$(tasklist) ${tally.interrupted} interrupted`;
	} else {
		text = `$(tasklist) ${plural(records.length, 'task')}`;
	}
	const newestFirst = records
		.map((record, index) => ({ record, index }))
		.sort((a, b) => b.record.createdAt - a.record.createdAt || a.index - b.index)
		.map(one => one.record);
	const lines = newestFirst
		.slice(0, MOST_TOOLTIP_LINES)
		.map(record => `${wordFor(record.status)} · ${record.title} · ${labelOf(record)}`);
	if (newestFirst.length > MOST_TOOLTIP_LINES) {
		lines.push(`and ${newestFirst.length - MOST_TOOLTIP_LINES} more.`);
	}
	return { text, tooltip: lines.join('\n'), warning };
}

export interface Badge {
	readonly value: number;
	readonly tooltip: string;
}

/**
 * The number on the panel's icon: questions waiting, plus tasks that ended since the reader last
 * looked. Nothing at all where that is zero, which is what clears the badge.
 */
export function badgeOf(records: readonly TaskRecord[], _now: number): Badge | undefined {
	const needs = records.filter(record => record.status === 'needsYou').length;
	const finished = records.filter(record =>
		(record.status === 'done' || record.status === 'failed' || record.status === 'stopped') && unseen(record)).length;
	if (needs + finished === 0) {
		return undefined;
	}
	const said: string[] = [];
	if (needs > 0) {
		said.push(`${plural(needs, 'task')} ${needs === 1 ? 'needs' : 'need'} you`);
	}
	if (finished > 0) {
		said.push(`${plural(finished, 'task')} finished since you looked`);
	}
	return { value: needs + finished, tooltip: said.join(' · ') };
}

/** What a toast is about. A Stop the reader pressed is not news and gets none. */
/**
 * The buttons a toast can carry, named once.
 *
 * A notification's button is matched by the string that came back, so the name is a wire between
 * this file and whoever acts on the answer: written out at both ends they agree until somebody
 * improves one of them, and then a press quietly does nothing.
 */
export const TASK_BUTTONS = {
	review: 'Review',
	apply: 'Apply to Workspace',
	openInPanel: 'Open in Panel',
	showTasks: 'Show Tasks',
	allow: 'Allow',
	always: 'Always Allow',
	deny: 'Deny',
} as const;

export type TaskToastEvent = 'finished' | 'failed' | 'stoppedBySteps' | 'needsYou';

export interface TaskToast {
	readonly message: string;
	/** Exactly the row's own buttons, Title Case as the workbench has it. */
	readonly buttons: readonly string[];
	/** Shown as a warning: something went wrong, or somebody is being asked. */
	readonly warning: boolean;
}

/**
 * The toast, which is a pointer and not a surface: it purges itself in seconds, so its buttons
 * are the row's and everything it says is on the row too. `detail` is the stopped toast's own
 * clause - `used all 25 steps` - because the step budget is not on the record.
 */
export function toastFor(event: TaskToastEvent, record: TaskRecord, detail?: string): TaskToast {
	const title = `"${record.title}"`;
	switch (event) {
		case 'finished':
			return record.counts.files > 0
				? { message: `Background task finished: ${title} · ${countsLabel(record.counts)}`, buttons: [TASK_BUTTONS.review, TASK_BUTTONS.apply, TASK_BUTTONS.openInPanel], warning: false }
				: { message: `Background task finished: ${title} · nothing changed`, buttons: [TASK_BUTTONS.openInPanel, TASK_BUTTONS.showTasks], warning: false };
		case 'failed':
			return { message: `Background task failed: ${title} · ${record.error || 'it did not say why'}`, buttons: [TASK_BUTTONS.openInPanel, TASK_BUTTONS.showTasks], warning: true };
		case 'stoppedBySteps':
			return { message: `Background task stopped: ${title} · ${detail ?? 'used all its steps'}`, buttons: [TASK_BUTTONS.openInPanel, TASK_BUTTONS.showTasks], warning: false };
		case 'needsYou': {
			const question = record.question;
			if (!question) {
				return { message: `Background task ${title} needs you`, buttons: [TASK_BUTTONS.openInPanel, TASK_BUTTONS.showTasks], warning: true };
			}
			return {
				message: `Background task ${title} wants to ${questionWords(question)}`,
				buttons: question.offerAlways ? [TASK_BUTTONS.allow, TASK_BUTTONS.always, TASK_BUTTONS.deny] : [TASK_BUTTONS.allow, TASK_BUTTONS.deny],
				warning: true,
			};
		}
	}
}

/** Once, after the editor comes back, for the tasks it cut off. */
export function interruptedToast(count: number): { readonly message: string; readonly buttons: readonly string[] } {
	return {
		message: count === 1
			? '1 background task was running when the editor closed. It is kept as it was.'
			: `${count} background tasks were running when the editor closed. They are kept as they were.`,
		buttons: [TASK_BUTTONS.showTasks],
	};
}

/**
 * What the window's live region says on a change of state, or nothing for a change not worth
 * interrupting a reader for. `started` is said on the way into running from the queue or from
 * setup, and from nowhere at all (a row that arrived already running); not from `waiting`, since
 * a task waits for its model between steps and would otherwise be announced as starting every
 * time it got the model back.
 */
export function announcementFor(from: TaskStatus | undefined, to: TaskStatus, title: string): string | undefined {
	if (from === to) {
		return undefined;
	}
	switch (to) {
		case 'running':
			return from === undefined || from === 'queued' || from === 'settingUp' ? `${title} started` : undefined;
		case 'needsYou':
			return `${title} needs you`;
		case 'done':
			return `${title} finished`;
		case 'failed':
			return `${title} failed`;
		case 'stopped':
			return `${title} stopped`;
		default:
			return undefined;
	}
}

// --- the strip above the composer ----------------------------------------------------------------------

/** The panel's strip for a task conversation. Button fields hold a label, or nothing where the button is not offered. */
export interface TaskStrip {
	readonly state: string;
	readonly said: string;
	readonly spoken: string;
	/** The composer's placeholder while this conversation is the task's. */
	readonly placeholder: string;
	/** On the dimmed model chooser. */
	readonly modelTitle: string;
	readonly allow: string;
	readonly always: string;
	readonly deny: string;
	readonly review: string;
	readonly apply: string;
}

function stripSaid(record: TaskRecord): string {
	const counts = countsLabel(record.counts) || 'nothing changed';
	switch (record.status) {
		case 'queued':
			return 'Queued · waiting for a slot';
		case 'waiting':
			return labelOf(record);
		case 'settingUp':
			return `Setting up a worktree · ${record.branch}`;
		case 'running':
			return `Running in a worktree · ${record.branch}`;
		case 'needsYou':
			return record.question ? `Waiting for you to allow: ${questionSubject(record.question)}` : 'Waiting for you';
		case 'done':
			return record.outOfSteps ? `Finished after using all its steps · ${counts}` : `Finished · ${counts}`;
		case 'failed':
			return record.error ? `Failed · ${record.error}` : 'Failed';
		case 'stopped':
			return record.stoppedBy === 'steps' ? `Stopped after using all its steps · ${counts}` : `Stopped · ${counts}`;
		case 'interrupted':
			return 'Interrupted when the editor closed';
		case 'applied':
			return labelOf(record);
		case 'kept':
			return `Kept as ${record.branch} · the worktree is gone`;
		case 'lost':
			return 'Its worktree is gone';
	}
}

function placeholderFor(status: TaskStatus): string {
	if (status === 'kept' || status === 'lost') {
		return 'This task cannot continue; start a new one';
	}
	// Typing into a running task is not queued for it: there is no queue, and a placeholder that
	// promised one would be a promise the next step does not keep.
	return isLive(status) ? 'Stop the task to say something else' : 'Say what to do next; the task continues in its worktree';
}

/** The strip for the conversation on screen, or nothing where that conversation is not a task's. */
export function stripOf(record: TaskRecord | undefined): TaskStrip | undefined {
	if (!record) {
		return undefined;
	}
	const verbs = new Set(verbsFor(record.status));
	const changed = record.counts.files > 0;
	const asking = record.status === 'needsYou';
	return {
		state: stateOf(record.status),
		said: stripSaid(record),
		spoken: `This conversation is a background task. ${record.title}. ${spokenHeart(record)}`,
		placeholder: placeholderFor(record.status),
		modelTitle: `This task runs with ${record.model}`,
		allow: asking ? TASK_BUTTONS.allow : '',
		always: asking && record.question?.offerAlways ? 'Always allow' : '',
		deny: asking ? TASK_BUTTONS.deny : '',
		review: verbs.has('review') && changed ? TASK_BUTTONS.review : '',
		apply: verbs.has('apply') && changed ? 'Apply to workspace' : '',
	};
}

// --- refusals, and questions asked of the reader ----------------------------------------------------

/** What is known before a task may start, in the order it is checked. */
export interface BackgroundCheck {
	readonly text: string;
	readonly folderOpen: boolean;
	readonly gitFound: boolean;
	readonly isRepo: boolean;
	readonly hasCommit: boolean;
	readonly submodules: boolean;
	readonly trusted: boolean;
	readonly model: string;
	/** Whether the model's server answered; only read for a local model. */
	readonly modelAnswers: boolean;
	readonly ollamaAddress: string;
	/** Task worktrees on disk, and the most `nexusAi.tasks.maxWorktrees` allows. */
	readonly worktrees: number;
	readonly most: number;
}

export interface Refusal {
	readonly because: string;
	/** Whether the same question can be asked in the panel instead, which is most refusals. */
	readonly offerPanel: boolean;
}

/** The button beside a refusal that offers the panel. */
export const RUN_IN_PANEL = 'Run in the panel instead';

/**
 * Why a task cannot start, or nothing where it can. Checked in the order a reader can act on:
 * the words first, then the place, then the model, then the room. Every refusal but the empty
 * text and the CLI model offers the panel, because in the panel none of the rest applies.
 */
export function whyNotBackground(check: BackgroundCheck): Refusal | undefined {
	if (check.text.trim().length === 0) {
		return { because: 'Say what the task is.', offerPanel: false };
	}
	if (!check.folderOpen) {
		return { because: 'There is no folder open, so there is nowhere to make a worktree.', offerPanel: true };
	}
	if (!check.gitFound) {
		return { because: 'Git is not installed, or the editor cannot find it, so a worktree cannot be made.', offerPanel: true };
	}
	if (!check.isRepo) {
		return { because: 'This folder is not a git repository, so a background task has nowhere to work. Initialise one, or run it in the panel instead.', offerPanel: true };
	}
	if (!check.hasCommit) {
		return { because: 'This repository has no commits yet, so there is nothing to make a worktree from. Make a first commit, or run it in the panel instead.', offerPanel: true };
	}
	if (check.submodules) {
		return { because: 'This repository has submodules, and git calls a second checkout of such a repository experimental. Run this task in the panel instead.', offerPanel: true };
	}
	if (!check.trusted) {
		return { because: 'This workspace is not trusted, and a background task would run its setup and commands unattended. Trust the workspace, or run it in the panel instead.', offerPanel: true };
	}
	if (check.model.trim().length === 0) {
		// The panel needs one too, so it is not offered.
		return { because: 'Choose a model in the panel first.', offerPanel: false };
	}
	if (taskRefused(check.model)) {
		return { because: `${check.model} cannot run a background task: it does not report its steps. Pick Claude Code, Codex, a local model or a service connected with an API key.`, offerPanel: false };
	}
	if (!check.modelAnswers && splitModel(check.model) === undefined) {
		return { because: `Ollama is not answering at ${check.ollamaAddress}, so the task cannot start. Start Ollama and try again.`, offerPanel: true };
	}
	if (check.worktrees >= check.most) {
		const room = check.worktrees === check.most
			? `There are already ${check.most} task worktrees, which is the most nexusAi.tasks.maxWorktrees allows.`
			: `There are already ${check.worktrees} task worktrees, more than the ${check.most} nexusAi.tasks.maxWorktrees allows.`;
		return { because: `${room} Keep or discard a finished task first.`, offerPanel: true };
	}
	return undefined;
}

export interface DiscardQuestion {
	/** Empty where no question is asked, which is a lost task: there is nothing left to lose. */
	readonly message: string;
	readonly detail?: string;
	readonly button: string;
}

/**
 * What a Discard asks first. Named rather than counted where it can be: the branch that goes, and
 * whether work on it was ever applied, because "discard" is a word people agree to without
 * knowing what they agreed to.
 */
export function discardQuestion(record: TaskRecord): DiscardQuestion {
	if (record.status === 'lost') {
		return { message: '', button: 'Forget' };
	}
	if (record.status === 'kept') {
		return { message: `Delete the branch ${record.branch}?`, detail: 'Its work goes with it.', button: 'Delete Branch' };
	}
	let detail = `Its worktree and the branch ${record.branch} will be deleted.`;
	if (record.applied) {
		detail += ' The changes you applied to the workspace stay where they are.';
	} else if (record.counts.files > 0) {
		const { files, added, removed } = record.counts;
		detail += ` ${filesLabel(files)} changed (+${added} -${removed}) ${files === 1 ? 'was' : 'were'} never applied.`;
	}
	return { message: `Discard "${record.title}"?`, detail, button: 'Discard' };
}

/** Why a follow-up cannot be sent to this task now, or nothing where it can. */
export function continueRefusal(status: TaskStatus): string | undefined {
	switch (status) {
		case 'kept':
			return 'The worktree was removed when the branch was kept. Check the branch out or start a new task.';
		case 'lost':
			return 'The worktree for this task is gone from disk, so it cannot continue. Start a new task.';
		default:
			return isLive(status) ? 'Stop the task to say something else.' : undefined;
	}
}

// --- reports and labels for the trail ---------------------------------------------------------------

export interface ApplyReportInput {
	readonly title: string;
	/** Files written into the workspace, the ones with conflict markers included. */
	readonly applied: number;
	readonly added: number;
	readonly removed: number;
	/** Files left alone, each with its reason as `planApply` wrote it: a lower-case clause. */
	readonly refused: readonly { readonly path: string; readonly because: string }[];
	/** Files written with conflict markers in them. */
	readonly conflicts: readonly string[];
	/** How far the reader's branch moved while the task ran, where it did. */
	readonly movedCommits?: number;
}

/**
 * `src/a.ts was left alone: reason.` - files with one reason named together, each reason its own
 * sentence. The reasons are written about one file (`you have unsaved changes in it`), so a group
 * is joined with "each because" rather than a colon, which keeps the clause true of every file
 * in it without rewriting the engine's words.
 */
function leftAlone(refused: readonly { readonly path: string; readonly because: string }[]): string[] {
	const byReason = new Map<string, string[]>();
	for (const one of refused) {
		const paths = byReason.get(one.because) ?? [];
		paths.push(one.path);
		byReason.set(one.because, paths);
	}
	return [...byReason].map(([because, paths]) => {
		const reason = because.replace(/\.$/, '');
		return paths.length === 1
			? `${paths[0]} was left alone: ${reason}.`
			: `${listOf(paths)} were left alone, each because ${reason}.`;
	});
}

function conflictSentence(conflicts: readonly string[]): string {
	if (conflicts.length === 0) {
		return '';
	}
	return `${listOf(conflicts)} ${conflicts.length === 1 ? 'has' : 'have'} conflict markers to resolve.`;
}

/**
 * What an Apply did, as the answer written into the task's conversation. What was written first,
 * then every file that was not and why, then every file that needs a hand - all named, since
 * each is something the reader has to go and do.
 */
export function applyReport(input: ApplyReportInput): string {
	const moved = input.movedCommits && input.movedCommits > 0
		? `Your branch moved ${plural(input.movedCommits, 'commit')} since the task started, so overlaps were merged against the task's base. `
		: '';
	const rest = [...leftAlone(input.refused), conflictSentence(input.conflicts)].filter(one => one.length > 0);
	if (input.applied === 0) {
		return `${moved}Nothing was applied from "${input.title}". ${rest.length > 0 ? rest.join(' ') : 'It changed no files.'}`;
	}
	const head = `Applied ${filesLabel(input.applied)} (+${input.added} -${input.removed}) from "${input.title}" to the workspace, unstaged. One undo in the panel puts ${input.applied === 1 ? 'it' : 'them'} back.`;
	return [`${moved}${head}`, ...rest].join(' ');
}

/** After Keep: where the work went. */
export function keptSentence(branch: string): string {
	return `Kept as ${branch}. The worktree is gone; check the branch out to see the work.`;
}

/** On a task the editor cut off, with the ways on. */
export function interruptedSentence(): string {
	return 'The editor was closed while this task ran. What it had done is committed; Review, Apply, Discard or Continue.';
}

/** On a task whose folder went without anybody asking, and whether its branch still holds the work. */
export function lostSentence(path: string, branchExists: boolean): string {
	return `The worktree at ${path} is no longer on disk.${branchExists
		? ' Its branch still has every turn that was committed; check it out to see the work.'
		: ' Its branch is gone too, so nothing of it remains.'}`;
}

/** The phases of setting a worktree up, in the order they run. */
export type SetupKind = 'worktree' | 'carry' | 'copy' | 'link' | 'task' | 'setup';

/** The row while a phase runs. `detail` is the count of files, the task's name or the command. */
export function setupLabel(kind: SetupKind, detail?: string): string {
	switch (kind) {
		case 'worktree':
			return 'Making a worktree';
		case 'carry':
			return 'Copying your uncommitted changes';
		case 'copy':
			return detail ? `Copying ${detail} gitignored files` : 'Copying gitignored files';
		case 'link':
			return 'Linking node_modules';
		case 'task':
			return detail ? `Running ${detail}` : 'Running the worktree task';
		case 'setup':
			return detail ? `Running setup: ${detail}` : 'Running setup';
	}
}

/** What a phase did, with the numbers it produced. */
export type SetupDone =
	| { readonly kind: 'worktree'; readonly path: string }
	| { readonly kind: 'carry'; readonly tracked: number; readonly untracked: number }
	| { readonly kind: 'copy'; readonly count: number; readonly first: readonly string[] }
	| { readonly kind: 'link' }
	| { readonly kind: 'task'; readonly name: string; readonly exit: number | null }
	| { readonly kind: 'setup'; readonly command: string; readonly exit: number | null; readonly seconds: number };

/** How many of the copied files are named before the rest are counted. */
const MOST_NAMED_COPIES = 3;

/** The row once a phase is over. */
export function setupDone(done: SetupDone): string {
	switch (done.kind) {
		case 'worktree':
			return `Made a worktree at ${done.path}`;
		case 'carry': {
			// Each count carries its own noun. Sharing one - "1 changed and 1 untracked files" - reads
			// as a total that is neither of them, which is what shipped and was caught in a real run.
			const total = done.tracked + done.untracked;
			if (total === 0) {
				return 'Nothing to carry: your files matched HEAD';
			}
			const parts = [
				done.tracked > 0 ? plural(done.tracked, 'changed file') : '',
				done.untracked > 0 ? plural(done.untracked, 'untracked file') : '',
			].filter(Boolean);
			return `Carried ${parts.join(' and ')}`;
		}
		case 'copy': {
			const named = done.first.slice(0, MOST_NAMED_COPIES);
			const more = done.count - named.length;
			const list = more > 0 ? `${named.join(', ')} and ${more} more` : listOf(named);
			return `Copied ${plural(done.count, 'gitignored file')}${list ? ` (${list})` : ''}`;
		}
		case 'link':
			return 'Linked node_modules';
		case 'task':
			return `Ran ${done.name} — exit ${done.exit ?? 'unknown'}`;
		case 'setup':
			return `Ran setup: ${done.command} — exit ${done.exit ?? 'unknown'} in ${done.seconds} s`;
	}
}

/** The row while a 503 is waited out. The delay is the one chosen, not a countdown: the row is not redrawn every second. */
export function busyLabel(attempt: number, nextInMs: number): string {
	return `Ollama is busy — trying again in ${Math.ceil(Math.max(0, nextInMs) / 1000)} s (attempt ${attempt})`;
}

/** The row while another holder has the model. The panel is named as itself; a task is quoted, unless it arrived quoted already. */
export function waitingLabel(model: string, heldBy: string): string {
	const who = heldBy === 'the panel' || /^".*"$/.test(heldBy) ? heldBy : `"${heldBy}"`;
	return `Waiting for ${model} (used by ${who})`;
}

/** The trail row after a turn's commit. */
export function committedLabel(n: number, branch: string, counts: TaskCounts): string {
	return `Committed turn ${n} to ${branch} — ${countsLabel(counts) || 'no changes'}`;
}

/** The multi-diff tab's title, with the base named: the reader's files as they were, not `origin/main`. */
export function reviewTitle(title: string): string {
	return `Nexus AI · what "${title}" changed, against your files as they were when it started`;
}

/** The tab of one file's change, from the window's list of files: `checkout.ts (Fix the tests)`. */
export function fileReviewTitle(title: string, relative: string): string {
	const name = relative.split('/').pop() || relative;
	return `${name} (${title})`;
}

/** Review pressed on a task that has changed no file yet. */
export function nothingToReviewSentence(): string {
	return 'There is nothing to review yet.';
}

/** Apply pressed again with nothing new since the last one: the branch has not moved. */
export function alreadyAppliedSentence(title: string): string {
	return `Nothing new to apply: everything "${title}" changed is already in the workspace.`;
}

/**
 * The trail row beside a task's first commit. Every git call a task makes runs with the
 * repository's hooks pointed at an empty folder - a `post-checkout` fires inside `worktree add`
 * and a `pre-commit` written for the main checkout finds no `node_modules` - and a commit the
 * hooks never saw is a thing to say once, where the reader can see it.
 */
export function hooksSkippedLabel(): string {
	return 'Committed without running the repository\'s hooks';
}

/** The row where a turn's commit did not go through; git's own words go behind it. */
export function commitFailedLabel(n: number): string {
	return `Could not commit turn ${n}`;
}

/**
 * The setup row for copied gitignored files, with the warning the copy earns: what is gitignored
 * is very often a `.env`, and a review that shows only what the task changed will never show it.
 */
export function copiedLabel(count: number, first: readonly string[], capped = false): string {
	const stopped = capped ? ' — copying stopped at the cap' : '';
	return `${setupDone({ kind: 'copy', count, first })}${stopped} — these may hold secrets; they are not part of the review`;
}

/**
 * Why a worktree was not removed: a link at its top level that Nexus did not make. A removal on
 * Windows can follow a junction into whatever it points at, which is how another tool came to
 * delete a reader's real `node_modules`, so a link nobody here made is a folder nobody here removes.
 */
export function linkRefusedSentence(path: string, name: string): string {
	return `The copy at ${path} contains a link (${name}) that Nexus did not make, so it was not deleted. Remove it by hand.`;
}

/** The button beside that refusal, and beside anything else that ends with a folder to look at. */
export const OPEN_FOLDER = 'Open Folder';

/** Why the setup command in settings was not run: it is on the short list nothing may run, whoever wrote it. */
export function setupRefusedSentence(command: string, because: string): string {
	return `The setup command \`${command}\` was refused and did not run: ${because}.`;
}

/**
 * Why a verb cannot be done to a task in this state, or nothing where it can. The surfaces only
 * offer what `verbsFor` allows, so this is the sentence for a click that raced a change of state.
 */
export function verbRefusal(verb: TaskVerb, status: TaskStatus): string | undefined {
	if (verbsFor(status).includes(verb)) {
		return undefined;
	}
	return isLive(status) ? 'Stop the task first.' : `That cannot be done while the task is ${wordFor(status).toLowerCase()}.`;
}

/** The question asked before an unusually large set of untracked files is copied into a worktree. */
export interface CarryQuestion {
	readonly message: string;
	readonly detail: string;
	/** Copy them, as a small set would be copied without asking. */
	readonly carry: string;
	/** Leave them out; the task starts from HEAD and the tracked changes alone. */
	readonly fromHead: string;
}

/**
 * Asked only over the constants in the manager - two hundred files or fifty megabytes of untracked
 * files - because a copy that size is usually a build output or a data folder that was never
 * meant to travel, and a person is the only one who can say. The tracked changes are carried
 * either way; only the untracked files are in question.
 */
export function carryQuestion(files: number, megabytes: number): CarryQuestion {
	return {
		message: `Carry ${plural(files, 'untracked file')} (${megabytes} MB) into the task's worktree?`,
		detail: 'Your uncommitted changes to tracked files are copied either way, so the task starts from what you see. This many untracked files is unusual for a checkout; starting from HEAD leaves them out.',
		carry: 'Carry Them',
		fromHead: 'Start from HEAD',
	};
}
