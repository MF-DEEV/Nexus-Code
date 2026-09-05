/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { TurnSummary } from '../checkpoints';
import { UndoFile, describeChanges, describePending, describeSession, describeUndo, filesLabel } from '../changes';

function summary(files: number, added: number, removed: number): TurnSummary {
	return {
		files: Array.from({ length: files }, (_, at) => ({ path: `src/file${at}.ts`, added: 0, removed: 0 })),
		added,
		removed,
	};
}

suite('Nexus AI - saying what a turn did to the files', () => {

	test('an answer that changed nothing gets no row at all', () => {
		assert.strictEqual(describeChanges(summary(0, 0, 0), 'open'), undefined);
	});

	test('one file is one file', () => {
		assert.deepStrictEqual([filesLabel(1), filesLabel(0), filesLabel(4)], ['1 file', '0 files', '4 files']);
	});

	test('a count of nothing is not drawn as a zero', () => {
		const said = describeChanges(summary(1, 5, 0), 'open')!;
		assert.deepStrictEqual([said.added, said.removed], ['+5', '']);
	});

	test('the whole row, for an answer nothing has happened to since', () => {
		assert.deepStrictEqual(describeChanges(summary(3, 42, 7), 'open'), {
			state: 'open',
			said: '3 files',
			added: '+42',
			removed: '-7',
			spoken: '3 files changed, 42 lines added, 7 lines removed.',
			why: '',
			review: 'Review',
			undo: 'Undo',
			redo: '',
		});
	});

	test('where one file is already spoken for, the button says so and names it', () => {
		const said = describeChanges(summary(3, 42, 7), 'partial', ['src/checkout.ts'])!;
		assert.deepStrictEqual([said.undo, said.why], ['Undo the rest', 'src/checkout.ts has changed since, so it was left alone.']);
	});

	test('two held files are both named, and more than two are counted', () => {
		assert.deepStrictEqual(
			[
				describeChanges(summary(3, 1, 1), 'partial', ['a.ts', 'b.ts'])!.why,
				describeChanges(summary(4, 1, 1), 'partial', ['a.ts', 'b.ts', 'c.ts', 'd.ts'])!.why,
			],
			[
				'a.ts and b.ts have changed since, so they were left alone.',
				'a.ts, b.ts and 2 more have changed since, so they were left alone.',
			]);
	});

	test('only the last answer that changed anything offers Undo', () => {
		assert.strictEqual(describeChanges(summary(2, 1, 1), 'open', [], false, false)!.undo, '');
	});

	test('an answer already put back offers only the way forward again', () => {
		const said = describeChanges(summary(3, 42, 7), 'undone', [], true)!;
		assert.deepStrictEqual([said.said, said.review, said.undo, said.redo], ['Undone', '', '', 'Redo']);
	});

	test('and offers nothing where no way forward was kept', () => {
		const said = describeChanges(summary(3, 42, 7), 'undone')!;
		assert.deepStrictEqual([said.said, said.redo], ['Undone', '']);
	});

	test('an answer nothing can be done about offers nothing, and says why', () => {
		const said = describeChanges(summary(2, 1, 1), 'stale', ['a.ts'])!;
		assert.deepStrictEqual([said.said, said.review, said.undo, said.redo], ['Cannot be undone now', '', '', '']);
	});

	test('what is spoken is a sentence, never the thing on screen', () => {
		for (const state of ['open', 'partial', 'undone', 'stale'] as const) {
			const said = describeChanges(summary(2, 3, 4), state, ['a.ts'])!;
			assert.ok(!/[+·]/.test(said.spoken), `${state} spoke punctuation: ${said.spoken}`);
			assert.ok(!said.spoken.includes(' -'), `${state} spoke a minus: ${said.spoken}`);
		}
	});

	test('a conversation that has done nothing has no line about it', () => {
		assert.strictEqual(describeSession([], 0, 0), undefined);
	});

	test('the whole conversation in one line', () => {
		const session = describeSession([
			{ path: 'src/a.ts', added: 4, removed: 2 },
			{ path: 'src/new.ts', added: 9, removed: 0, created: true },
		], 13, 2)!;
		assert.deepStrictEqual(
			[session.said, session.added, session.removed, session.spoken],
			['2 files', '+13', '-2', '2 files changed, 13 lines added, 2 lines removed.']);
	});
});

suite('Nexus AI - the changes waiting to be answered', () => {

	test('nothing waiting is no bar at all, not a bar saying zero', () => {
		assert.strictEqual(describePending([]), undefined);
	});

	test('the whole bar', () => {
		const bar = describePending([
			{ path: 'src/checkout.ts', added: 12, removed: 3 },
			{ path: 'src/new.ts', added: 9, removed: 0, created: true },
		])!;
		assert.deepStrictEqual(
			[bar.said, bar.accept, bar.reject, bar.spoken, bar.files.map(one => [one.name, one.where, one.added, one.removed, one.created])],
			[
				'2 files with changes',
				'Accept all',
				'Reject all',
				'2 files changed, 21 lines added, 3 lines removed. Waiting to be accepted or rejected.',
				[['checkout.ts', 'src', '+12', '-3', false], ['new.ts', 'src', '+9', '', true]],
			]);
	});

	test('two changes to one file are one row, added up', () => {
		const bar = describePending([
			{ path: 'src/a.ts', added: 3, removed: 1 },
			{ path: 'src/a.ts', added: 2, removed: 4 },
		])!;
		assert.deepStrictEqual([bar.said, bar.files.length, bar.files[0].added, bar.files[0].removed], ['1 file with changes', 1, '+5', '-5']);
	});

	test('a file at the root has no folder to draw', () => {
		assert.strictEqual(describePending([{ path: 'README.md', added: 1, removed: 0 }])!.files[0].where, '');
	});

	test('what is spoken is a sentence, never the thing on screen', () => {
		const bar = describePending([{ path: 'src/a.ts', added: 3, removed: 4 }])!;
		for (const said of [bar.spoken, bar.files[0].spoken]) {
			assert.ok(!/[+·]/.test(said), `spoke punctuation: ${said}`);
			assert.ok(!said.includes(' -'), `spoke a minus: ${said}`);
		}
	});
});

suite('Nexus AI - asking before putting a turn back', () => {

	function file(action: UndoFile['action'], what: string): UndoFile {
		return { path: 'src/a.ts', name: 'a.ts', where: 'src', action, what, added: '+1', removed: '-1', canDiff: action === 'restore', spoken: 'a.ts.' };
	}

	test('nothing that could be done means nothing to confirm', () => {
		const asked = describeUndo([file('held', 'it has changed since')]);
		assert.deepStrictEqual(
			[asked.canConfirm, asked.said],
			[false, 'There is nothing left to put back:']);
	});

	test('nothing kept at all says that, rather than that everything has changed', () => {
		assert.deepStrictEqual([describeUndo([]).canConfirm, describeUndo([]).said], [false, 'Nothing was kept for this message.']);
	});

	test('one file that can be put back is enough to offer it', () => {
		const asked = describeUndo([file('restore', 'Restore'), file('held', 'it has changed since')]);
		assert.deepStrictEqual(
			[asked.title, asked.confirm, asked.cancel, asked.canConfirm, asked.said],
			['Undo these changes?', 'Undo', 'Cancel', true, 'Putting these changes back will make the following changes:']);
	});
});
