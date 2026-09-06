/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { diffBlueprints } from '../diff';
import { keysOf, matchNodes, textLikeness } from '../diffMatch';
import { blueprintsFromSource } from '../fromSource';
import { nodeKey } from '../identity';
import { Blueprint } from '../model';

function only(code: string): Blueprint {
	return blueprintsFromSource('sample.ts', code)[0];
}

/** What became of each node, said by what the node is called rather than by an id nobody can read. */
function states(before: string, after: string): Record<string, string> {
	const diff = diffBlueprints(only(before), only(after));
	const said: Record<string, string> = {};
	for (const node of diff.nodes) {
		const union = diff.union.nodes.find(one => one.id === node.id)!;
		const shown = union.after ?? union.before!;
		const name = `${shown.kind} ${shown.title}`;
		said[said[name] === undefined ? name : `${name} (2)`] = node.change;
	}
	return said;
}

suite('Nexus Blueprint - what changed between two readings', () => {

	// `nodeKey` answers for one node by scanning the whole function. The matcher wants all of them
	// and cannot afford that, so it counts them out in one pass - and the two must never disagree
	// about what a node is called, or the diff would speak a different language from the remembered
	// positions and from the changes waiting to be applied.
	test('the keys counted out in one pass are the keys nodeKey gives', () => {
		const blueprint = only(`
			function report(rows) {
				log(rows);
				const total = rows.length;
				log(total);
				return total;
			}
		`);
		const counted = keysOf(blueprint);
		assert.deepStrictEqual(
			blueprint.nodes.map(node => counted.get(node.id)),
			blueprint.nodes.map(node => nodeKey(blueprint, node)));
	});

	// The commonest thing the model proposes is retyping one expression. Both the signature pass and
	// the structural key call that a node gone and another arrived, because the operator *is* the
	// title. Getting this wrong makes the feature worst exactly where it should be best.
	test('an operator retyped is one node changed, not one gone and one arrived', () => {
		assert.deepStrictEqual(states(
			'function price(a, b) { return a * b; }',
			'function price(a, b) { return a + b; }'),
			{ 'entry price': 'same', 'return return': 'same', 'op +': 'changed' });
	});

	// The ordinal in `kind:title:ordinal` counts among the nodes alike to this one, so inserting one
	// renumbers every later member of its family. Taken at face value, `call log:0` on the left would
	// be matched to a statement that did not exist before.
	test('a statement inserted above an identical-looking one does not disturb it', () => {
		assert.deepStrictEqual(states(
			'function run(x) { log(x); done(); }',
			'function run(x) { log(x + 1); log(x); done(); }'),
			{ 'entry run': 'same', 'call log': 'added', 'op +': 'added', 'call log (2)': 'same', 'call done': 'same' });
	});

	test('a statement removed is removed, and nothing else moves with it', () => {
		assert.deepStrictEqual(states(
			'function run(x) { log(x); check(x); done(); }',
			'function run(x) { log(x); done(); }'),
			{ 'entry run': 'same', 'call log': 'same', 'call check': 'removed', 'call done': 'same' });
	});

	test('a comment written on a statement changes that statement and nothing else', () => {
		assert.deepStrictEqual(states(
			'function run(x) { log(x); done(); }',
			'function run(x) {\n\t// says what it did\n\tlog(x);\n\tdone();\n}'),
			{ 'entry run': 'same', 'call log': 'changed', 'call done': 'same' });
	});

	// A wire that carries a value is what a node is made of, so a pin fed from somewhere else is a
	// changed node. The wire itself is drawn taken out and put back, which is what a wire being
	// unplugged here and plugged in over there looks like on a canvas.
	test('a pin fed from somewhere else is a changed node and a wire moved', () => {
		const diff = diffBlueprints(
			only('function run(a, b) { send(a); }'),
			only('function run(a, b) { send(b); }'));
		const send = diff.nodes.find(node => diff.union.nodes.find(one => one.id === node.id)!.after?.title === 'send')!;
		assert.deepStrictEqual({
			send: send.change,
			wires: diff.wires.filter(wire => wire.change !== 'same').map(wire => wire.change).sort(),
		}, {
			send: 'changed',
			wires: ['added', 'removed'],
		});
	});

	// Not "its execution wire changed": inserting a statement rewires the one after it, and calling
	// that a move would light up a node nobody touched.
	test('a statement carried to the end of the body is one move, not three', () => {
		assert.deepStrictEqual(states(
			'function run(x) { first(x); second(x); third(x); }',
			'function run(x) { second(x); third(x); first(x); }'),
			{ 'entry run': 'same', 'call second': 'same', 'call third': 'same', 'call first': 'moved' });
	});

	test('a statement taken out of a branch has moved even where its order is kept', () => {
		assert.deepStrictEqual(states(
			'function run(x) { if (x) { log(x); } done(); }',
			'function run(x) { if (x) { } log(x); done(); }'),
			{ 'entry run': 'same', 'branch branch': 'same', 'call log': 'moved', 'call done': 'same' });
	});

	// A row that says only that a rewiring happened is true and no use. The whole of "this wire is
	// plugged in over there now" is in the two names, so the sentence carries both of them.
	test('what is added and what is taken away are counted, and each is a sentence', () => {
		const diff = diffBlueprints(
			only('function run(x) { log(x); check(x); }'),
			only('function run(x) { log(x + 1); done(); }'));
		assert.deepStrictEqual({
			counts: diff.counts,
			rows: diff.changes.map(change => change.said),
		}, {
			counts: { added: 2, removed: 1, changed: 1, moved: 0 },
			rows: [
				'call log: reads op + instead of x',
				'added op +',
				'added call done',
				'removed call check',
			],
		});
	});

	test('a title retyped is said as the retyping, not as two separate facts', () => {
		const diff = diffBlueprints(
			only('function price(a, b) { return a * b; }'),
			only('function price(a, b) { log(a); return a + b; }'));
		assert.deepStrictEqual(diff.changes.map(change => change.said), [
			'added call log',
			// allow-any-unicode-next-line
			'op +: * → +',
		]);
	});

	// Found by reading the list in a running window. A value given a new name further down leaves a
	// pin reading two different statements that are called the same thing, and the sentence came out
	// as "reads set price instead of set price" - a row about nothing, on the change that matters
	// most. Where the names collide the line is what separates them.
	test('a rewiring between two statements of the same name says which line each is', () => {
		const before = 'function total(items, rate) {\n\tconst price = items * rate;\n\tlog(price);\n}';
		const after = 'function total(items, rate) {\n\tconst price = items * rate;\n\tprice = 0;\n\tlog(price);\n}';
		assert.deepStrictEqual(
			diffBlueprints(only(before), only(after)).changes
				.filter(change => change.said.startsWith('call log')).map(change => change.said),
			['call log: reads set price on line 3 instead of set price on line 2']);
	});

	// The similarity pass is a double loop over what the first two left, run twice, on the extension
	// host. Measured with every title changed so that nothing matches earlier: 400 nodes took 0.4s,
	// 800 took 1.7s and 1200 took 4.3s - a frozen window. It gives up rather than the window, and what
	// it would have matched falls back to what the two passes before it already said.
	test('a function too big to weigh pair by pair gives up rather than the window', () => {
		const many = (name: string, count: number) =>
			only(`function f(x) {\n${Array.from({ length: count }, (_, at) => `\t${name}${at}(x);`).join('\n')}\n}`);
		const started = Date.now();
		const huge = diffBlueprints(many('a', 800), many('b', 800));
		const took = Date.now() - started;
		assert.deepStrictEqual({
			// Nothing weighed, so every one of them reads as one gone and one arrived.
			weighed: huge.match.byPass[2],
			// And a function of a size anybody actually reads a difference off is still weighed. How
			// many of those pairs are taken is the threshold's business, not the budget's.
			ordinary: diffBlueprints(many('a', 40), many('b', 40)).match.byPass[2] > 0,
			quick: took < 1000,
		}, {
			weighed: 0, ordinary: true, quick: true,
		});
	});

	// A drawing that comes out differently on a second reading of the same two files is a drawing
	// nobody can trust, and the matcher has a greedy pass in it that would happily be unstable.
	test('the same two readings always give the same answer', () => {
		const before = only('function run(a, b) { const x = a * b; log(x); return x; }');
		const after = only('function run(a, b) { const x = a + b; check(x); log(x); return x; }');
		const once = diffBlueprints(before, after);
		const twice = diffBlueprints(before, after);
		assert.deepStrictEqual(once.changes, twice.changes);
	});

	test('two readings with nothing between them have nothing to say', () => {
		const code = 'function run(x) { if (x) { log(x); } return x; }';
		const diff = diffBlueprints(only(code), only(code));
		assert.deepStrictEqual({
			changes: diff.changes,
			counts: diff.counts,
			everyNodeMatched: diff.nodes.every(node => node.change === 'same'),
		}, {
			changes: [],
			counts: { added: 0, removed: 0, changed: 0, moved: 0 },
			everyNodeMatched: true,
		});
	});

	// An operator is one character long and has no character pairs at all, so the measure the other
	// titles use cannot see it. It falls back to equality and leans on the other three weights.
	test('likeness of text reads pairs of characters, and says nothing about single ones', () => {
		assert.deepStrictEqual({
			same: textLikeness('total', 'total'),
			near: textLikeness('total', 'totals') > 0.8,
			apart: textLikeness('total', 'zzzz'),
			single: textLikeness('*', '+'),
		}, {
			same: 1,
			near: true,
			apart: 0,
			single: 0,
		});
	});

	test('the entry is the same entry whatever became of the body', () => {
		const before = only('function run(x) { log(x); }');
		const after = only('function run(x) { }');
		const match = matchNodes(before, after);
		assert.strictEqual(
			match.pairs.get(before.nodes.find(node => node.kind === 'entry')!.id),
			after.nodes.find(node => node.kind === 'entry')!.id);
	});
});
