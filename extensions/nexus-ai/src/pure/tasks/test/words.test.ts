/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { facesOf } from '../../models';
import { NO_COUNTS, QuestionKind, TASK_STATUSES, TaskRecord, TaskStatus } from '../taskState';
import {
	announcementFor, applyReport, BackgroundCheck, badgeOf, busyLabel, committedLabel, continueRefusal, countsLabel, discardQuestion,
	elapsedLabel, emptySentence, interruptedSentence, interruptedToast, keptSentence, keyName, labelFor, lostSentence, modelChoicesOf, newTaskNote,
	parallelismSentence, questionWords, reviewTitle, rowOf, RUN_IN_PANEL, setupDone, setupLabel, spokenCounts, spokenElapsed, spokenOf,
	stateOf, statusItemOf, stripOf, summaryOf, TaskRow, timeOfDay, toastFor, waitingLabel, whyNotBackground, WIRE_STATES, wordFor,
} from '../words';

const S = 1000;
const MIN = 60 * S;
const H = 60 * MIN;

const CREATED = 1_000_000;
const STARTED = CREATED + S;
/** Three minutes into the run. */
const NOW = STARTED + 3 * MIN;
/** A run that took four minutes. */
const ENDED = STARTED + 4 * MIN;
/** In the reader's own clock, so `timeOfDay` reads the same in every zone. */
const APPLIED_AT = new Date(2026, 8, 9, 14, 12).getTime();
const BRANCH = 'nexus/fix-the-tests-a1b2c3';

function record(status: TaskStatus, more: Partial<TaskRecord> = {}): TaskRecord {
	return {
		id: 't1', title: 'Fix the tests', conversationId: 'c1',
		repoRoot: '/work/repo', worktreePath: '/work/repo.worktrees/nexus-fix-the-tests-a1b2c3',
		branch: BRANCH, baseHead: 'abc', baseCommit: 'def',
		snapshot: { tracked: 0, untracked: 0 }, status, model: 'qwen2.5-coder:7b',
		createdAt: CREATED, updatedAt: CREATED, turns: 0, counts: NO_COUNTS, lastLabel: '',
		...more,
	};
}

function question(kind: QuestionKind, what: string, offerAlways = kind === 'command'): TaskRecord['question'] {
	return { kind, what, because: 'the change should be checked', offerAlways, askedAt: STARTED + MIN };
}

const APPLIED = { at: APPLIED_AT, turn: 'apply-t1-1', files: 2, head: 'ghi' };
const TWO_FILES = { files: 2, added: 12, removed: 3 };

/** One realistic record per status. */
const TABLE: Record<TaskStatus, TaskRecord> = {
	queued: record('queued'),
	waiting: record('waiting', { startedAt: STARTED, waitingOn: { model: 'qwen2.5-coder:7b', heldBy: 'the panel' } }),
	settingUp: record('settingUp', { startedAt: STARTED, lastLabel: 'Copying your uncommitted changes' }),
	running: record('running', { startedAt: STARTED, lastLabel: 'Editing src/net.ts', counts: { files: 1, added: 12, removed: 3 }, turns: 1 }),
	needsYou: record('needsYou', { startedAt: STARTED, question: question('command', 'npm test') }),
	done: record('done', { startedAt: STARTED, endedAt: ENDED, counts: TWO_FILES, turns: 1 }),
	failed: record('failed', { startedAt: STARTED, endedAt: ENDED, error: 'Ollama stayed busy for 10 minutes' }),
	stopped: record('stopped', { startedAt: STARTED, endedAt: ENDED, stoppedBy: 'you', counts: { files: 1, added: 1, removed: 0 } }),
	interrupted: record('interrupted', { startedAt: STARTED, endedAt: ENDED }),
	applied: record('applied', { startedAt: STARTED, endedAt: ENDED, counts: TWO_FILES, turns: 1, applied: APPLIED }),
	kept: record('kept', { startedAt: STARTED, endedAt: ENDED }),
	lost: record('lost', { startedAt: STARTED, endedAt: ENDED }),
};

function perStatus<T>(of: (record: TaskRecord, status: TaskStatus) => T): Record<TaskStatus, T> {
	return Object.fromEntries(TASK_STATUSES.map(status => [status, of(TABLE[status], status)])) as Record<TaskStatus, T>;
}

/** The buttons a row carries, as their names. */
function flagsOf(row: TaskRow): string {
	return (Object.keys(row) as (keyof TaskRow)[]).filter(key => key.startsWith('can') && row[key] === true).join(' ');
}

/** The rule from `pure/changes.ts`: what is read aloud is never the thing on screen. */
function assertSpoken(said: string, about: string): void {
	assert.ok(!/[+·]/.test(said), `${about} spoke punctuation: ${said}`);
	assert.ok(!said.includes(' -'), `${about} spoke a minus: ${said}`);
}

