/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Turn } from '../../turn';
import { countLabel, filesLabel } from '../changes';
import { serviceOf, splitModel } from '../cloud';
import { PriceOverrides, priceFor } from '../prices';
import { describeTests } from '../testLoop';
import { addUsage, NO_USAGE, Purse, turnLine, UsageCounts } from '../usage';
import { NameStatusRow, NumstatRow } from './gitPlan';
import { isLive, TaskRecord } from './taskState';
import { questionWords } from './words';

// The right half of the tasks window: one task, read rather than glanced at.
//
// The row says what a task is doing in one line; this says how it got there - each turn's question,
// the steps the agent took, what it wrote back, the tests, what it cost - and which files it changed.
// Everything here was already kept (on the turns, in git) and drawn nowhere but the panel's own
// conversation, which is a click and a different place away from the list of tasks.
//
// Sent for the task that is selected and for no other, so a list of ten running tasks still costs
// one row each per push. Every field is a string or a number, flat, for the same drift test the row
// is held to; the workbench draws what it is handed and decides nothing.

/** One step of one turn. `key` is stable for as long as the step exists, so a redraw rewrites rather than rebuilds. */
export interface DetailStep {
	readonly key: string;
	/** `tool`, `answer`, `context`, `edit`, `retry`, `thought`. */
	readonly kind: string;
	readonly label: string;
	/** What is behind the row, cut at `MOST_DETAIL`; empty where there is nothing. */
	readonly detail: string;
	/** 0 where it was not timed. */
	readonly ms: number;
	/** `running` | `done` | `failed`. */
	readonly state: string;
}

/** One question and what came back. */
export interface DetailTurn {
	readonly id: string;
	readonly asked: string;
	readonly text: string;
	/** False while it is still being answered. */
	readonly done: boolean;
	readonly error: string;
	readonly steps: readonly DetailStep[];
	/** The line under the answer about the tests, and how to colour it; both empty where there is none. */
	readonly tests: string;
	/** `good` | `bad` | `unproven` | empty. */
	readonly testsTone: string;
	readonly usage: string;
}

/** One file the task changed, against the base it started from. */
export interface DetailFile {
	readonly path: string;
	/** `A` | `M` | `D`. */
	readonly kind: string;
	/** `+12`, `-3`; empty where git would not count lines. */
	readonly added: string;
	readonly removed: string;
}

export interface TaskDetail {
	readonly id: string;
	/** Rises with every detail sent, so the workbench can drop one that arrives late. */
	readonly rev: number;
	readonly turns: readonly DetailTurn[];
	/** `3 earlier turns`, where the oldest were left out to keep the push small; empty otherwise. */
	readonly earlier: string;
	readonly files: readonly DetailFile[];
	/** `3 files changed`, or `No files changed yet`. */
	readonly filesTitle: string;
	/** What the whole task has cost so far, on the line the panel draws under one answer; empty with one turn, whose own line says it. */
	readonly usage: string;
	/** While it asks: what it wants to do, completing "wants to …". */
	readonly asking: string;
	readonly error: string;
	/** Where it works, as a path the reader can recognise. */
	readonly worktree: string;
	/** `Started from your files as they were at 14:12`, the base said in words. */
	readonly base: string;
}

/** Turns drawn in full. A task continued many times is still one screen, and one push. */
export const MOST_TURNS = 3;

/** What a step's detail is cut to on the wire. A command's output is the usual thing past it. */
export const MOST_DETAIL = 2000;

/** What a task's turn costs are counted in, the panel's own way. */
export function spendLine(model: string, usage: UsageCounts, overrides?: PriceOverrides): string {
	if (!model) {
		return '';
	}
	const split = splitModel(model);
	const service = split ? serviceOf(split.service) : undefined;
	const purse: Purse = !service ? 'local' : service.kind === 'cli' ? 'subscription' : 'key';
	const price = priceFor(split?.service, split?.model ?? model, { overrides });
	return turnLine({ model, purse, usage, ...(price ? { price } : {}) }).text;
}

function cut(text: string | undefined): string {
	if (!text) {
		return '';
	}
	return text.length > MOST_DETAIL ? `${text.slice(0, MOST_DETAIL)}…` : text;
}

/**
 * The files, one row each: the kind from `--name-status`, the counts from `--numstat`. A path in one
 * list and not the other is still drawn, with what is known about it.
 */
