/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { diffBlueprints } from '../diff';
import { matchNodes } from '../diffMatch';
import { changedRegion } from '../diffTexts';
import { blueprintsFromSource } from '../fromSource';
import { Blueprint } from '../model';

// The ends of the range rather than the middle of it.
//
// Everything here is a case where the answer is not wrong so much as absent: a function with nothing
// in it, a text that is a prefix of the other, an order reversed rather than nudged. Each one is a
// place where an off-by-one or a missing guard would show up as a crash or as a node drawn twice,
// and none of them is what a change normally looks like - which is exactly why they are the ones
// nobody runs by hand.

function only(code: string): Blueprint {
	return blueprintsFromSource('sample.ts', code)[0];
}

suite('Nexus Blueprint - a difference at the ends of its range', () => {

	// The window is only ever used to ask which function holds it, so what it has to be is not "a
	// diff" but a splice: the after text put back together from the before text and the window is
	// the after text. A tail counted one character too far crosses the head on a short input and
	// silently names a window that holds less than everything that differs.
	test('the window is always the piece that turns one text into the other', () => {
		const pairs: [string, string][] = [
			['abc', 'abc'], ['', ''], ['', 'x'], ['x', ''], ['abc', 'abcdef'], ['abcdef', 'abc'],
			['aa', 'aaa'], ['aaa', 'aa'], ['abcXdef', 'abcYYdef'], ['xabc', 'yabc'], ['ab', 'ba'],
		];
		assert.deepStrictEqual(
			pairs.map(([before, after]) => {
				const window = changedRegion(before, after);
				return before.slice(0, window.start) + after.slice(window.start, window.afterEnd) + before.slice(window.beforeEnd);
			}),
			pairs.map(([, after]) => after));
	});

	// A text that is the other with something cut off the end, and a text identical to the other:
	// both leave the window empty on one side or on both, and both have to stay inside the strings.
	test('a text that is the start of the other has an empty window at the point they part', () => {
		assert.deepStrictEqual({
			same: changedRegion('abc', 'abc'),
			nothingAtAll: changedRegion('', ''),
			cutOff: changedRegion('abcdef', 'abc'),
			addedTo: changedRegion('abc', 'abcdef'),
			// The head and the tail must not be allowed to overlap: 'aa' -> 'aaa' shares two
			// characters at the front and two at the back out of two, and counting both would
			// report a window running backwards.
			overlapping: changedRegion('aa', 'aaa'),
		}, {
			same: { start: 3, beforeEnd: 3, afterEnd: 3 },
			nothingAtAll: { start: 0, beforeEnd: 0, afterEnd: 0 },
			cutOff: { start: 3, beforeEnd: 6, afterEnd: 3 },
			addedTo: { start: 3, beforeEnd: 3, afterEnd: 6 },
			overlapping: { start: 2, beforeEnd: 2, afterEnd: 3 },
		});
	});

	// Everything downstream reads `pairs` one way and `back` the other, so the two disagreeing is a
	// node drawn twice in one place and missing from another. Three identical statements against two
	// is the shape that would do it: the signature pass can take none of them, the family pass is
	// held off by the sizes differing, and the whole thing falls to the similarity pass - which
	// scores every one of them against every other and takes them greedily.
	test('no node is matched twice, whichever pass ends up taking it', () => {
		const before = only('function f() { log(1); log(1); }');
		const after = only('function f() { log(1); log(1); log(1); }');
		const match = matchNodes(before, after);
		assert.deepStrictEqual({
			pairs: match.pairs.size,
			back: match.back.size,
			agree: [...match.pairs].every(([one, other]) => match.back.get(other) === one),
			// Every node named on either side of a pair is named exactly once.
			mine: new Set(match.pairs.keys()).size,
			theirs: new Set(match.pairs.values()).size,
		}, {
			pairs: 3, back: 3, agree: true, mine: 3, theirs: 3,
		});
	});

	// A statement whose partner is under another statement is passed over where it stood and drawn
	// where it is going. Passed over in the wrong place it is drawn twice - once as a removal and
	// once as itself - and the reader is shown a body with a line in it that the file does not have.
	test('a statement carried out of a branch is in the union once, at the level it moved to', () => {
		const before = only('function f(x) { if (x) { a(); b(); } }');
		const after = only('function f(x) { if (x) { b(); } a(); }');
		const diff = diffBlueprints(before, after);
		const named = (id: string) => {
			const node = diff.union.nodes.find(one => one.id === id)!;
			const real = node.after ?? node.before!;
			return `${real.kind} ${real.title}`;
		};
		assert.deepStrictEqual({
			// Every node of each reading lands in exactly one union node, and none is left out.
			fromBefore: diff.union.nodes.filter(one => one.before).length,
			fromAfter: diff.union.nodes.filter(one => one.after).length,
			all: before.nodes.length + after.nodes.length - diff.match.pairs.size,
			// And the one that travelled sits at the top of the function now, not inside the branch.
			where: diff.union.nodes.filter(one => (one.after ?? one.before!).title === 'a')
				.map(one => one.parent === undefined ? 'top' : named(one.parent)),
			counts: diff.counts,
		}, {
			fromBefore: 4, fromAfter: 4, all: 4, where: ['top'],
			counts: { added: 0, removed: 0, changed: 0, moved: 1 },
		});
	});

	// The longest run already in order is what is kept, so the set called moved is the smallest one
	// that explains the difference. A run reversed has no rising pair in it at all: one statement
	// stays and the other three went somewhere, which is three moves rather than four.
	test('an order reversed is every statement but one having moved', () => {
		const diff = diffBlueprints(
			only('function f() { a(); b(); c(); d(); }'),
			only('function f() { d(); c(); b(); a(); }'));
		assert.deepStrictEqual({
			counts: diff.counts,
			said: diff.changes.map(one => one.said),
		}, {
			counts: { added: 0, removed: 0, changed: 0, moved: 3 },
			said: ['moved call c', 'moved call b', 'moved call a'],
		});
	});

	// The same difference read the other way round: one statement dragged to the front is one move,
	// and the three it stepped over stayed where they were. Counting the run rather than the wires
	// is the whole of the difference between this and marking all four.
	test('a statement dragged to the front is one move, not everything it passed', () => {
		const diff = diffBlueprints(
			only('function f() { a(); b(); c(); d(); }'),
			only('function f() { d(); a(); b(); c(); }'));
		assert.deepStrictEqual({ counts: diff.counts, said: diff.changes.map(one => one.said) },
			{ counts: { added: 0, removed: 0, changed: 0, moved: 1 }, said: ['moved call d'] });
	});

	// A function with nothing written in it is one node and no wires, and the walk that hands out
	// made-up spans has nothing to walk. Every one of the three drawings still has to be a blueprint
	// the layout can be handed, rather than something with a hole in it.
	test('two empty functions have three drawings and nothing to say', () => {
		const diff = diffBlueprints(only('function f() { }'), only('function f() { }'));
		assert.deepStrictEqual({
			changes: diff.changes.length,
			counts: diff.counts,
			union: diff.union.nodes.length,
			states: (['before', 'both', 'after'] as const).map(side => diff.states[side].nodes.length),
			wires: (['before', 'both', 'after'] as const).map(side => diff.states[side].wires.length),
		}, {
			changes: 0, counts: { added: 0, removed: 0, changed: 0, moved: 0 },
			union: 1, states: [1, 1, 1], wires: [0, 0, 0],
		});
	});

	// A body emptied out is the case where one side of the union is nothing but the entry. The
	// removals have to be put back at the level they stood at, which is the only level there is.
	test('a body emptied out is every statement in it removed and nothing added', () => {
		const diff = diffBlueprints(
			only('function f(a) { log(a); warn(a); }'),
			only('function f(a) { }'));
		assert.deepStrictEqual({
			counts: diff.counts,
			said: diff.changes.map(one => one.said),
			// The middle drawing still holds them, which is what makes the removal visible at all.
			middle: diff.states.both.nodes.length,
			after: diff.states.after.nodes.length,
		}, {
			counts: { added: 0, removed: 2, changed: 0, moved: 0 },
			said: ['removed call log', 'removed call warn'],
			middle: 3, after: 1,
		});
	});

	// The made-up offsets are the only thing the layout reads nesting out of, so they have to rise
	// through the union in the order the union is in and hold whatever is written inside them. Two
	// spans that merely overlap describe a nesting no source file could have.
	test('the offsets the middle drawing is given rise in step with it and never half-overlap', () => {
		const diff = diffBlueprints(
			only('function f(x) { if (x) { if (x) { a(); } b(); } c(); }'),
			only('function f(x) { if (x) { if (x) { d(); } b(); } c(); }'));
		const spans = diff.states.both.nodes.map(node => node.span);
		const partly = (one: typeof spans[0], other: typeof spans[0]) =>
			!(one.end <= other.start || other.end <= one.start)
			&& !(one.start <= other.start && other.end <= one.end)
			&& !(other.start <= one.start && one.end <= other.end);
		assert.deepStrictEqual({
			rising: spans.every((span, at) => at === 0 || spans[at - 1].start < span.start),
			holdSomething: spans.every(span => span.start < span.end),
			halfOverlapping: spans.some((one, at) => spans.slice(at + 1).some(other => partly(one, other))),
			// And the drawing has every node of both readings in it, which is what it is for.
			nodes: diff.states.both.nodes.length === diff.union.nodes.length,
		}, {
			rising: true, holdSomething: true, halfOverlapping: false, nodes: true,
		});
	});
});