suite('Nexus AI - what a background task is called', () => {

	test('the wire spells every status in kebab-case, in the order the record lists them', () => {
		assert.deepStrictEqual(WIRE_STATES, [
			'queued', 'waiting', 'setting-up', 'running', 'needs-you', 'done', 'failed', 'stopped', 'interrupted', 'applied', 'kept', 'lost',
		]);
		assert.deepStrictEqual(TASK_STATUSES.map(stateOf), WIRE_STATES);
	});

	test('one word per state', () => {
		assert.deepStrictEqual(TASK_STATUSES.map(wordFor), [
			'Queued', 'Waiting', 'Setting up', 'Running', 'Needs you', 'Finished', 'Failed', 'Stopped', 'Interrupted', 'Applied', 'Kept', 'Gone',
		]);
	});

	test('the second line of every row', () => {
		assert.deepStrictEqual(perStatus(one => labelFor(one, NOW)), {
			queued: 'Waiting for a slot',
			waiting: 'Waiting for qwen2.5-coder:7b (used by the panel)',
			settingUp: 'Copying your uncommitted changes',
			running: 'Editing src/net.ts',
			needsYou: 'Wants to run npm test',
			done: '2 files changed',
			failed: 'Ollama stayed busy for 10 minutes',
			stopped: 'Stopped by you',
			interrupted: 'The editor was closed while it ran',
			applied: 'Applied to the workspace at 14:12',
			kept: `Kept as ${BRANCH}`,
			lost: 'Its worktree is no longer on disk',
		});
	});

	test('the label prefers what the manager wrote, and has a word where it wrote nothing', () => {
		assert.deepStrictEqual([
			labelFor(record('queued', { lastLabel: 'Waiting for a slot: 3 of 3 running' }), NOW),
			labelFor(record('settingUp'), NOW),
			labelFor(record('running'), NOW),
			labelFor(record('waiting'), NOW),
			labelFor(record('needsYou'), NOW),
			labelFor(record('failed'), NOW),
			labelFor(record('applied'), NOW),
		], [
			'Waiting for a slot: 3 of 3 running', 'Making a worktree', 'Working', 'Waiting for the model', 'Waiting for you', 'Failed', 'Applied to the workspace',
		]);
	});

	test('a busy server is named with its delay and attempt, over whatever step was running', () => {
		assert.deepStrictEqual([
			labelFor(record('running', { lastLabel: 'Editing src/net.ts', busy: { attempt: 3, nextInMs: 8000 } }), NOW),
			busyLabel(1, 1500),
		], ['Ollama is busy — trying again in 8 s (attempt 3)', 'Ollama is busy — trying again in 2 s (attempt 1)']);
	});

	test('waiting names who has the model: a task in quotes, the panel as itself', () => {
		assert.deepStrictEqual([
			labelFor(record('waiting', { waitingOn: { model: 'qwen2.5-coder:7b', heldBy: 'Add retries' } }), NOW),
			waitingLabel('llama3.1:8b', 'the panel'),
			waitingLabel('llama3.1:8b', '"Already quoted"'),
		], [
			'Waiting for qwen2.5-coder:7b (used by "Add retries")',
			'Waiting for llama3.1:8b (used by the panel)',
			'Waiting for llama3.1:8b (used by "Already quoted")',
		]);
	});

	test('what it wants to do, for every kind of question, with a verb already on the front left alone', () => {
		const ask = (kind: QuestionKind, what: string) => questionWords({ kind, what, because: '', offerAlways: false, askedAt: 0 });
		assert.deepStrictEqual([
			ask('command', 'npm test'),
			ask('change', 'src/a.ts'),
			ask('change', 'change src/a.ts'),
			ask('create', 'src/b.ts'),
			ask('replace', 'src/c.ts'),
			ask('mcp', 'files__read_text_file'),
			ask('mcp', 'call files__read_text_file'),
			ask('browserless', 'open http://localhost:5173/ in its browser'),
		], [
			'run npm test',
			'change src/a.ts',
			'change src/a.ts',
			'create src/b.ts',
			'replace src/c.ts',
			'call files__read_text_file',
			'call files__read_text_file',
			'open http://localhost:5173/ in its browser',
		]);
	});

	test('a finished task says what became of it', () => {
		assert.deepStrictEqual([
			labelFor(record('done'), NOW),
			labelFor(record('done', { outOfSteps: true, counts: TWO_FILES }), NOW),
			labelFor(record('done', { counts: { files: 1, added: 1, removed: 0 } }), NOW),
			labelFor(record('done', { counts: TWO_FILES, applied: APPLIED }), NOW),
			labelFor(record('stopped', { stoppedBy: 'steps' }), NOW),
			labelFor(record('stopped'), NOW),
		], [
			'Nothing changed',
			'Used all the steps it had; it may not be finished',
			'1 file changed',
			'2 files changed; applied to the workspace at 14:12, before it continued',
			'Used all its steps',
			'Stopped by you',
		]);
	});
});

suite('Nexus AI - time and counts on a task', () => {

	test('elapsed time on screen: seconds, then minutes, then hours with the minutes where there are any', () => {
		assert.deepStrictEqual(
			[12 * S, 3 * MIN, H, H + 12 * MIN, 0, 59 * S + 999, -5 * S, NaN].map(elapsedLabel),
			['12 s', '3 min', '1 h', '1 h 12 min', '0 s', '59 s', '0 s', '0 s']);
	});

	test('elapsed time out loud: whole words, singular where it is one', () => {
		assert.deepStrictEqual([
			spokenElapsed(12 * S, false),
			spokenElapsed(3 * MIN, true),
			spokenElapsed(H, false),
			spokenElapsed(H + 12 * MIN, false),
			spokenElapsed(S, false),
			spokenElapsed(MIN, true),
			spokenElapsed(2 * H + MIN, false),
		], [
			'took 12 seconds', 'running for 3 minutes', 'took 1 hour', 'took 1 hour 12 minutes', 'took 1 second', 'running for 1 minute', 'took 2 hours 1 minute',
		]);
	});

	test('the time of day is the clock, zero padded', () => {
		assert.deepStrictEqual([timeOfDay(new Date(2026, 0, 1, 9, 5).getTime()), timeOfDay(APPLIED_AT)], ['09:05', '14:12']);
	});

	test('counts on screen write their zeros, and nothing at all where no file changed', () => {
		assert.deepStrictEqual(
			[countsLabel({ files: 3, added: 42, removed: 7 }), countsLabel({ files: 1, added: 1, removed: 0 }), countsLabel(NO_COUNTS)],
			['+42 -7 in 3 files', '+1 -0 in 1 file', '']);
	});

	test('counts out loud leave a zero unsaid', () => {
		assert.deepStrictEqual([
			spokenCounts({ files: 3, added: 42, removed: 7 }),
			spokenCounts({ files: 1, added: 1, removed: 0 }),
			spokenCounts({ files: 1, added: 0, removed: 1 }),
			spokenCounts(NO_COUNTS),
		], [
			'3 files changed, 42 lines added, 7 lines removed', '1 file changed, 1 line added', '1 file changed, 1 line removed', 'nothing changed',
		]);
	});
});

