/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import {
	canTransition, hasWorktree, isLive, NO_COUNTS, reconcile, TASK_EVENTS, TASK_STATUSES, TaskRecord, TaskStatus,
	TASKS_KEY, transition, verbsFor, withinWorktreeLimit,
} from '../taskState';

function record(status: TaskStatus, more: Partial<TaskRecord> = {}): TaskRecord {
	return {
		id: 't1', title: 'Fix the tests', conversationId: 'c1',
		repoRoot: '/work/repo', worktreePath: '/work/repo.worktrees/nexus-fix-the-tests-a1b2c3',
		branch: 'nexus/fix-the-tests-a1b2c3', baseHead: 'abc', baseCommit: 'def',
		snapshot: { tracked: 0, untracked: 0 }, status, model: 'qwen2.5-coder:7b',
		createdAt: 10, updatedAt: 10, turns: 0, counts: NO_COUNTS, lastLabel: '',
		...more,
	};
}

/** Every legal move out of a state, as `event→to`, so the whole table reads as twelve lines. */
function movesFrom(status: TaskStatus): string {
	return TASK_EVENTS
		.filter(event => canTransition(status, event))
		.map(event => `${event}→${transition(record(status), event).status}`)
		.join(' ');
}

suite('Nexus AI - where a background task is', () => {

	test('the ledger key, the statuses and the events are what the other slices read', () => {
		assert.deepStrictEqual({ key: TASKS_KEY, statuses: TASK_STATUSES, events: TASK_EVENTS }, {
			key: 'nexusAi.tasks',
			statuses: ['queued', 'waiting', 'settingUp', 'running', 'needsYou', 'done', 'failed', 'stopped', 'interrupted', 'applied', 'kept', 'lost'],
			events: ['queue', 'wait', 'setup', 'run', 'ask', 'answered', 'finish', 'fail', 'stop', 'continue', 'interrupt', 'apply', 'keep', 'lose'],
		});
	});

	test('the whole table, one line per state', () => {
		const table = Object.fromEntries(TASK_STATUSES.map(status => [status, movesFrom(status)]));
		assert.deepStrictEqual(table, {
			queued: 'wait→waiting setup→settingUp run→running stop→stopped interrupt→interrupted lose→lost',
			waiting: 'run→running stop→stopped interrupt→interrupted lose→lost',
			settingUp: 'run→running fail→failed stop→stopped interrupt→interrupted lose→lost',
			running: 'wait→waiting ask→needsYou finish→done fail→failed stop→stopped interrupt→interrupted lose→lost',
			needsYou: 'answered→running stop→stopped interrupt→interrupted lose→lost',
			done: 'continue→queued apply→applied keep→kept lose→lost',
			failed: 'continue→queued apply→applied keep→kept lose→lost',
			stopped: 'continue→queued apply→applied keep→kept lose→lost',
			interrupted: 'continue→queued apply→applied keep→kept lose→lost',
			applied: 'continue→queued apply→applied keep→kept lose→lost',
			kept: '',
			lost: '',
		});
	});

	test('a move that is not in the table changes nothing, and says so', () => {
		const queued = record('queued');
		const kept = record('kept');
		assert.deepStrictEqual([
			transition(queued, 'finish') === queued,
			transition(kept, 'continue') === kept,
			canTransition('queued', 'finish'),
			canTransition('kept', 'continue'),
			canTransition('running', 'queue'),
		], [true, true, false, false, false]);
	});

	test('a question does not outlive the state that asked it', () => {
		const asked = record('needsYou', { question: { kind: 'command', what: 'npm test', because: '', offerAlways: true, askedAt: 5 } });
		assert.deepStrictEqual([
			transition(asked, 'answered', 20),
			transition(asked, 'stop', 20),
		], [
			record('running', { updatedAt: 20 }),
			record('stopped', { updatedAt: 20, endedAt: 20 }),
		]);
	});

	test('what a wait was for goes when the wait ends, and a retry goes when the run does', () => {
		const waiting = record('waiting', { waitingOn: { model: 'qwen2.5-coder:7b', heldBy: 'the panel' } });
		const retrying = record('running', { busy: { attempt: 2, nextInMs: 4000 } });
		assert.deepStrictEqual([
			transition(waiting, 'run', 30),
			transition(retrying, 'finish', 30),
			transition(retrying, 'wait', 30),
		], [
			record('running', { updatedAt: 30 }),
			record('done', { updatedAt: 30, endedAt: 30 }),
			record('waiting', { updatedAt: 30, busy: { attempt: 2, nextInMs: 4000 } }),
		]);
	});

	test('continuing a finished task leaves how it ended behind, and setup starts the clock again', () => {
		const failed = record('failed', { startedAt: 11, endedAt: 12, error: 'boom', outOfSteps: true, stoppedBy: 'steps', turns: 2, counts: { files: 1, added: 2, removed: 3 } });
		const continued = transition(failed, 'continue', 40);
		assert.deepStrictEqual([continued, transition(continued, 'setup', 41)], [
			record('queued', { updatedAt: 40, turns: 2, counts: { files: 1, added: 2, removed: 3 } }),
			record('settingUp', { updatedAt: 41, startedAt: 41, turns: 2, counts: { files: 1, added: 2, removed: 3 } }),
		]);
	});

	test('leaving the queue starts the clock, and a run that resumes after a wait keeps it', () => {
		const waited = record('waiting', { startedAt: 3, waitingOn: { model: 'qwen2.5-coder:7b', heldBy: 'the panel' } });
		assert.deepStrictEqual([
			// A continued task: its worktree is there already, so it goes from the queue to running
			// without setting up, and this is the only move that can stamp its second start.
			transition(record('queued', { startedAt: 3 }), 'run', 41),
			transition(waited, 'run', 41),
			transition(record('settingUp', { startedAt: 3 }), 'run', 41),
		], [
			record('running', { updatedAt: 41, startedAt: 41 }),
			record('running', { updatedAt: 41, startedAt: 3 }),
			record('running', { updatedAt: 41, startedAt: 3 }),
		]);
	});

	test('without a clock the timestamps are left alone', () => {
		assert.deepStrictEqual([
			transition(record('queued', { startedAt: 3 }), 'setup'),
			transition(record('running', { startedAt: 3 }), 'finish'),
		], [
			record('settingUp', { startedAt: 3 }),
			record('done', { startedAt: 3 }),
		]);
	});

	test('keeping or losing a task keeps the end it already had, or gives it one', () => {
		assert.deepStrictEqual([
			transition(record('done', { endedAt: 12 }), 'keep', 50).endedAt,
			transition(record('running'), 'lose', 50).endedAt,
			transition(record('applied', { endedAt: 12 }), 'lose', 50).endedAt,
		], [12, 50, 12]);
	});

	test('what may be offered, state by state, primary first', () => {
		assert.deepStrictEqual(Object.fromEntries(TASK_STATUSES.map(status => [status, verbsFor(status)])), {
			queued: ['stop', 'open', 'openWindow'],
			waiting: ['stop', 'open', 'openWindow'],
			settingUp: ['stop', 'open', 'openWindow'],
			running: ['stop', 'open', 'openWindow'],
			needsYou: ['allow', 'always', 'deny', 'stop', 'open', 'openWindow'],
			done: ['review', 'apply', 'open', 'continue', 'keep', 'discard', 'openWindow'],
			failed: ['review', 'apply', 'open', 'continue', 'keep', 'discard', 'openWindow'],
			stopped: ['review', 'apply', 'open', 'continue', 'keep', 'discard', 'openWindow'],
			interrupted: ['continue', 'review', 'apply', 'open', 'keep', 'discard', 'openWindow'],
			applied: ['review', 'open', 'continue', 'keep', 'discard', 'openWindow'],
			kept: ['discard', 'forget', 'open'],
			lost: ['discard', 'forget', 'open'],
		});
	});

	test('which states are live, and which still own a folder', () => {
		assert.deepStrictEqual(Object.fromEntries(TASK_STATUSES.map(status => [status, `${isLive(status) ? 'live' : 'still'} ${hasWorktree(status) ? 'folder' : 'none'}`])), {
			queued: 'live folder',
			waiting: 'live folder',
			settingUp: 'live folder',
			running: 'live folder',
			needsYou: 'live folder',
			done: 'still folder',
			failed: 'still folder',
			stopped: 'still folder',
			interrupted: 'still folder',
			applied: 'still folder',
			kept: 'still none',
			lost: 'still none',
		});
	});

	test('after a restart, what was live was interrupted and what has no folder is lost', () => {
		const gone = new Set(['/gone']);
		const ledger = TASK_STATUSES.flatMap(status => [
			record(status, { id: `${status}-here` }),
			record(status, { id: `${status}-gone`, worktreePath: '/gone' }),
		]);
		const after = reconcile(ledger, path => !gone.has(path), 99);
		assert.deepStrictEqual(Object.fromEntries(after.map(one => [one.id, one.status])), {
			'queued-here': 'interrupted', 'queued-gone': 'lost',
			'waiting-here': 'interrupted', 'waiting-gone': 'lost',
			'settingUp-here': 'interrupted', 'settingUp-gone': 'lost',
			'running-here': 'interrupted', 'running-gone': 'lost',
			'needsYou-here': 'interrupted', 'needsYou-gone': 'lost',
			'done-here': 'done', 'done-gone': 'lost',
			'failed-here': 'failed', 'failed-gone': 'lost',
			'stopped-here': 'stopped', 'stopped-gone': 'lost',
			'interrupted-here': 'interrupted', 'interrupted-gone': 'lost',
			'applied-here': 'applied', 'applied-gone': 'lost',
			'kept-here': 'kept', 'kept-gone': 'kept',
			'lost-here': 'lost', 'lost-gone': 'lost',
		});
	});

	test('a record the restart leaves alone is the same record, and one it changes keeps the rest and is given the end it never wrote down', () => {
		const done = record('done', { endedAt: 12 });
		const asked = record('needsYou', { startedAt: 11, question: { kind: 'change', what: 'src/a.ts', because: '', offerAlways: false, askedAt: 12 } });
		const running = record('running', { startedAt: 11, worktreePath: '/gone' });
		const [same, changed, lost] = reconcile([done, asked, running], path => path !== '/gone', 99);
		assert.deepStrictEqual([same === done, changed, lost], [
			true,
			record('interrupted', { startedAt: 11, updatedAt: 99, endedAt: 99 }),
			// Interrupted and then lost in the same pass: the end it was given is kept.
			record('lost', { startedAt: 11, updatedAt: 99, endedAt: 99, worktreePath: '/gone' }),
		]);
	});

	test('the worktree limit counts folders, not records', () => {
		const ten = TASK_STATUSES.map(status => record(status, { id: status }));
		assert.deepStrictEqual([
			withinWorktreeLimit(ten, 10),
			withinWorktreeLimit(ten, 11),
			withinWorktreeLimit([], 1),
			withinWorktreeLimit([record('kept'), record('lost')], 1),
			withinWorktreeLimit([record('queued')], 1),
		], [false, true, true, true, false]);
	});

	test('the table never invents a state', () => {
		const reached = new Set<string>();
		for (const status of TASK_STATUSES) {
			for (const event of TASK_EVENTS) {
				reached.add(transition(record(status), event).status);
			}
		}
		assert.deepStrictEqual([...reached].every(one => TASK_STATUSES.includes(one as TaskStatus)), true);
	});
});
