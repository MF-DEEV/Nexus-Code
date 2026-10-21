/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import type { Turn } from '../../../turn';
import { detailOf, filesOf, MOST_DETAIL, spendLine } from '../detail';
import { NO_COUNTS, TaskRecord, TaskStatus } from '../taskState';

const STARTED = new Date(2026, 9, 21, 14, 12).getTime();

function record(status: TaskStatus, more: Partial<TaskRecord> = {}): TaskRecord {
	return {
		id: 't1', title: 'Fix the tests', conversationId: 'c1',
		repoRoot: '/work/repo', worktreePath: '/work/repo.worktrees/nexus-fix-the-tests-a1b2c3',
		branch: 'nexus/fix-the-tests-a1b2c3', baseHead: 'abc', baseCommit: 'def',
		snapshot: { tracked: 0, untracked: 0 }, status, model: 'qwen2.5-coder:7b',
		createdAt: STARTED, updatedAt: STARTED, startedAt: STARTED, turns: 1, counts: NO_COUNTS, lastLabel: '',
		...more,
	};
}

function question(id: string, text: string): Turn {
	return { role: 'user', id, text };
}

function answer(of: string, more: Partial<Turn> = {}): Turn {
	return { role: 'assistant', text: '', of, model: 'qwen2.5-coder:7b', ...more };
}

const NO_FILES = { names: [], counts: [], rev: 1, worktree: '~/repo.worktrees/nexus-fix' };

