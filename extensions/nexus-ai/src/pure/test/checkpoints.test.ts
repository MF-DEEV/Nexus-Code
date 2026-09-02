/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import {
	Checkpoint, Collapsed, CurrentFile, LEDGER_FORMAT, Ledger, collapse, countChange, fromCheckpoint,
	inConversation, isEmpty, keyOf, ledgerFrom, newCheckpoint, omissionFor, planRestore, prune,
	reachable, stillChanged, summarise, turnsIn, withAfter, withFirstTouch, withRenamed, withUndone,
} from '../checkpoints';

const ROOT = 'file:///work/thing';

function ledger(...checkpoints: Checkpoint[]): Ledger {
	return { version: LEDGER_FORMAT, root: ROOT, checkpoints };
}

function checkpoint(turn: string, files: Checkpoint['files'], conversation = 'c1', takenAt = 1): Checkpoint {
	return { turn, conversation, title: turn, takenAt, files };
}

/** What a restore would do, said in one line per file so a case reads as one assertion. */
function plan(wanted: readonly Collapsed[], now: readonly CurrentFile[]): string[] {
	return planRestore(wanted, now).map(verdict => verdict.kind === 'leave'
		? `${verdict.path}: ${verdict.state} - ${verdict.because}`
		: `${verdict.path}: ${verdict.kind}`);
}

function collapsed(one: Partial<Collapsed> & { path: string }): Collapsed {
	return { added: 0, removed: 0, ...one };
}

suite('Nexus AI - what was there before a turn', () => {

	test('a path is named one way however it was written', () => {
		assert.deepStrictEqual(
			['src/a.ts', './src/a.ts', '.\\src\\a.ts', 'src//a.ts', '/src/a.ts'].map(keyOf),
			['src/a.ts', 'src/a.ts', 'src/a.ts', 'src/a.ts', 'src/a.ts']);
	});

	test('a copy is kept of the first touch and no other', () => {
		let held = newCheckpoint('c1', 't1', 'do a thing', 5);
		held = withFirstTouch(held, { path: 'src/a.ts', before: 'h1' });
		held = withFirstTouch(held, { path: 'src/a.ts', before: 'h2' });
		assert.deepStrictEqual(held.files, [{ path: 'src/a.ts', before: 'h1' }]);
	});

	test('a file the turn made is kept as one to remove, not one to write', () => {
		const held = withFirstTouch(newCheckpoint('c1', 't1', 'x', 5), { path: 'src/new.ts', created: true });
		assert.deepStrictEqual(held.files, [{ path: 'src/new.ts', created: true }]);
	});

	test('what the turn left is recorded, and the second recording wins', () => {
		let held = withFirstTouch(newCheckpoint('c1', 't1', 'x', 5), { path: 'src/a.ts', before: 'h1' });
		held = withAfter(held, 'src/a.ts', 'h2', { added: 3, removed: 1 });
		held = withAfter(held, 'src/a.ts', 'h3', { added: 4, removed: 1 });
		assert.deepStrictEqual(held.files, [{ path: 'src/a.ts', before: 'h1', after: 'h3', added: 4, removed: 1 }]);
	});

	test('a change the turn took back leaves the checkpoint entirely', () => {
		let held = withFirstTouch(newCheckpoint('c1', 't1', 'x', 5), { path: 'src/a.ts', before: 'h1' });
		held = withUndone(held, 'src/a.ts');
		assert.strictEqual(isEmpty(held), true);
	});

	test('a file too large, and one that is not text, are said to have no copy', () => {
		assert.deepStrictEqual(
			[omissionFor('short', 5, 10), omissionFor('short', 40, 10), omissionFor('a\u0000b', 3, 10)],
			[undefined, 'tooLarge', 'notText']);
	});

	test('what a change did, counted from both ends inwards', () => {
		assert.deepStrictEqual(countChange('a\nb\nc', 'a\nB\nC\nc'), { removed: 1, added: 2 });
		assert.deepStrictEqual(countChange('a\nb\nc', 'a\nb\nc'), { removed: 0, added: 0 });
		assert.deepStrictEqual(countChange(undefined, 'a\nb'), { removed: 0, added: 2 });
		assert.deepStrictEqual(countChange('a\nb', undefined), { removed: 2, added: 0 });
	});
});