suite('Nexus AI - the row of a task', () => {

	test('the whole row, for a task that is asking', () => {
		assert.deepStrictEqual(rowOf(TABLE.needsYou, NOW, true), {
			id: 't1',
			title: 'Fix the tests',
			model: 'qwen2.5-coder:7b',
			state: 'needs-you',
			word: 'Needs you',
			label: 'Wants to run npm test',
			because: 'The change should be checked.',
			files: '',
			added: '',
			removed: '',
			branch: BRANCH,
			startedAt: STARTED,
			endedAt: 0,
			spoken: 'Fix the tests. Needs you, Wants to run npm test. Nothing changed. Running for 3 minutes.',
			current: true,
			canStop: true,
			canAnswer: true,
			canReview: false,
			canApply: false,
			canKeep: false,
			canDiscard: false,
			canOpenWindow: true,
			canContinue: false,
			canForget: false,
			canOpen: true,
			canAllowAlways: true,
			progress: -1,
			step: '',
			agent: '',
			agentIcon: '',
			routine: '',
		});
	});

	test('the bar of the step budget, only while a turn is running and has taken a step', () => {
		assert.deepStrictEqual([
			rowOf(record('running', { stepsTaken: 7 }), NOW, false, 25),
			rowOf(record('running', { stepsTaken: 40 }), NOW, false, 25),
			rowOf(record('running', { stepsTaken: 0 }), NOW, false, 25),
			rowOf(record('running', { stepsTaken: 7 }), NOW, false),
			rowOf(record('needsYou', { stepsTaken: 7, question: question('command', 'npm test') }), NOW, false, 25),
			rowOf(record('running', { stepsTaken: 7, model: 'codex-cli/gpt-5.6-luna' }), NOW, false, 25),
			rowOf(record('running', { stepsTaken: 7, model: 'claude-cli/haiku' }), NOW, false, 25),
		].map(one => [one.progress, one.step]), [
			[0.28, 'Step 7 of 25'],
			// A loop that ran past the setting it was started with still draws a full bar, never more.
			[1, 'Step 25 of 25'],
			[-1, ''],
			[-1, ''],
			[-1, ''],
			// Claude Code and Codex have no budget of ours to be part of.
			[-1, ''],
			[-1, ''],
		]);
	});

	test('the agent a task runs as, on its row', () => {
		const ref = { id: 'reviewer', name: 'Reviewer', icon: 'eye', readOnly: true, from: '', hash: 'abc' };
		assert.deepStrictEqual([
			[rowOf(record('running', { agent: ref }), NOW, false).agent, rowOf(record('running', { agent: ref }), NOW, false).agentIcon],
			[rowOf(record('running', { agent: { ...ref, name: 'Test fixer', icon: 'beaker', readOnly: false } }), NOW, false).agent, rowOf(record('running'), NOW, false).agentIcon],
		], [
			['Reviewer (read-only)', 'eye'],
			['Test fixer', ''],
		]);
	});

	test('"Always" is offered only where the question takes it', () => {
		assert.deepStrictEqual([
			rowOf(record('needsYou', { question: { ...question('command', 'npm test')!, offerAlways: true } }), NOW, false).canAllowAlways,
			rowOf(record('needsYou', { question: { ...question('command', 'npm test')!, offerAlways: false } }), NOW, false).canAllowAlways,
			rowOf(record('running'), NOW, false).canAllowAlways,
		], [true, false, false]);
	});

	test('the counts and the end, for a task that finished', () => {
		const row = rowOf(TABLE.done, NOW, false);
		assert.deepStrictEqual(
			[row.files, row.added, row.removed, row.startedAt, row.endedAt, row.because, row.current, row.spoken],
			['2 files', '+12', '-3', STARTED, ENDED, '', false, 'Fix the tests. Finished. 2 files changed, 12 lines added, 3 lines removed. Took 4 minutes.']);
	});

	test('which buttons each state carries', () => {
		assert.deepStrictEqual(perStatus(one => flagsOf(rowOf(one, NOW, false))), {
			queued: 'canStop canOpenWindow canOpen',
			waiting: 'canStop canOpenWindow canOpen',
			settingUp: 'canStop canOpenWindow canOpen',
			running: 'canStop canOpenWindow canOpen',
			needsYou: 'canStop canAnswer canOpenWindow canOpen canAllowAlways',
			done: 'canReview canApply canKeep canDiscard canOpenWindow canContinue canOpen',
			failed: 'canKeep canDiscard canOpenWindow canContinue canOpen',
			stopped: 'canReview canApply canKeep canDiscard canOpenWindow canContinue canOpen',
			interrupted: 'canKeep canDiscard canOpenWindow canContinue canOpen',
			applied: 'canReview canKeep canDiscard canOpenWindow canContinue canOpen',
			kept: 'canDiscard canForget canOpen',
			lost: 'canDiscard canForget canOpen',
		});
	});

	test('Review and Apply need something to look at', () => {
		assert.deepStrictEqual(
			[flagsOf(rowOf(record('done'), NOW, false)), flagsOf(rowOf(record('interrupted', { counts: TWO_FILES }), NOW, false))],
			['canKeep canDiscard canOpenWindow canContinue canOpen', 'canReview canApply canKeep canDiscard canOpenWindow canContinue canOpen']);
	});

	test('a task not yet started is timed from its creation, and a finished one without an end time ended at its last update', () => {
		const stale = rowOf(record('interrupted', { updatedAt: CREATED + 5 * MIN }), NOW, false);
		assert.deepStrictEqual(
			[rowOf(TABLE.queued, NOW, false).startedAt, rowOf(TABLE.running, NOW, false).endedAt, stale.endedAt, stale.spoken],
			[CREATED, 0, CREATED + 5 * MIN, 'Fix the tests. Interrupted, The editor was closed while it ran. Nothing changed. Took 5 minutes.']);
	});

	test('why it is asking is a sentence, and only while it asks', () => {
		assert.deepStrictEqual([
			rowOf(record('needsYou', { question: { ...question('command', 'npm test')!, because: 'it is on nobody\'s list.' } }), NOW, false).because,
			rowOf(record('needsYou', { question: { ...question('command', 'npm test')!, because: '  ' } }), NOW, false).because,
			rowOf(TABLE.running, NOW, false).because,
		], ['It is on nobody\'s list.', '', '']);
	});

	test('the spoken row, for a task in the queue and one at work', () => {
		assert.deepStrictEqual([spokenOf(TABLE.queued, NOW), spokenOf(TABLE.running, NOW), spokenOf(TABLE.kept, NOW)], [
			'Fix the tests. Queued, Waiting for a slot. Nothing changed. In the queue for 3 minutes.',
			'Fix the tests. Running, Editing src/net.ts. 1 file changed, 12 lines added, 3 lines removed. Running for 3 minutes.',
			`Fix the tests. Kept, Kept as ${BRANCH}. Nothing changed. Took 4 minutes.`,
		]);
	});
});