suite('Nexus AI - a task read in full beside the list', () => {

	test('each question with its answer, its steps keyed by turn and place, and the answer still being written', () => {
		const detail = detailOf({
			...NO_FILES,
			record: record('running'),
			turns: [
				question('q1', 'Fix the tests'),
				answer('q1', {
					text: 'Reading the failing test',
					steps: [
						{ kind: 'tool', label: 'Ran npm test', detail: 'FAIL src/a.test.ts', ms: 1200, state: 'done' },
						{ kind: 'answer', label: 'Writing the answer', state: 'running' },
					],
				}),
			],
		});

		assert.deepStrictEqual(detail.turns, [{
			id: 'q1',
			asked: 'Fix the tests',
			text: 'Reading the failing test',
			done: false,
			error: '',
			steps: [
				{ key: 'q1:0', kind: 'tool', label: 'Ran npm test', detail: 'FAIL src/a.test.ts', ms: 1200, state: 'done' },
				{ key: 'q1:1', kind: 'answer', label: 'Writing the answer', detail: '', ms: 0, state: 'running' },
			],
			tests: '',
			testsTone: '',
			usage: '',
		}]);
	});

	test('only the last turns are sent in full, and the rest are counted', () => {
		const turns: Turn[] = [];
		for (let i = 1; i <= 5; i++) {
			turns.push(question(`q${i}`, `Question ${i}`), answer(`q${i}`, { text: `Answer ${i}` }));
		}
		const detail = detailOf({ ...NO_FILES, record: record('done'), turns });

		assert.deepStrictEqual({
			asked: detail.turns.map(one => one.asked),
			earlier: detail.earlier,
			// A finished task has no turn still being written.
			done: detail.turns.map(one => one.done),
		}, {
			asked: ['Question 3', 'Question 4', 'Question 5'],
			earlier: '2 earlier turns',
			done: [true, true, true],
		});
	});

	test('a question still waiting for its answer is drawn on its own, and a step\'s detail is cut', () => {
		const long = 'x'.repeat(MOST_DETAIL + 50);
		const detail = detailOf({
			...NO_FILES,
			record: record('running'),
			turns: [
				question('q1', 'First'),
				answer('q1', { steps: [{ kind: 'tool', label: 'Ran it', detail: long, state: 'done' }] }),
				question('q2', 'Second'),
			],
		});

		assert.deepStrictEqual({
			asked: detail.turns.map(one => [one.asked, one.steps.length, one.done]),
			cut: detail.turns[0].steps[0].detail.length,
		}, {
			asked: [['First', 1, true], ['Second', 0, false]],
			cut: MOST_DETAIL + 1,
		});
	});

	test('the files, each with what git says about it', () => {
		assert.deepStrictEqual(filesOf(
			[{ path: 'src/a.ts', kind: 'M' }, { path: 'src/new.ts', kind: 'A' }, { path: 'logo.png', kind: 'A' }, { path: 'old.ts', kind: 'D' }],
			[{ path: 'src/a.ts', added: 12, removed: 3, binary: false }, { path: 'src/new.ts', added: 30, removed: 0, binary: false }, { path: 'logo.png', added: 0, removed: 0, binary: true }],
		), [
			{ path: 'src/a.ts', kind: 'M', added: '+12', removed: '-3' },
			{ path: 'src/new.ts', kind: 'A', added: '+30', removed: '' },
			// Git will not count lines in a picture; nothing is drawn rather than a zero.
			{ path: 'logo.png', kind: 'A', added: '', removed: '' },
			// Listed by name and not counted: drawn with what is known.
			{ path: 'old.ts', kind: 'D', added: '', removed: '' },
		]);
	});

	test('what it is asking, why it failed, where it works, and the base it started from', () => {
		const asking = detailOf({ ...NO_FILES, turns: [], record: record('needsYou', { question: { kind: 'command', what: 'npm test', because: 'x', offerAlways: true, askedAt: STARTED } }) });
		const failed = detailOf({ ...NO_FILES, turns: [], record: record('failed', { error: 'Ollama stayed busy for 10 minutes', snapshot: { tracked: 2, untracked: 1 } }) });
		const running = detailOf({ ...NO_FILES, turns: [], record: record('running', { error: 'left over from before' }) });

		assert.deepStrictEqual({
			asking: [asking.asking, asking.error, asking.base, asking.filesTitle],
			failed: [failed.asking, failed.error, failed.base],
			// An error is said only for a task that failed.
			running: running.error,
			worktree: running.worktree,
		}, {
			asking: ['run npm test', '', 'Started from your last commit at 14:12', 'No files changed yet'],
			failed: ['', 'Ollama stayed busy for 10 minutes', 'Started from your files as they were at 14:12, 3 files not yet committed included'],
			running: '',
			worktree: '~/repo.worktrees/nexus-fix',
		});
	});

	test('what the task cost, the panel\'s way, for each turn and for the whole', () => {
		const usage = { requests: 1, counted: 1, promptTokens: 1200, replyTokens: 300 };
		const detail = detailOf({
			...NO_FILES,
			record: record('done'),
			turns: [question('q1', 'Fix it'), answer('q1', { stats: usage }), question('q2', 'Again'), answer('q2', { stats: usage })],
		});

		const once = detailOf({ ...NO_FILES, record: record('done'), turns: [question('q1', 'Fix it'), answer('q1', { stats: usage })] });
		// Continued on another model: no single price fits the sum, so there is no whole line.
		const mixed = detailOf({ ...NO_FILES, record: record('done', { model: 'qwen2.5-coder:7b' }), turns: [question('q1', 'Fix it'), answer('q1', { stats: usage, model: 'anthropic/claude-sonnet-4' }), question('q2', 'Again'), answer('q2', { stats: usage })] });

		assert.deepStrictEqual({
			turn: detail.turns[0].usage,
			whole: detail.usage,
			// With one turn its own line already says it.
			once: once.usage,
			mixed: mixed.usage,
			nothing: spendLine('', usage),
		}, {
			turn: spendLine('qwen2.5-coder:7b', usage),
			whole: spendLine('qwen2.5-coder:7b', { requests: 2, counted: 2, promptTokens: 2400, replyTokens: 600 }),
			once: '',
			mixed: '',
			nothing: '',
		});
	});
});