suite('Nexus AI - a run of checkpoints read as one', () => {

	test('the earliest copy and the latest thing known about each file', () => {
		const one = checkpoint('t1', [{ path: 'src/a.ts', before: 'h1', after: 'h2', added: 2, removed: 1 }]);
		const two = checkpoint('t2', [
			{ path: 'src/a.ts', before: 'h2', after: 'h3', added: 1, removed: 0 },
			{ path: 'src/b.ts', before: 'k1', after: 'k2', added: 5, removed: 5 },
		]);
		assert.deepStrictEqual(collapse([one, two]), [
			{ path: 'src/a.ts', before: 'h1', after: 'h3', created: undefined, wiped: undefined, omitted: undefined, added: 3, removed: 1 },
			{ path: 'src/b.ts', before: 'k1', after: 'k2', created: undefined, wiped: undefined, omitted: undefined, added: 5, removed: 5 },
		]);
	});

	test('a later turn that changed nothing does not erase what the earlier one left', () => {
		const one = checkpoint('t1', [{ path: 'src/a.ts', before: 'h1', after: 'h2' }]);
		const two = checkpoint('t2', [{ path: 'src/a.ts', before: 'h2' }]);
		assert.strictEqual(collapse([one, two])[0].after, 'h2');
	});

	test('a file made in one turn and edited in the next is still one to remove', () => {
		const one = checkpoint('t1', [{ path: 'src/new.ts', created: true, after: 'h1' }]);
		const two = checkpoint('t2', [{ path: 'src/new.ts', before: 'h1', after: 'h2' }]);
		assert.deepStrictEqual(
			[collapse([one, two])[0].created, collapse([one, two])[0].after],
			[true, 'h2']);
	});

	test('what a run amounts to, for the row on the answer', () => {
		const one = checkpoint('t1', [
			{ path: 'src/a.ts', before: 'h1', after: 'h2', added: 4, removed: 2 },
			{ path: 'src/new.ts', created: true, after: 'k1', added: 9, removed: 0 },
		]);
		assert.deepStrictEqual(summarise(collapse([one])), {
			files: [
				{ path: 'src/a.ts', added: 4, removed: 2 },
				{ path: 'src/new.ts', added: 9, removed: 0, created: true },
			],
			added: 13,
			removed: 2,
		});
	});

	test('a checkpoint and everything after it, and nothing at all for a turn nobody knows', () => {
		const held = ledger(checkpoint('t1', []), checkpoint('t2', []), checkpoint('t3', []));
		assert.deepStrictEqual(fromCheckpoint(held, 'c1', 't2').map(one => one.turn), ['t2', 't3']);
		assert.deepStrictEqual(fromCheckpoint(held, 'c1', 'nope'), []);
	});

	test('a way back is not a question, and is not counted as one', () => {
		const held = ledger(
			checkpoint('t1', [{ path: 'a', before: 'h1', after: 'h2', added: 1, removed: 1 }]),
			{ turn: 'u1', conversation: 'c1', title: 'undo', takenAt: 2, undoes: 't1', files: [{ path: 'a', before: 'h2', after: 'h1', added: 1, removed: 1 }] });
		assert.deepStrictEqual(
			[turnsIn(held, 'c1').map(one => one.turn), summarise(collapse(turnsIn(held, 'c1'))).added],
			[['t1'], 1]);
	});

	test('going back walks the questions after it, never the ways back taken since', () => {
		const held = ledger(
			checkpoint('t1', [{ path: 'a', before: 'h1' }]),
			{ turn: 'u1', conversation: 'c1', title: 'undo', takenAt: 2, undoes: 't1', files: [{ path: 'a', before: 'h2' }] },
			checkpoint('t2', [{ path: 'b', before: 'k1' }], 'c1', 3));
		assert.deepStrictEqual(fromCheckpoint(held, 'c1', 't1').map(one => one.turn), ['t1', 't2']);
		// Named on purpose, though: that is exactly what Redo does.
		assert.deepStrictEqual(fromCheckpoint(held, 'c1', 'u1').map(one => one.turn), ['u1', 't2']);
	});

	test('another conversation is another conversation', () => {
		const held = ledger(checkpoint('t1', [], 'c1'), checkpoint('t2', [], 'c2'));
		assert.deepStrictEqual(inConversation(held, 'c2').map(one => one.turn), ['t2']);
		assert.deepStrictEqual(fromCheckpoint(held, 'c2', 't1'), []);
	});
});