suite('Nexus AI - the head and foot of the tasks window', () => {

	test('the summary counts in a fixed order and leaves zeros out', () => {
		assert.deepStrictEqual([
			summaryOf(Object.values(TABLE)),
			summaryOf([TABLE.done, TABLE.running, TABLE.queued]),
			summaryOf([TABLE.needsYou, TABLE.needsYou]),
			summaryOf([]),
		], [
			'2 running · 1 needs you · 2 queued · 2 finished · 1 failed · 1 stopped · 1 interrupted · 1 kept · 1 gone',
			'1 running · 1 queued · 1 finished',
			'2 need you',
			'',
		]);
	});

	test('the six shapes of the parallelism sentence', () => {
		const local = (model: string, holders: readonly string[]) => ({ model, holders, local: true });
		assert.deepStrictEqual([
			parallelismSentence({ maxParallel: 3, running: 0, queued: 0, sharing: [] }),
			parallelismSentence({ maxParallel: 3, running: 1, queued: 0, sharing: [] }),
			parallelismSentence({ maxParallel: 3, running: 3, queued: 2, sharing: [] }),
			parallelismSentence({ maxParallel: 3, running: 1, queued: 0, sharing: [local('qwen2.5-coder:7b', ['t1', 't2', 't3'])] }),
			parallelismSentence({ maxParallel: 3, running: 3, queued: 1, sharing: [local('qwen2.5-coder:7b', ['panel', 't1'])] }),
			parallelismSentence({ maxParallel: 3, running: 1, queued: 0, sharing: [local('qwen2.5-coder:7b', ['t1', 't2']), local('llama3.1:8b', ['t3', 't4'])] }),
		], [
			'Nothing is running.',
			'1 of 3 running.',
			'3 of 3 running · 2 queued.',
			'1 of 3 running · 2 waiting for qwen2.5-coder:7b, which answers one request at a time.',
			'3 of 3 running · 1 queued · 1 waiting for qwen2.5-coder:7b, which answers one request at a time.',
			'1 of 3 running · 1 waiting for qwen2.5-coder:7b and 1 waiting for llama3.1:8b, each of which answers one request at a time.',
		]);
	});

	test('a cloud model never earns a waiting clause, a model with one holder neither, and three local models are listed', () => {
		assert.deepStrictEqual([
			parallelismSentence({ maxParallel: 3, running: 2, queued: 0, sharing: [{ model: 'anthropic/claude-sonnet-4', holders: ['t1', 't2'], local: false }] }),
			parallelismSentence({ maxParallel: 3, running: 1, queued: 0, sharing: [{ model: 'qwen2.5-coder:7b', holders: ['t1'], local: true }] }),
			parallelismSentence({ maxParallel: 8, running: 3, queued: 0, sharing: [
				{ model: 'a', holders: ['1', '2'], local: true }, { model: 'b', holders: ['3', '4'], local: true }, { model: 'c', holders: ['5', '6'], local: true },
			] }),
		], [
			'2 of 3 running.',
			'1 of 3 running.',
			'3 of 8 running · 1 waiting for a, 1 waiting for b and 1 waiting for c, each of which answers one request at a time.',
		]);
	});

	test('the empty window names the chord for the platform', () => {
		assert.deepStrictEqual([emptySentence(false), emptySentence(true), keyName(false), keyName(true)], [
			'No background task yet. Write one below, or press Ctrl+Shift+Enter in the panel\'s composer in Agent mode to run what is written there in a worktree of its own.',
			'No background task yet. Write one below, or press ⌘⇧Enter in the panel\'s composer in Agent mode to run what is written there in a worktree of its own.',
			'Ctrl+Shift+Enter',
			'⌘⇧Enter',
		]);
	});

	test('the note under the input names the model, or asks for one', () => {
		assert.deepStrictEqual([
			newTaskNote('qwen2.5-coder:7b'),
			newTaskNote('llama3.2:1b', false),
			newTaskNote(''),
			newTaskNote('qwen2.5-coder:7b', true, { name: 'Reviewer' }),
			newTaskNote('qwen2.5-coder:7b', true, { name: 'Reviewer', because: 'sonnet is not installed' }),
			newTaskNote('codex-cli/gpt-5.6-luna'),
			newTaskNote('gemini-cli/pro'),
		], [
			'Runs with qwen2.5-coder:7b, the model chosen in the panel, in a fresh worktree of this repository.',
			'Runs with llama3.2:1b in a fresh worktree of this repository.',
			'Choose a model in the panel first.',
			'Runs as Reviewer with qwen2.5-coder:7b in a fresh worktree of this repository.',
			'Runs as Reviewer with qwen2.5-coder:7b in a fresh worktree of this repository. Reviewer asks for another model, but sonnet is not installed.',
			// Codex cannot ask, and says so before it starts.
			'Runs with codex-cli/gpt-5.6-luna, the model chosen in the panel, in a fresh worktree of this repository. Codex works in a sandbox: it writes only to this copy, has no network and asks nothing. It can still read files outside the copy.',
			// The note does not promise what Start would refuse.
			'gemini-cli/pro cannot run a background task: it does not report its steps. Pick another model.',
		]);
	});

	test('the picker offers every model that chats, and keeps the ones that cannot run a task, switched off', () => {
		const faces = facesOf([
			{ name: 'qwen2.5-coder:7b', sizeBytes: 4_700_000_000 },
			{ name: 'embeddinggemma:latest' },
			{ name: 'claude-cli/haiku', remote: true },
			{ name: 'gemini-cli/gemini-2.5-pro', remote: true },
			{ name: 'codex-cli/gpt-5.6-luna', remote: true },
		]);
		assert.deepStrictEqual(modelChoicesOf(faces).map(one => [one.id, one.disabled, one.because !== '']).sort(), [
			// Claude Code and Codex run the task themselves; Gemini CLI reports no steps and cannot.
			['claude-cli/haiku', false, false],
			['codex-cli/gpt-5.6-luna', false, false],
			['gemini-cli/gemini-2.5-pro', true, true],
			['qwen2.5-coder:7b', false, false],
		]);
	});
});

