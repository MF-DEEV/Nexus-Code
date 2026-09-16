/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import {
	AcceptanceWindow, Candidate, NextEditCache, applyPattern, cacheKeyOf, candidatesFor, changedSpan,
	isWorthJumping, patternOf, rankCandidates, relocate,
} from '../nextEdit';

const LIMITS = { maxCandidates: 20, shortName: 6, shortNameCandidates: 2, minLength: 3 };

function lines(text: string): string[] {
	return text.split('\n');
}

suite('Nexus AI - where the next change goes', () => {

	// --- what the change was -------------------------------------------------------------------

	/**
	 * The case the whole feature is named after, and the reason the unit here is a burst rather
	 * than a keystroke: typed out, this rename is a dozen change events, and the first of them
	 * turns `total` into `otal`. Only the two ends of the burst read as a rename.
	 */
	test('a name replaced by another is read as a rename, however it was typed', () => {
		const before = lines('function tax(total) {\n\treturn total * 0.2;\n}');
		const after = lines('function tax(amount) {\n\treturn total * 0.2;\n}');
		assert.deepStrictEqual(patternOf(before, after), { kind: 'rename', from: 'total', to: 'amount', at: 0 });
	});

	test('a name grown at one end is still the whole name, not the letters that differ', () => {
		assert.deepStrictEqual(
			patternOf(['const oldName = 1;'], ['const newName = 1;']),
			{ kind: 'rename', from: 'oldName', to: 'newName', at: 0 },
		);
	});

	/**
	 * Both halves spell something a name could spell, so without asking about the quotes first this
	 * reads as a rename. It wants the same substitution and it is not the same thing.
	 */
	test('a change between quotes is a literal even where it looks like a name', () => {
		assert.deepStrictEqual(
			patternOf(['const msg = "hello";'], ['const msg = "goodbye";']),
			{ kind: 'literal', from: 'hello', to: 'goodbye', at: 0 },
		);
	});

	test('an argument added to a call names the call, because what goes at the other calls is not a substitution', () => {
		assert.deepStrictEqual(
			patternOf(['\tconst total = sum(items);'], ['\tconst total = sum(items, rate);']),
			{ kind: 'signature', callee: 'sum', before: 'const total = sum(items);', after: 'const total = sum(items, rate);', at: 0 },
		);
	});

	test('a line written from scratch is not a change worth repeating', () => {
		assert.strictEqual(patternOf(['a();'], ['a();', 'b();']), undefined);
	});

	test('a burst that touched two lines is writing, not editing', () => {
		assert.strictEqual(patternOf(['a();', 'b();'], ['x();', 'y();']), undefined);
	});

	test('a file nobody changed says nothing', () => {
		assert.strictEqual(patternOf(['a();'], ['a();']), undefined);
	});

	test('the changed span is the lines that differ, counted from both ends', () => {
		assert.deepStrictEqual(
			changedSpan(['a', 'b', 'c'], ['a', 'B', 'c']),
			{ before: { from: 1, to: 1 }, after: { from: 1, to: 1 } },
		);
	});

	// --- where else ----------------------------------------------------------------------------

	test('every other whole-word occurrence is a candidate, and part of a word is not', () => {
		const text = lines('const total = 1;\nconst subtotal = total + totals;\nreturn total;');
		const found = candidatesFor({ kind: 'rename', from: 'total', to: 'amount', at: 0 }, text, { from: 0, to: 0 });
		assert.deepStrictEqual(found.map(one => [one.line, one.column]), [[1, 17], [2, 7]]);
	});

	test('the line that was just edited is not offered back', () => {
		const text = lines('let total = total;\nreturn total;');
		const found = candidatesFor({ kind: 'rename', from: 'total', to: 'amount', at: 0 }, text, { from: 0, to: 0 });
		assert.deepStrictEqual(found.map(one => one.line), [1]);
	});

	test('a signature change offers the other calls, and leaves what to write there to somebody else', () => {
		const text = lines('const a = sum(x);\nconst b = sum(y);');
		const pattern = { kind: 'signature', callee: 'sum', before: 'sum(x)', after: 'sum(x, r)', at: 0 } as const;
		assert.deepStrictEqual(candidatesFor(pattern, text, { from: 0, to: 0 }).map(one => one.line), [1]);
		assert.strictEqual(applyPattern('const b = sum(y);', 10, pattern), undefined);
	});

	/** Where the name is merely mentioned is not where a call changed. */
	test('a changed signature is looked for where the name is called, not where it is listed', () => {
		const text = lines('const a = sum(x);\nmodule.exports = { sum };\n// call sum when you need it\nconst b = sum(y);');
		const pattern = { kind: 'signature', callee: 'sum', before: 'sum(x)', after: 'sum(x, r)', at: 0 } as const;
		assert.deepStrictEqual(candidatesFor(pattern, text, { from: 0, to: 0 }).map(one => one.line), [3]);
	});

	/**
	 * `fmt` is three characters and is called three times, and the ceiling meant for short *names*
	 * refused it in a real window - nothing appeared at all. A short function name is ordinary, and
	 * its places are the ones where it is called, which is already a narrow match.
	 */
	test('the ceiling on short names does not apply to a changed signature', () => {
		const pattern = { kind: 'signature', callee: 'fmt', before: 'fmt(a)', after: 'fmt(a, 2)', at: 0 } as const;
		const several: Candidate[] = Array.from({ length: 4 }, (_, i) => ({ line: i + 6, column: 0, length: 3, before: 'x' }));
		assert.strictEqual(isWorthJumping(pattern, several, 5, LIMITS), true);
	});

	test('the same substitution is made at the candidate, and refused where the text moved under it', () => {
		const pattern = { kind: 'rename', from: 'total', to: 'amount', at: 0 } as const;
		assert.strictEqual(applyPattern('return total;', 7, pattern), 'return amount;');
		assert.strictEqual(applyPattern('return amount;', 7, pattern), undefined);
	});

	// --- which one first -----------------------------------------------------------------------

	test('a place the language server has underlined comes before reading order', () => {
		const all: Candidate[] = [
			{ line: 10, column: 0, length: 5, before: 'a' },
			{ line: 40, column: 0, length: 5, before: 'b' },
		];
		const ranked = rankCandidates(all, 20, new Set([40]));
		assert.deepStrictEqual(ranked.map(one => one.line), [40, 10]);
	});

	test('with nothing underlined, the next place below the cursor comes first', () => {
		const all: Candidate[] = [
			{ line: 5, column: 0, length: 5, before: 'a' },
			{ line: 30, column: 0, length: 5, before: 'b' },
			{ line: 22, column: 0, length: 5, before: 'c' },
		];
		const ranked = rankCandidates(all, 20, new Set());
		assert.deepStrictEqual(ranked.map(one => one.line), [22, 30, 5]);
	});

	// --- when to say nothing -------------------------------------------------------------------

	test('a name of two characters matches too much of a file to be worth a jump', () => {
		const one: Candidate[] = [{ line: 9, column: 0, length: 2, before: 'id' }];
		assert.strictEqual(isWorthJumping({ kind: 'rename', from: 'id', to: 'key', at: 0 }, one, 0, LIMITS), false);
	});

	/**
	 * `total` is five characters and is exactly the rename this feature is named after. Refusing it
	 * for its length would refuse the flagship case; refusing it when it turns up nine times says
	 * the right thing, which is that nine places is not a next edit.
	 */
	test('a short name is offered where it is rare and refused where it is everywhere', () => {
		const pattern = { kind: 'rename', from: 'total', to: 'amount', at: 0 } as const;
		const rare: Candidate[] = [{ line: 30, column: 0, length: 5, before: 'x' }];
		assert.strictEqual(isWorthJumping(pattern, rare, 0, LIMITS), true);
		const everywhere: Candidate[] = Array.from({ length: 9 }, (_, i) => ({ line: i + 20, column: 0, length: 5, before: 'x' }));
		assert.strictEqual(isWorthJumping(pattern, everywhere, 0, LIMITS), false);
	});

	test('a long name is judged only by how many places it has, not by its length', () => {
		const pattern = { kind: 'rename', from: 'runningTotal', to: 'accumulated', at: 0 } as const;
		const several: Candidate[] = Array.from({ length: 9 }, (_, i) => ({ line: i + 20, column: 0, length: 12, before: 'x' }));
		assert.strictEqual(isWorthJumping(pattern, several, 0, LIMITS), true);
	});

	test('twenty-one places is a refactor, and the editor already has a command for that', () => {
		const many: Candidate[] = Array.from({ length: 21 }, (_, i) => ({ line: i + 5, column: 0, length: 5, before: 'x' }));
		assert.strictEqual(isWorthJumping({ kind: 'rename', from: 'total', to: 'amount', at: 0 }, many, 0, LIMITS), false);
	});

	test('a candidate on the line somebody is standing on is the edit they are making, not the next one', () => {
		const here: Candidate[] = [{ line: 7, column: 0, length: 5, before: 'x' }];
		assert.strictEqual(isWorthJumping({ kind: 'rename', from: 'total', to: 'amount', at: 0 }, here, 7, LIMITS), false);
	});

	test('one place somewhere else is exactly what this is for', () => {
		const there: Candidate[] = [{ line: 30, column: 0, length: 5, before: 'x' }];
		assert.strictEqual(isWorthJumping({ kind: 'rename', from: 'total', to: 'amount', at: 0 }, there, 7, LIMITS), true);
	});

	// --- finding it again ----------------------------------------------------------------------

	/**
	 * A remembered line number is wrong the moment anything above it is edited, and there is no
	 * decoration to read back from an extension host. So the text is the identity, and anything
	 * short of exactly one match is a refusal - being wrong here writes into a line nobody was
	 * looking at.
	 */
	test('a candidate that moved is found where it moved to', () => {
		const text = lines('new\nnew\nconst total = 1;\nreturn 2;');
		assert.strictEqual(relocate(text, 0, 'const total = 1;'), 2);
	});

	test('a candidate whose line was edited is dropped rather than guessed at', () => {
		assert.strictEqual(relocate(lines('const amount = 1;'), 0, 'const total = 1;'), undefined);
	});

	test('a line too ordinary to identify anything identifies nothing', () => {
		assert.strictEqual(relocate(lines('\t}\nfoo();\n\t}'), 1, '\t}'), undefined);
	});

	test('a candidate further away than the window is not this candidate', () => {
		const text = ['x', ...Array.from({ length: 40 }, () => 'y'), 'const total = 1;'];
		assert.strictEqual(relocate(text, 0, 'const total = 1;'), undefined);
	});

	// --- watching itself -----------------------------------------------------------------------

	test('five offers in a row that nobody used buys a short silence, and one acceptance ends it', () => {
		const window = new AcceptanceWindow(0.2);
		for (let i = 0; i < 4; i++) {
			window.record('ignored', 1000);
		}
		assert.strictEqual(window.resting(1000), false);
		window.record('ignored', 1000);
		assert.strictEqual(window.resting(1000), true);
		assert.strictEqual(window.resting(1000 + 120_000), false);

		window.record('accepted', 2000);
		assert.strictEqual(window.resting(2000), false);
	});

	test('a full window taken less often than the floor buys a long one, and asking brings it back', () => {
		const window = new AcceptanceWindow(0.2, 20);
		for (let i = 0; i < 20; i++) {
			window.record(i === 0 ? 'accepted' : 'rejected', 1000);
		}
		assert.strictEqual(window.rate, 0.05);
		assert.strictEqual(window.resting(1000 + 121_000), true);
		window.resume();
		assert.strictEqual(window.resting(1000 + 121_000), false);
	});

	test('nothing shown yet is not a bad record', () => {
		assert.strictEqual(new AcceptanceWindow(0.2).resting(1000), false);
	});

	// --- not asking twice ----------------------------------------------------------------------

	test('a refusal is remembered, because a refusal is what most of them are', () => {
		const cache = new NextEditCache(2);
		const key = cacheKeyOf({ kind: 'signature', callee: 'sum', before: 'a', after: 'b', at: 0 }, 'sum(y);');
		cache.set(key, 'no');
		assert.strictEqual(cache.get(key), 'no');
	});

	test('the oldest answer goes when there is no room', () => {
		const cache = new NextEditCache(2);
		cache.set('a', 'one');
		cache.set('b', 'two');
		cache.set('c', 'three');
		assert.strictEqual(cache.get('a'), undefined);
		assert.strictEqual(cache.get('b'), 'two');
		assert.strictEqual(cache.get('c'), 'three');
	});
});