suite('Nexus AI - what putting a turn back would do to each file', () => {

	test('a file left exactly as the turn left it goes back', () => {
		assert.deepStrictEqual(
			plan([collapsed({ path: 'src/a.ts', before: 'h1', after: 'h2' })], [{ path: 'src/a.ts', hash: 'h2', kept: true }]),
			['src/a.ts: write']);
	});

	test('a file somebody has typed in since is left alone and said to have been', () => {
		assert.deepStrictEqual(
			plan([collapsed({ path: 'src/a.ts', before: 'h1', after: 'h2' })], [{ path: 'src/a.ts', hash: 'mine', kept: true }]),
			['src/a.ts: held - you edited this file after the change, so it was left alone']);
	});

	test('a file already back where it started is nothing to do', () => {
		assert.deepStrictEqual(
			plan([collapsed({ path: 'src/a.ts', before: 'h1', after: 'h2' })], [{ path: 'src/a.ts', hash: 'h1', kept: true }]),
			['src/a.ts: skipped - it is already as it was']);
	});

	test('a file nothing is known about is left alone rather than guessed at', () => {
		assert.deepStrictEqual(
			plan([collapsed({ path: 'src/a.ts', before: 'h1' })], [{ path: 'src/a.ts', hash: 'h9', kept: true }]),
			['src/a.ts: held - nothing is known about what this turn left here, so it was left alone']);
	});

	test('a file gone from the disk is not brought back', () => {
		assert.deepStrictEqual(
			plan([collapsed({ path: 'src/a.ts', before: 'h1', after: 'h2' })], [{ path: 'src/a.ts', kept: true }]),
			['src/a.ts: held - that file is not there any more, so it was left alone']);
	});

	test('a file the turn made, still as it made it, is removed', () => {
		assert.deepStrictEqual(
			plan([collapsed({ path: 'src/new.ts', created: true, after: 'h1' })], [{ path: 'src/new.ts', hash: 'h1', kept: true }]),
			['src/new.ts: remove']);
	});

	test('a file the turn made and somebody has since written in stays', () => {
		assert.deepStrictEqual(
			plan([collapsed({ path: 'src/new.ts', created: true, after: 'h1' })], [{ path: 'src/new.ts', hash: 'mine', kept: true }]),
			['src/new.ts: held - you edited this file after the change, so it was left alone']);
	});

	test('a file the turn made and somebody has since deleted is nothing to do', () => {
		assert.deepStrictEqual(
			plan([collapsed({ path: 'src/new.ts', created: true, after: 'h1' })], [{ path: 'src/new.ts', kept: true }]),
			['src/new.ts: skipped - that file is already gone']);
	});

	test('a file this turn took away is written again, which is what redo is', () => {
		assert.deepStrictEqual(
			plan([collapsed({ path: 'src/new.ts', before: 'h1', wiped: true })], [{ path: 'src/new.ts', kept: true }]),
			['src/new.ts: write']);
	});

	test('a file this turn took away and somebody has since made again is theirs', () => {
		assert.deepStrictEqual(
			plan([collapsed({ path: 'src/new.ts', before: 'h1', wiped: true })], [{ path: 'src/new.ts', hash: 'mine', kept: true }]),
			['src/new.ts: held - you edited this file after the change, so it was left alone']);
	});

	test('a copy that is no longer in the store is a failure, not an empty file', () => {
		assert.deepStrictEqual(
			plan([collapsed({ path: 'src/a.ts', before: 'h1', after: 'h2' })], [{ path: 'src/a.ts', hash: 'h2', kept: false }]),
			['src/a.ts: failed - the copy kept of this file is gone']);
	});

	test('a file no copy was ever kept of says so in its own words', () => {
		assert.deepStrictEqual(
			plan([collapsed({ path: 'big.bin', omitted: 'tooLarge' })], [{ path: 'big.bin', hash: 'h2', kept: true }]),
			['big.bin: skipped - it was too large to keep a copy of']);
	});

	test('a file that could not be looked at is a failure of ours', () => {
		assert.deepStrictEqual(
			plan([collapsed({ path: 'src/a.ts', before: 'h1', after: 'h2' })], []),
			['src/a.ts: failed - that file could not be looked at']);
	});
});