suite('Nexus AI - the status bar, the badge, the toasts', () => {

	test('the status bar says the most pressing thing first, and is hidden with no tasks', () => {
		const item = (...records: TaskRecord[]) => {
			const said = statusItemOf(records);
			return said ? [said.text, said.warning] : undefined;
		};
		assert.deepStrictEqual([
			item(),
			item(...Object.values(TABLE)),
			item(TABLE.running, TABLE.done),
			item(TABLE.waiting, TABLE.queued, TABLE.done),
			item(TABLE.queued, TABLE.failed),
			item(TABLE.done, TABLE.failed),
			item(record('done', { endedAt: ENDED, seenAt: ENDED }), TABLE.failed),
			item(TABLE.stopped, TABLE.interrupted),
			item(TABLE.interrupted, TABLE.applied),
			item(TABLE.applied, TABLE.kept),
			item(TABLE.kept),
		], [
			undefined,
			['$(bell-dot) 1 needs you', true],
			['$(tasklist) 1 running', false],
			['$(tasklist) 1 waiting', false],
			['$(tasklist) 1 queued', false],
			['$(tasklist) 1 to review', false],
			['$(tasklist) 1 failed', false],
			['$(tasklist) 1 stopped', false],
			['$(tasklist) 1 interrupted', false],
			['$(tasklist) 2 tasks', false],
			['$(tasklist) 1 task', false],
		]);
	});

	test('the tooltip names the newest six and counts the rest', () => {
		const many = TASK_STATUSES.map((status, index) => ({ ...TABLE[status], id: `t${index}`, createdAt: CREATED + index }));
		assert.strictEqual(statusItemOf(many)!.tooltip, [
			'Gone · Fix the tests · Its worktree is no longer on disk',
			`Kept · Fix the tests · Kept as ${BRANCH}`,
			'Applied · Fix the tests · Applied to the workspace at 14:12',
			'Interrupted · Fix the tests · The editor was closed while it ran',
			'Stopped · Fix the tests · Stopped by you',
			'Failed · Fix the tests · Ollama stayed busy for 10 minutes',
			'and 6 more.',
		].join('\n'));
		assert.strictEqual(statusItemOf([TABLE.running])!.tooltip, 'Running · Fix the tests · Editing src/net.ts');
	});

	test('the badge counts questions and what ended since the reader looked', () => {
		const badge = (...records: TaskRecord[]) => badgeOf(records, NOW);
		assert.deepStrictEqual([
			badge(),
			badge(TABLE.running, TABLE.applied),
			badge(TABLE.needsYou),
			badge(TABLE.needsYou, TABLE.needsYou, TABLE.done),
			badge(TABLE.failed, TABLE.stopped),
			badge(record('done', { endedAt: ENDED, seenAt: ENDED })),
			badge(record('done', { endedAt: ENDED, seenAt: ENDED - 1 })),
		], [
			undefined,
			undefined,
			{ value: 1, tooltip: '1 task needs you' },
			{ value: 3, tooltip: '2 tasks need you · 1 task finished since you looked' },
			{ value: 2, tooltip: '2 tasks finished since you looked' },
			undefined,
			{ value: 1, tooltip: '1 task finished since you looked' },
		]);
	});

	test('the four toasts, with the row\'s own buttons', () => {
		assert.deepStrictEqual([
			toastFor('finished', TABLE.done),
			toastFor('finished', record('done')),
			toastFor('failed', TABLE.failed),
			toastFor('stoppedBySteps', TABLE.stopped, 'used all 25 steps'),
			toastFor('needsYou', TABLE.needsYou),
		], [
			{ message: 'Background task finished: "Fix the tests" · +12 -3 in 2 files', buttons: ['Review', 'Apply to Workspace', 'Open in Panel'], warning: false },
			{ message: 'Background task finished: "Fix the tests" · nothing changed', buttons: ['Open in Panel', 'Show Tasks'], warning: false },
			{ message: 'Background task failed: "Fix the tests" · Ollama stayed busy for 10 minutes', buttons: ['Open in Panel', 'Show Tasks'], warning: true },
			{ message: 'Background task stopped: "Fix the tests" · used all 25 steps', buttons: ['Open in Panel', 'Show Tasks'], warning: false },
			{ message: 'Background task "Fix the tests" wants to run npm test', buttons: ['Allow', 'Always Allow', 'Deny'], warning: true },
		]);
	});

	test('a toast with less to go on still says something true', () => {
		assert.deepStrictEqual([
			toastFor('failed', record('failed')).message,
			toastFor('stoppedBySteps', TABLE.stopped).message,
			toastFor('needsYou', record('needsYou', { question: question('change', 'src/a.ts') })),
			toastFor('needsYou', record('needsYou')),
		], [
			'Background task failed: "Fix the tests" · it did not say why',
			'Background task stopped: "Fix the tests" · used all its steps',
			{ message: 'Background task "Fix the tests" wants to change src/a.ts', buttons: ['Allow', 'Deny'], warning: true },
			{ message: 'Background task "Fix the tests" needs you', buttons: ['Open in Panel', 'Show Tasks'], warning: true },
		]);
	});

	test('the toast after the editor comes back, for one and for several', () => {
		assert.deepStrictEqual([interruptedToast(1), interruptedToast(2)], [
			{ message: '1 background task was running when the editor closed. It is kept as it was.', buttons: ['Show Tasks'] },
			{ message: '2 background tasks were running when the editor closed. They are kept as they were.', buttons: ['Show Tasks'] },
		]);
	});

	test('the live region speaks on the changes worth interrupting for, and on no other', () => {
		const said = (from: TaskStatus | undefined, to: TaskStatus) => announcementFor(from, to, 'Fix the tests');
		assert.deepStrictEqual([
			said(undefined, 'running'),
			said('queued', 'running'),
			said('settingUp', 'running'),
			said('waiting', 'running'),
			said('needsYou', 'running'),
			said('running', 'needsYou'),
			said('running', 'done'),
			said('running', 'failed'),
			said('running', 'stopped'),
			said('running', 'waiting'),
			said('running', 'running'),
			said('done', 'applied'),
			said('running', 'interrupted'),
			said('queued', 'settingUp'),
		], [
			'Fix the tests started',
			'Fix the tests started',
			'Fix the tests started',
			undefined,
			undefined,
			'Fix the tests needs you',
			'Fix the tests finished',
			'Fix the tests failed',
			'Fix the tests stopped',
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
		]);
	});
});