export function filesOf(names: readonly NameStatusRow[], counts: readonly NumstatRow[]): DetailFile[] {
	const byPath = new Map(counts.map(one => [one.path, one]));
	return names.map(one => {
		const counted = byPath.get(one.path);
		return {
			path: one.path,
			kind: one.kind,
			added: counted && !counted.binary ? countLabel(counted.added, '+') : '',
			removed: counted && !counted.binary ? countLabel(counted.removed, '-') : '',
		};
	});
}

export function filesTitle(files: number): string {
	return files > 0 ? `${filesLabel(files)} changed` : 'No files changed yet';
}

function stepsOf(answer: Turn, key: string): DetailStep[] {
	return (answer.steps ?? []).map((step, index) => ({
		key: `${key}:${index}`,
		kind: step.kind,
		label: step.label,
		detail: cut(step.detail ?? step.items?.join('\n')),
		ms: step.ms ?? 0,
		state: step.state,
	}));
}

function turnOf(question: Turn, answer: Turn | undefined, at: number, live: boolean, overrides?: PriceOverrides): DetailTurn {
	const id = question.id ?? `turn-${at}`;
	const tests = answer?.tests ? describeTests(answer.tests) : undefined;
	return {
		id,
		asked: question.text,
		text: answer?.text ?? '',
		done: !live,
		error: answer?.error ?? '',
		steps: answer ? stepsOf(answer, id) : [],
		tests: tests?.text ?? '',
		testsTone: tests?.tone ?? '',
		usage: answer?.model && answer.stats ? spendLine(answer.model, answer.stats, overrides) : '',
	};
}

/** Each question with the answer after it. A question still waiting for its answer is a pair with none. */
function pairsOf(turns: readonly Turn[]): { readonly question: Turn; readonly answer: Turn | undefined }[] {
	const pairs: { question: Turn; answer: Turn | undefined }[] = [];
	for (const turn of turns) {
		if (turn.role === 'user') {
			pairs.push({ question: turn, answer: undefined });
		} else if (pairs.length > 0 && !pairs[pairs.length - 1].answer) {
			pairs[pairs.length - 1].answer = turn;
		}
	}
	return pairs;
}

function timeOf(at: number): string {
	const date = new Date(at);
	return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function baseOf(record: TaskRecord): string {
	const carried = record.snapshot.tracked + record.snapshot.untracked;
	const when = timeOf(record.startedAt ?? record.createdAt);
	return carried > 0
		? `Started from your files as they were at ${when}, ${filesLabel(carried)} not yet committed included`
		: `Started from your last commit at ${when}`;
}

export interface DetailInput {
	readonly record: TaskRecord;
	readonly turns: readonly Turn[];
	readonly names: readonly NameStatusRow[];
	readonly counts: readonly NumstatRow[];
	readonly rev: number;
	readonly overrides?: PriceOverrides;
	/** The worktree as the reader would write it, `~` for home. */
	readonly worktree: string;
}

/** Everything the right half draws about one task. */
export function detailOf(input: DetailInput): TaskDetail {
	const { record } = input;
	const pairs = pairsOf(input.turns);
	const shown = pairs.slice(-MOST_TURNS);
	const hidden = pairs.length - shown.length;
	const live = isLive(record.status);
	const answered = pairs.filter(one => one.answer?.stats);
	const total = answered.reduce<UsageCounts>((sum, one) => addUsage(sum, one.answer!.stats), NO_USAGE);
	return {
		id: record.id,
		rev: input.rev,
		turns: shown.map((one, index) => turnOf(one.question, one.answer, hidden + index, live && index === shown.length - 1, input.overrides)),
		earlier: hidden > 0 ? `${hidden} earlier ${hidden === 1 ? 'turn' : 'turns'}` : '',
		files: filesOf(input.names, input.counts),
		filesTitle: filesTitle(input.names.length),
		// One turn's line already says it; the whole is worth a line of its own from the second turn on,
		// and only where one model answered all of it - a sum priced as the last model is a wrong sum.
		usage: answered.length > 1 && new Set(answered.map(one => one.answer!.model)).size === 1 ? spendLine(answered[0].answer!.model ?? record.model, total, input.overrides) : '',
		asking: record.status === 'needsYou' && record.question ? questionWords(record.question) : '',
		error: record.status === 'failed' ? record.error ?? '' : '',
		worktree: input.worktree,
		base: baseOf(record),
	};
}