suite('Nexus AI - what is still changed', () => {

	test('a file put back is no longer changed, and the one beside it still is', () => {
		const wanted = [
			collapsed({ path: 'a.ts', before: 'h1', after: 'h2' }),
			collapsed({ path: 'b.ts', before: 'k1', after: 'k2' }),
		];
		assert.deepStrictEqual(
			stillChanged(wanted, [{ path: 'a.ts', hash: 'h1', kept: true }, { path: 'b.ts', hash: 'k2', kept: true }]).map(one => one.path),
			['b.ts']);
	});

	test('everything put back leaves nothing to say', () => {
		const wanted = [collapsed({ path: 'a.ts', before: 'h1', after: 'h2' }), collapsed({ path: 'new.ts', created: true, after: 'k1' })];
		assert.deepStrictEqual(
			stillChanged(wanted, [{ path: 'a.ts', hash: 'h1', kept: true }, { path: 'new.ts', kept: true }]),
			[]);
	});

	test('a file nobody could keep a copy of goes on being counted', () => {
		assert.deepStrictEqual(
			stillChanged([collapsed({ path: 'big.bin', omitted: 'tooLarge' })], [{ path: 'big.bin', hash: 'h9', kept: true }]).map(one => one.path),
			['big.bin']);
	});
});

suite('Nexus AI - the ledger on disk', () => {

	test('a file that has moved is followed rather than held back', () => {
		const moved = withRenamed(ledger(checkpoint('t1', [{ path: 'src/a.ts', before: 'h1' }, { path: 'src/b.ts', before: 'k1' }])), 'src/a.ts', 'lib/a.ts');
		assert.deepStrictEqual(moved.checkpoints[0].files.map(file => file.path), ['lib/a.ts', 'src/b.ts']);
	});

	test('every copy the ledger still refers to', () => {
		const held = ledger(checkpoint('t1', [{ path: 'src/a.ts', before: 'h1', after: 'h2' }, { path: 'src/b.ts', created: true, after: 'k1' }]));
		assert.deepStrictEqual([...reachable(held)].sort(), ['h1', 'h2', 'k1']);
	});

	test('the oldest conversations go first, and their copies with them', () => {
		const old = checkpoint('t1', [{ path: 'a', before: 'h1' }], 'old', 1);
		const recent = checkpoint('t2', [{ path: 'b', before: 'h2' }], 'recent', 9);
		const { ledger: after, drop } = prune(ledger(old, recent), { conversations: 1, perConversation: 40, bytes: 1e9 });
		assert.deepStrictEqual([after.checkpoints.map(one => one.conversation), drop], [['recent'], ['h1']]);
	});

	test('a conversation is cut from its start, never from its middle', () => {
		const held = ledger(
			checkpoint('t1', [{ path: 'a', before: 'h1' }], 'c1', 1),
			checkpoint('t2', [{ path: 'a', before: 'h2' }], 'c1', 2),
			checkpoint('t3', [{ path: 'a', before: 'h3' }], 'c1', 3));
		const { ledger: after } = prune(held, { conversations: 30, perConversation: 2, bytes: 1e9 });
		assert.deepStrictEqual(after.checkpoints.map(one => one.turn), ['t2', 't3']);
	});

	test('past the budget, the oldest checkpoint goes', () => {
		const held = ledger(
			checkpoint('t1', [{ path: 'a', before: 'h1', bytes: 100 }], 'c1', 1),
			checkpoint('t2', [{ path: 'b', before: 'h2', bytes: 100 }], 'c1', 2));
		const { ledger: after } = prune(held, { conversations: 30, perConversation: 40, bytes: 150 });
		assert.deepStrictEqual(after.checkpoints.map(one => one.turn), ['t2']);
	});

	test('a ledger written out and read back is the same ledger', () => {
		const held = ledger(
			checkpoint('t1', [{ path: 'src/a.ts', before: 'h1', after: 'h2', added: 3, removed: 1, bytes: 12 }]),
			{ turn: 'u1', conversation: 'c1', title: 'undo', takenAt: 7, files: [], undoes: 't1' });
		assert.deepStrictEqual(ledgerFrom(JSON.parse(JSON.stringify(held)), ROOT), held);
	});

	test('a ledger from another format, or another folder, is not read at all', () => {
		const held = ledger(checkpoint('t1', [{ path: 'a', before: 'h1' }]));
		assert.deepStrictEqual(
			[ledgerFrom({ ...held, version: 99 }, ROOT).checkpoints, ledgerFrom(held, 'file:///somewhere/else').checkpoints, ledgerFrom(undefined, ROOT).checkpoints],
			[[], [], []]);
	});
});