suite('Nexus AI - the strip above the composer', () => {

	test('no strip where the conversation is not a task\'s', () => {
		assert.strictEqual(stripOf(undefined), undefined);
	});

	test('what the strip says, per state', () => {
		assert.deepStrictEqual(perStatus(one => stripOf(one)!.said), {
			queued: 'Queued · waiting for a slot',
			waiting: 'Waiting for qwen2.5-coder:7b (used by the panel)',
			settingUp: `Setting up a worktree · ${BRANCH}`,
			running: `Running in a worktree · ${BRANCH}`,
			needsYou: 'Waiting for you to allow: npm test',
			done: 'Finished · +12 -3 in 2 files',
			failed: 'Failed · Ollama stayed busy for 10 minutes',
			stopped: 'Stopped · +1 -0 in 1 file',
			interrupted: 'Interrupted when the editor closed',
			applied: 'Applied to the workspace at 14:12',
			kept: `Kept as ${BRANCH} · the worktree is gone`,
			lost: 'Its worktree is gone',
		});
	});

	test('the strip with less to go on, and with a step budget spent', () => {
		assert.deepStrictEqual([
			stripOf(record('done'))!.said,
			stripOf(record('done', { outOfSteps: true, counts: TWO_FILES }))!.said,
			stripOf(record('stopped', { stoppedBy: 'steps' }))!.said,
			stripOf(record('failed'))!.said,
			stripOf(record('needsYou', { question: question('change', 'src/a.ts') }))!.said,
			stripOf(record('needsYou'))!.said,
		], [
			'Finished · nothing changed',
			'Finished after using all its steps · +12 -3 in 2 files',
			'Stopped after using all its steps · nothing changed',
			'Failed',
			'Waiting for you to allow: change src/a.ts',
			'Waiting for you',
		]);
	});

	test('the composer\'s placeholder, per state', () => {
		assert.deepStrictEqual(perStatus(one => stripOf(one)!.placeholder), {
			queued: 'Stop the task to say something else',
			waiting: 'Stop the task to say something else',
			settingUp: 'Stop the task to say something else',
			running: 'Stop the task to say something else',
			needsYou: 'Stop the task to say something else',
			done: 'Say what to do next; the task continues in its worktree',
			failed: 'Say what to do next; the task continues in its worktree',
			stopped: 'Say what to do next; the task continues in its worktree',
			interrupted: 'Say what to do next; the task continues in its worktree',
			applied: 'Say what to do next; the task continues in its worktree',
			kept: 'This task cannot continue; start a new one',
			lost: 'This task cannot continue; start a new one',
		});
	});

	test('the strip\'s buttons: the answer while it asks, Review and Apply once there is something to look at', () => {
		const buttons = (one: TaskRecord) => {
			const strip = stripOf(one)!;
			return [strip.allow, strip.always, strip.deny, strip.review, strip.apply].join('|');
		};
		assert.deepStrictEqual([
			buttons(TABLE.needsYou),
			buttons(record('needsYou', { question: question('change', 'src/a.ts') })),
			buttons(TABLE.done),
			buttons(record('done')),
			buttons(TABLE.applied),
			buttons(TABLE.running),
			buttons(TABLE.kept),
		], [
			'Allow|Always allow|Deny||',
			'Allow||Deny||',
			'|||Review|Apply to workspace',
			'||||',
			'|||Review|',
			'||||',
			'||||',
		]);
	});

	test('the rest of the strip', () => {
		const strip = stripOf(TABLE.running)!;
		assert.deepStrictEqual([strip.state, strip.modelTitle, strip.spoken], [
			'running',
			'This task runs with qwen2.5-coder:7b',
			'This conversation is a background task. Fix the tests. Running, Editing src/net.ts. 1 file changed, 12 lines added, 3 lines removed.',
		]);
	});
});

suite('Nexus AI - why a task cannot start', () => {

	const FINE: BackgroundCheck = {
		text: 'Fix the tests', folderOpen: true, gitFound: true, isRepo: true, hasCommit: true, submodules: false, trusted: true,
		model: 'qwen2.5-coder:7b', modelAnswers: true, ollamaAddress: 'http://localhost:11434', worktrees: 2, most: 10,
	};

	test('nothing stands in the way of a task that can start', () => {
		assert.strictEqual(whyNotBackground(FINE), undefined);
	});

	test('every refusal, in the order it is checked', () => {
		assert.deepStrictEqual([
			whyNotBackground({ ...FINE, text: '  ' }),
			whyNotBackground({ ...FINE, folderOpen: false }),
			whyNotBackground({ ...FINE, gitFound: false }),
			whyNotBackground({ ...FINE, isRepo: false }),
			whyNotBackground({ ...FINE, hasCommit: false }),
			whyNotBackground({ ...FINE, submodules: true }),
			whyNotBackground({ ...FINE, trusted: false }),
			whyNotBackground({ ...FINE, model: '' }),
			whyNotBackground({ ...FINE, model: 'gemini-cli/pro' }),
			whyNotBackground({ ...FINE, modelAnswers: false }),
			whyNotBackground({ ...FINE, worktrees: 10 }),
			whyNotBackground({ ...FINE, worktrees: 12 }),
		], [
			{ because: 'Say what the task is.', offerPanel: false },
			{ because: 'There is no folder open, so there is nowhere to make a worktree.', offerPanel: true },
			{ because: 'Git is not installed, or the editor cannot find it, so a worktree cannot be made.', offerPanel: true },
			{ because: 'This folder is not a git repository, so a background task has nowhere to work. Initialise one, or run it in the panel instead.', offerPanel: true },
			{ because: 'This repository has no commits yet, so there is nothing to make a worktree from. Make a first commit, or run it in the panel instead.', offerPanel: true },
			{ because: 'This repository has submodules, and git calls a second checkout of such a repository experimental. Run this task in the panel instead.', offerPanel: true },
			{ because: 'This workspace is not trusted, and a background task would run its setup and commands unattended. Trust the workspace, or run it in the panel instead.', offerPanel: true },
			{ because: 'Choose a model in the panel first.', offerPanel: false },
			{ because: 'gemini-cli/pro cannot run a background task: it does not report its steps. Pick Claude Code, Codex, a local model or a service connected with an API key.', offerPanel: false },
			{ because: 'Ollama is not answering at http://localhost:11434, so the task cannot start. Start Ollama and try again.', offerPanel: true },
			{ because: 'There are already 10 task worktrees, which is the most nexusAi.tasks.maxWorktrees allows. Keep or discard a finished task first.', offerPanel: true },
			{ because: 'There are already 12 task worktrees, more than the 10 nexusAi.tasks.maxWorktrees allows. Keep or discard a finished task first.', offerPanel: true },
		]);
	});

	test('the first refusal in that order is the one given', () => {
		assert.deepStrictEqual([
			whyNotBackground({ ...FINE, folderOpen: false, gitFound: false, isRepo: false })!.because,
			whyNotBackground({ ...FINE, hasCommit: false, worktrees: 10 })!.because,
			whyNotBackground({ ...FINE, model: 'gemini-cli/pro', modelAnswers: false })!.because,
		], [
			'There is no folder open, so there is nowhere to make a worktree.',
			'This repository has no commits yet, so there is nothing to make a worktree from. Make a first commit, or run it in the panel instead.',
			'gemini-cli/pro cannot run a background task: it does not report its steps. Pick Claude Code, Codex, a local model or a service connected with an API key.',
		]);
	});

	test('Claude Code and Codex run a task themselves, in the task\'s worktree, and are not refused', () => {
		assert.deepStrictEqual([
			whyNotBackground({ ...FINE, model: 'claude-cli/haiku', modelAnswers: false }),
			whyNotBackground({ ...FINE, model: 'codex-cli/gpt-5.6-luna', modelAnswers: false }),
		], [undefined, undefined]);
	});

	test('a service off this machine is not asked whether Ollama answers', () => {
		assert.strictEqual(whyNotBackground({ ...FINE, model: 'anthropic/claude-sonnet-4', modelAnswers: false }), undefined);
	});

	test('the button beside a refusal', () => {
		assert.strictEqual(RUN_IN_PANEL, 'Run in the panel instead');
	});
});

suite('Nexus AI - what a task is asked before it is thrown away, and told afterwards', () => {

	test('discarding names the branch and what was never applied', () => {
		assert.deepStrictEqual([
			discardQuestion(TABLE.done),
			discardQuestion(TABLE.stopped),
			discardQuestion(TABLE.applied),
			discardQuestion(TABLE.failed),
			discardQuestion(TABLE.kept),
			discardQuestion(TABLE.lost),
		], [
			{ message: 'Discard "Fix the tests"?', detail: `Its worktree and the branch ${BRANCH} will be deleted. 2 files changed (+12 -3) were never applied.`, button: 'Discard' },
			{ message: 'Discard "Fix the tests"?', detail: `Its worktree and the branch ${BRANCH} will be deleted. 1 file changed (+1 -0) was never applied.`, button: 'Discard' },
			{ message: 'Discard "Fix the tests"?', detail: `Its worktree and the branch ${BRANCH} will be deleted. The changes you applied to the workspace stay where they are.`, button: 'Discard' },
			{ message: 'Discard "Fix the tests"?', detail: `Its worktree and the branch ${BRANCH} will be deleted.`, button: 'Discard' },
			{ message: `Delete the branch ${BRANCH}?`, detail: 'Its work goes with it.', button: 'Delete Branch' },
			{ message: '', button: 'Forget' },
		]);
	});

	test('the report of a clean Apply', () => {
		assert.deepStrictEqual([
			applyReport({ title: 'Fix the tests', applied: 3, added: 42, removed: 7, refused: [], conflicts: [] }),
			applyReport({ title: 'Fix the tests', applied: 1, added: 3, removed: 0, refused: [], conflicts: [] }),
		], [
			'Applied 3 files (+42 -7) from "Fix the tests" to the workspace, unstaged. One undo in the panel puts them back.',
			'Applied 1 file (+3 -0) from "Fix the tests" to the workspace, unstaged. One undo in the panel puts it back.',
		]);
	});

	test('files left alone are named with their reason, one sentence per reason', () => {
		const unsaved = 'you have unsaved changes in it';
		const uncommitted = 'it has changes in the workspace that are not committed';
		assert.deepStrictEqual([
			applyReport({ title: 'Fix the tests', applied: 1, added: 3, removed: 1, refused: [{ path: 'src/a.ts', because: unsaved }], conflicts: [] }),
			applyReport({ title: 'Fix the tests', applied: 1, added: 3, removed: 1, refused: [{ path: 'src/a.ts', because: unsaved }, { path: 'src/b.ts', because: unsaved }], conflicts: [] }),
			applyReport({ title: 'Fix the tests', applied: 1, added: 3, removed: 1, refused: [{ path: 'src/a.ts', because: unsaved }, { path: 'src/b.ts', because: uncommitted }, { path: 'src/c.ts', because: unsaved }], conflicts: [] }),
		], [
			'Applied 1 file (+3 -1) from "Fix the tests" to the workspace, unstaged. One undo in the panel puts it back. src/a.ts was left alone: you have unsaved changes in it.',
			'Applied 1 file (+3 -1) from "Fix the tests" to the workspace, unstaged. One undo in the panel puts it back. src/a.ts and src/b.ts were left alone, each because you have unsaved changes in it.',
			'Applied 1 file (+3 -1) from "Fix the tests" to the workspace, unstaged. One undo in the panel puts it back. src/a.ts and src/c.ts were left alone, each because you have unsaved changes in it. src/b.ts was left alone: it has changes in the workspace that are not committed.',
		]);
	});

	test('conflict markers are named, one file or several', () => {
		assert.deepStrictEqual([
			applyReport({ title: 'Fix the tests', applied: 2, added: 9, removed: 2, refused: [], conflicts: ['src/b.ts'] }),
			applyReport({ title: 'Fix the tests', applied: 3, added: 9, removed: 2, refused: [], conflicts: ['src/a.ts', 'src/b.ts', 'src/c.ts'] }),
		], [
			'Applied 2 files (+9 -2) from "Fix the tests" to the workspace, unstaged. One undo in the panel puts them back. src/b.ts has conflict markers to resolve.',
			'Applied 3 files (+9 -2) from "Fix the tests" to the workspace, unstaged. One undo in the panel puts them back. src/a.ts, src/b.ts and src/c.ts have conflict markers to resolve.',
		]);
	});

	test('an Apply that wrote nothing says so, and why', () => {
		assert.deepStrictEqual([
			applyReport({ title: 'Fix the tests', applied: 0, added: 0, removed: 0, refused: [{ path: 'src/a.ts', because: 'you have unsaved changes in it' }], conflicts: [] }),
			applyReport({ title: 'Fix the tests', applied: 0, added: 0, removed: 0, refused: [], conflicts: [] }),
		], [
			'Nothing was applied from "Fix the tests". src/a.ts was left alone: you have unsaved changes in it.',
			'Nothing was applied from "Fix the tests". It changed no files.',
		]);
	});

	test('a branch that moved is said first', () => {
		assert.deepStrictEqual([
			applyReport({ title: 'Fix the tests', applied: 2, added: 9, removed: 2, refused: [], conflicts: [], movedCommits: 3 }),
			applyReport({ title: 'Fix the tests', applied: 2, added: 9, removed: 2, refused: [], conflicts: [], movedCommits: 1 }),
			applyReport({ title: 'Fix the tests', applied: 2, added: 9, removed: 2, refused: [], conflicts: [], movedCommits: 0 }),
		], [
			'Your branch moved 3 commits since the task started, so overlaps were merged against the task\'s base. Applied 2 files (+9 -2) from "Fix the tests" to the workspace, unstaged. One undo in the panel puts them back.',
			'Your branch moved 1 commit since the task started, so overlaps were merged against the task\'s base. Applied 2 files (+9 -2) from "Fix the tests" to the workspace, unstaged. One undo in the panel puts them back.',
			'Applied 2 files (+9 -2) from "Fix the tests" to the workspace, unstaged. One undo in the panel puts them back.',
		]);
	});

	test('what a task is told when it is kept, cut off, or lost', () => {
		assert.deepStrictEqual([
			keptSentence(BRANCH),
			interruptedSentence(),
			lostSentence('/work/repo.worktrees/nexus-fix-the-tests-a1b2c3', true),
			lostSentence('/work/repo.worktrees/nexus-fix-the-tests-a1b2c3', false),
		], [
			`Kept as ${BRANCH}. The worktree is gone; check the branch out to see the work.`,
			'The editor was closed while this task ran. What it had done is committed; Review, Apply, Discard or Continue.',
			'The worktree at /work/repo.worktrees/nexus-fix-the-tests-a1b2c3 is no longer on disk. Its branch still has every turn that was committed; check it out to see the work.',
			'The worktree at /work/repo.worktrees/nexus-fix-the-tests-a1b2c3 is no longer on disk. Its branch is gone too, so nothing of it remains.',
		]);
	});

	test('why a follow-up cannot be sent', () => {
		assert.deepStrictEqual(perStatus((_, status) => continueRefusal(status)), {
			queued: 'Stop the task to say something else.',
			waiting: 'Stop the task to say something else.',
			settingUp: 'Stop the task to say something else.',
			running: 'Stop the task to say something else.',
			needsYou: 'Stop the task to say something else.',
			done: undefined,
			failed: undefined,
			stopped: undefined,
			interrupted: undefined,
			applied: undefined,
			kept: 'The worktree was removed when the branch was kept. Check the branch out or start a new task.',
			lost: 'The worktree for this task is gone from disk, so it cannot continue. Start a new task.',
		});
	});
});

suite('Nexus AI - the labels of setting up and committing', () => {

	test('each phase while it runs', () => {
		assert.deepStrictEqual([
			setupLabel('worktree'), setupLabel('carry'), setupLabel('copy', '12'), setupLabel('copy'), setupLabel('link'),
			setupLabel('task', 'install'), setupLabel('task'), setupLabel('setup', 'npm ci'), setupLabel('setup'),
		], [
			'Making a worktree', 'Copying your uncommitted changes', 'Copying 12 gitignored files', 'Copying gitignored files', 'Linking node_modules',
			'Running install', 'Running the worktree task', 'Running setup: npm ci', 'Running setup',
		]);
	});

	test('each phase once it is over', () => {
		assert.deepStrictEqual([
			setupDone({ kind: 'worktree', path: '/work/repo.worktrees/nexus-fix-the-tests-a1b2c3' }),
			setupDone({ kind: 'carry', tracked: 3, untracked: 2 }),
			setupDone({ kind: 'carry', tracked: 1, untracked: 0 }),
			setupDone({ kind: 'carry', tracked: 0, untracked: 0 }),
			setupDone({ kind: 'copy', count: 2, first: ['.env', 'dist/a.js'] }),
			setupDone({ kind: 'copy', count: 5, first: ['.env', 'dist/a.js', 'dist/b.js', 'dist/c.js', 'dist/d.js'] }),
			setupDone({ kind: 'copy', count: 1, first: ['.env'] }),
			setupDone({ kind: 'link' }),
			setupDone({ kind: 'task', name: 'install', exit: 0 }),
			setupDone({ kind: 'task', name: 'install', exit: null }),
			setupDone({ kind: 'setup', command: 'npm ci', exit: 1, seconds: 42 }),
		], [
			'Made a worktree at /work/repo.worktrees/nexus-fix-the-tests-a1b2c3',
			'Carried 3 changed files and 2 untracked files',
			'Carried 1 changed file',
			'Nothing to carry: your files matched HEAD',
			'Copied 2 gitignored files (.env and dist/a.js)',
			'Copied 5 gitignored files (.env, dist/a.js, dist/b.js and 2 more)',
			'Copied 1 gitignored file (.env)',
			'Linked node_modules',
			'Ran install — exit 0',
			'Ran install — exit unknown',
			'Ran setup: npm ci — exit 1 in 42 s',
		]);
	});

	test('the commit after a turn, with and without changes', () => {
		assert.deepStrictEqual([committedLabel(1, BRANCH, TWO_FILES), committedLabel(2, BRANCH, NO_COUNTS)], [
			`Committed turn 1 to ${BRANCH} — +12 -3 in 2 files`,
			`Committed turn 2 to ${BRANCH} — no changes`,
		]);
	});

	test('the review tab names the base', () => {
		assert.strictEqual(reviewTitle('Fix the tests'), 'Nexus AI · what "Fix the tests" changed, against your files as they were when it started');
	});
});

suite('Nexus AI - what is spoken about a task is a sentence, never the thing on screen', () => {

	test('every spoken row, strip and count', () => {
		for (const status of TASK_STATUSES) {
			assertSpoken(spokenOf(TABLE[status], NOW), `${status} row`);
			assertSpoken(stripOf(TABLE[status])!.spoken, `${status} strip`);
		}
		for (const counts of [NO_COUNTS, { files: 1, added: 1, removed: 0 }, { files: 3, added: 42, removed: 7 }, { files: 2, added: 0, removed: 9 }]) {
			assertSpoken(spokenCounts(counts), `counts ${JSON.stringify(counts)}`);
		}
		for (const ms of [0, 12 * S, 3 * MIN, H + 12 * MIN]) {
			assertSpoken(spokenElapsed(ms, true), `live ${ms}`);
			assertSpoken(spokenElapsed(ms, false), `ended ${ms}`);
		}
		assertSpoken(spokenOf(record('running', { busy: { attempt: 2, nextInMs: 4000 }, counts: { files: 4, added: 10, removed: 2 } }), NOW), 'busy row');
		assertSpoken(spokenOf(record('done', { counts: TWO_FILES, applied: APPLIED, endedAt: ENDED }), NOW), 'continued row');
	});
});
