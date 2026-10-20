/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { BlueprintDto } from '../../api/nexusBlueprint';
import { readFileSync } from 'fs';
import { join } from 'path';
import { CHANGE_SCHEMA, describeProposal, numberedFunction, resolveChanges, WRAP_KINDS } from '../blueprintChange';

/** A stand-in for one function's drawing: three statements over lines 2, 3 and 4. */
const DRAWING: BlueprintDto = {
	name: 'report',
	key: 'report:0',
	startLine: 1,
	endLine: 5,
	coverage: 1,
	nodes: [
		{ id: 'entry1', kind: 'entry', title: 'report', startLine: 1, endLine: 5, value: false, values: [], produces: ['items'] },
		{ id: 'n2', kind: 'call', title: 'sum', startLine: 2, endLine: 2, value: false, values: [{ pin: 'a0', name: 'items', text: 'items' }], produces: ['total'] },
		{ id: 'n3', kind: 'call', title: 'log', startLine: 3, endLine: 3, value: false, values: [{ pin: 'a0', name: 'total', text: 'total' }, { pin: 'a1', name: '"eur"', text: '"eur"' }], produces: [] },
		{ id: 'n4', kind: 'return', title: 'return', startLine: 4, endLine: 4, value: false, values: [{ pin: 'value', name: 'total', text: 'total' }], produces: [] },
	],
};

function resolve(reply: unknown) {
	const result = resolveChanges(typeof reply === 'string' ? reply : JSON.stringify(reply), DRAWING);
	return {
		changes: result.changes,
		unresolved: result.unresolved.map(entry => entry.reason),
	};
}

suite('Nexus AI - changes proposed on a Blueprint', () => {

	test('a line and an expression are enough to find the node and the pin', () => {
		assert.deepStrictEqual(resolve({
			changes: [
				{ op: 'setValue', line: 3, find: '"eur"', text: '"usd"' },
				{ op: 'comment', line: 2, text: 'totals before tax' },
				{ op: 'insertAfter', line: 2, text: 'audit(total);' },
				{ op: 'remove', line: 3 },
				{ op: 'moveAfter', line: 3, afterLine: 4 },
			],
		}), {
			changes: [
				{ op: 'setValue', node: 'n3', pin: 'a1', text: '"usd"' },
				{ op: 'setNote', node: 'n2', text: 'totals before tax' },
				{ op: 'insertAfter', node: 'n2', text: 'audit(total);' },
				{ op: 'remove', node: 'n3' },
				{ op: 'move', node: 'n3', after: 'n4' },
			],
			unresolved: [],
		});
	});

	// The whole point of asking for a line and an expression rather than an id: an id would be
	// invented and would look plausible, while a wrong line or a wrong expression matches nothing.
	test('anything the model invented resolves to nothing, and says so', () => {
		assert.deepStrictEqual(resolve({
			changes: [
				{ op: 'setValue', line: 99, find: 'total', text: 'x' },
				{ op: 'setValue', line: 3, find: 'currency', text: '"usd"' },
				{ op: 'setValue', line: 3, find: 'total' },
				{ op: 'setValue', line: 3, text: '"usd"' },
				{ op: 'insertAfter', line: 2 },
				{ op: 'moveAfter', line: 3, afterLine: 42 },
				{ op: 'moveAfter', line: 3, afterLine: 3 },
				{ op: 'rewriteEverything', line: 2 },
				{ op: 'setValue', find: 'total', text: 'x' },
			],
		}), {
			changes: [],
			unresolved: [
				'no statement on line 99',
				'line 3 has no value "currency"; it reads total, "eur"',
				'did not say what to change it to',
				'did not say which value to change',
				'did not say what to add',
				'no statement on line 42 to move after',
				'asked to move a statement after itself',
				'rewriteEverything is not something this canvas can do',
				'no line was given',
			],
		});
	});

	// The model once quoted a whole line of the description back as the expression to find. The
	// reason it gets told has to be readable when that happens, and has to say what is really there.
	test('when the model quotes the wrong thing, the reason says what the line actually reads', () => {
		const echoed = 'return return reading fetchRow(\'users\', id) giving nothing at all whatsoever';

		assert.deepStrictEqual(resolve({
			changes: [
				{ op: 'setValue', line: 3, find: echoed, text: 'x' },
				{ op: 'setValue', line: 4, find: 'nope', text: 'x' },
			],
		}).unresolved, [
			'line 3 has no value "return return reading fetchRow(\'users\', id) g..."; it reads total, "eur"',
			'line 4 has no value "nope"; it reads total',
		]);
	});

	test('a line inside a function resolves to the statement on it, not to the function', () => {
		assert.deepStrictEqual(resolve({ changes: [{ op: 'remove', line: 4 }] }).changes, [{ op: 'remove', node: 'n4' }]);
	});

	test('survives fences, reasoning blocks and prose, and refuses what it cannot read', () => {
		const body = JSON.stringify({ changes: [{ op: 'remove', line: 3 }] });

		assert.deepStrictEqual({
			fenced: resolve('```json\n' + body + '\n```').changes.length,
			thinking: resolve('<think>hmm</think>' + body).changes.length,
			prose: resolve('Here you go:\n' + body + '\nHope that helps').changes.length,
			empty: resolve('').changes.length,
			nonsense: resolve('I would rename it').changes.length,
			truncated: resolve('{"changes":[{"op":"remove",').changes.length,
			wrongShape: resolve('{"changes":"all of them"}').changes.length,
		}, {
			fenced: 1, thinking: 1, prose: 1, empty: 0, nonsense: 0, truncated: 0, wrongShape: 0,
		});
	});

	test('a reply that asks for the world is cut to something a person can review', () => {
		const changes = Array.from({ length: 30 }, () => ({ op: 'remove', line: 3 }));

		assert.strictEqual(resolve({ changes }).changes.length, 12);
	});

	// Unbounded, a small model asked to comment on each step of a long function writes one per line
	// and keeps going, and a limit in tokens would cut the list where it no longer parses. So the
	// schema ends the list exactly where the reading stops.
	test('the schema lets the model write no more changes than are read', () => {
		const changes = Array.from({ length: 30 }, () => ({ op: 'remove', line: 3 }));

		assert.deepStrictEqual(
			{ allowed: CHANGE_SCHEMA.properties.changes.maxItems, read: resolve({ changes }).changes.length },
			{ allowed: 12, read: 12 });
	});

	test('the schema stays small enough for a small model to follow', () => {
		const properties = CHANGE_SCHEMA.properties.changes.items.properties;

		assert.deepStrictEqual({
			ops: properties.op.enum,
			fields: Object.keys(properties),
			required: CHANGE_SCHEMA.properties.changes.items.required,
			noIdsAsked: Object.keys(properties).every(field => !/id|node|pin/i.test(field)),
		}, {
			ops: ['setValue', 'replace', 'comment', 'insertAfter', 'remove', 'moveAfter', 'addElse', 'wrap'],
			fields: ['op', 'line', 'find', 'text', 'afterLine', 'toLine', 'kind'],
			required: ['op', 'line'],
			noIdsAsked: true,
		});
	});

	test('the function is numbered from its own first line, and fits a budget', () => {
		assert.deepStrictEqual({
			numbered: numberedFunction('function f() {\n\treturn 1;\n}', 7, 1000).split('\n'),
			cut: numberedFunction('function f() {\n\treturn 1;\n}', 7, 18),
		}, {
			numbered: ['7\tfunction f() {', '8\t\treturn 1;', '9\t}'],
			cut: '7\tfunction f() {',
		});
	});
});

suite('Nexus AI - a change against a line an expression also covers', () => {

	/** Line 2 holds a statement and, inside it, the operator node that works its value out. */
	const WITH_EXPRESSION: BlueprintDto = {
		name: 'ring',
		key: 'ring:0',
		startLine: 1,
		endLine: 4,
		coverage: 1,
		nodes: [
			{ id: 'entry1', kind: 'entry', title: 'ring', startLine: 1, endLine: 4, value: false, values: [], produces: ['progress'] },
			{ id: 'v2', kind: 'op', title: '*', startLine: 2, endLine: 2, value: true, values: [{ pin: 'a', name: 'SIZE', text: 'SIZE' }, { pin: 'b', name: 'b', text: '1 - progress' }], produces: [] },
			{ id: 'n3', kind: 'set', title: 'offset', startLine: 2, endLine: 2, value: false, values: [{ pin: 'value', name: 'value', text: 'SIZE * (1 - progress)' }], produces: ['offset'] },
		],
	};

	function against(reply: unknown) {
		const result = resolveChanges(typeof reply === 'string' ? reply : JSON.stringify(reply), WITH_EXPRESSION);
		return { changes: result.changes, unresolved: result.unresolved.map(one => one.reason) };
	}

	// An expression is not a line: commenting on one, removing it or moving after it are all
	// refused when the edit is planned, so resolving to one only loses the change silently.
	test('a comment and a removal land on the statement, not on the expression inside it', () => {
		assert.deepStrictEqual(against({
			changes: [{ op: 'comment', line: 2, text: 'the sweep' }, { op: 'remove', line: 2 }],
		}), {
			changes: [{ op: 'setNote', node: 'n3', text: 'the sweep' }, { op: 'remove', node: 'n3' }],
			unresolved: [],
		});
	});

	// An operand belongs to the operator that reads it rather than to the statement that operator
	// sits in, so the search runs innermost first and finds the pin actually holding those bytes.
	test('a value is found on whichever node reads it, innermost first', () => {
		assert.deepStrictEqual(against({
			changes: [
				{ op: 'setValue', line: 2, find: 'SIZE', text: 'RADIUS' },
				{ op: 'setValue', line: 2, find: 'SIZE * (1 - progress)', text: '0' },
			],
		}), {
			changes: [
				{ op: 'setValue', node: 'v2', pin: 'a', text: 'RADIUS' },
				{ op: 'setValue', node: 'n3', pin: 'value', text: '0' },
			],
			unresolved: [],
		});
	});

	test('a value on no node of that line is refused, listing what the line does read', () => {
		assert.deepStrictEqual(against({ changes: [{ op: 'setValue', line: 2, find: 'nothing', text: '1' }] }), {
			changes: [],
			unresolved: ['line 2 has no value "nothing"; it reads SIZE, 1 - progress, SIZE * (1 - progress)'],
		});
	});
});

suite('Nexus AI - restructuring a function from a sentence', () => {

	/**
	 * A drawing shaped like the real thing: a run of statements, then a branch with a body. Line
	 * numbers are what the model answers in, so they are what these cases are written against.
	 */
	const DRAWING: BlueprintDto = {
		name: 'checkout',
		key: 'checkout:0',
		startLine: 1,
		endLine: 9,
		coverage: 1,
		nodes: [
			{ id: 'entry1', kind: 'entry', title: 'checkout', startLine: 1, endLine: 9, value: false, values: [], produces: ['cart', 'user'] },
			{ id: 'n2', kind: 'call', title: 'collect', startLine: 2, endLine: 2, value: false, values: [{ pin: 'a0', name: 'cart', text: 'cart' }], produces: ['items'] },
			{ id: 'n3', kind: 'call', title: 'price', startLine: 3, endLine: 3, value: false, values: [{ pin: 'a0', name: 'items', text: 'items' }], produces: ['total'] },
			{ id: 'n4', kind: 'branch', title: 'branch', startLine: 4, endLine: 6, value: false, hasElse: false, values: [{ pin: 'condition', name: 'condition', text: 'user' }], produces: [] },
			{ id: 'n5', kind: 'call', title: 'notify', startLine: 5, endLine: 5, value: false, values: [{ pin: 'a0', name: 'user', text: 'user' }], produces: [] },
			{ id: 'n6', kind: 'return', title: 'return', startLine: 7, endLine: 7, value: false, values: [{ pin: 'value', name: 'total', text: 'total' }], produces: [] },
		],
	};

	const withElse: BlueprintDto = {
		...DRAWING,
		nodes: DRAWING.nodes.map(node => (node.id === 'n4' ? { ...node, hasElse: true } : node)),
	};

	function resolve(changes: unknown, drawing = DRAWING) {
		const result = resolveChanges(JSON.stringify({ changes }), drawing);
		return { changes: result.changes, missed: result.unresolved.map(one => one.reason) };
	}

	test('a range of consecutive statements becomes one wrap naming each of them', () => {
		assert.deepStrictEqual(resolve([{ op: 'wrap', line: 2, toLine: 3, kind: 'try' }]), {
			changes: [{ op: 'wrap', nodes: ['n2', 'n3'], kind: 'try' }],
			missed: [],
		});
	});

	// A branch and the statements in its body are one statement as far as wrapping goes. Naming
	// both would name the same lines twice, and the planner would refuse the pair as overlapping.
	test('a range covering a branch names the branch, not the statements inside it', () => {
		assert.deepStrictEqual(resolve([{ op: 'wrap', line: 4, toLine: 6, kind: 'if' }]), {
			changes: [{ op: 'wrap', nodes: ['n4'], kind: 'if' }],
			missed: [],
		});
	});

	// Wrapping what is left of a statement is a different change from the one asked for, so a range
	// ending halfway through one is reported rather than quietly trimmed to fit.
	test('a range cutting through a statement is refused with what it cut', () => {
		assert.deepStrictEqual(resolve([{ op: 'wrap', line: 3, toLine: 5, kind: 'if' }]), {
			changes: [],
			missed: ['lines 3 to 5 cut through the branch on line 4'],
		});
	});

	test('a wrap with no kind, a backwards range, and a range holding nothing are each reported', () => {
		assert.deepStrictEqual(resolve([
			{ op: 'wrap', line: 2, toLine: 3 },
			{ op: 'wrap', line: 2, toLine: 3, kind: 'switch' },
			{ op: 'wrap', line: 3, toLine: 2, kind: 'if' },
		]), {
			changes: [],
			missed: [
				'that is not a block statements can be put inside',
				'switch is not a block statements can be put inside',
				'line 2 comes before line 3',
			],
		});
	});

	test('one line is a range of one, and toLine may simply be left out', () => {
		assert.deepStrictEqual(resolve([{ op: 'wrap', line: 3, kind: 'while' }]), {
			changes: [{ op: 'wrap', nodes: ['n3'], kind: 'while' }],
			missed: [],
		});
	});

	// Whether a branch has room for an else is not something the drawing shows - it draws both
	// execution pins either way - so it travels on the node, and asking for one it already has is
	// answered here rather than by the planner refusing it with a sentence about the file.
	test('an else is added where there is room and reported where there is not', () => {
		assert.deepStrictEqual({
			room: resolve([{ op: 'addElse', line: 4 }]),
			taken: resolve([{ op: 'addElse', line: 4 }], withElse),
			notABranch: resolve([{ op: 'addElse', line: 2 }]),
		}, {
			room: { changes: [{ op: 'addElse', node: 'n4' }], missed: [] },
			taken: { changes: [], missed: ['the branch on line 4 already has an else'] },
			notABranch: { changes: [], missed: ['line 2 is not a branch, so there is no else to add'] },
		});
	});

	// The line holds the branch and the call in its body at once; the innermost is the call, and
	// the branch is what was asked about.
	test('an else asked for on a line holding more than the branch still finds the branch', () => {
		const oneLiner: BlueprintDto = {
			...DRAWING,
			nodes: DRAWING.nodes.map(node => (node.id === 'n5' ? { ...node, startLine: 4, endLine: 4 } : node)),
		};

		assert.deepStrictEqual(resolve([{ op: 'addElse', line: 4 }], oneLiner), {
			changes: [{ op: 'addElse', node: 'n4' }],
			missed: [],
		});
	});

	// The two sides name the same four blocks and neither type-checks the other, so a kind added
	// on one side and not the other would be a proposal refused for a reason nobody can act on.
	test('the blocks this offers are the blocks the blueprint accepts', () => {
		const api = readFileSync(join(__dirname, '..', '..', '..', 'src', 'api', 'nexusBlueprint.d.ts'), 'utf8');
		const declared = /readonly kind: ((?:'[a-zA-Z]+'(?: \| )?)+)/.exec(api);
		assert.ok(declared, 'the wrap kinds are no longer declared as a union of string literals');

		assert.deepStrictEqual(
			declared[1].split('|').map(one => one.trim().replace(/'/g, '')).sort(),
			[...WRAP_KINDS].sort());
	});

	test('a proposal is written as the list the canvas shows, refusals and all', () => {
		assert.strictEqual(describeProposal('total', [
			{ change: { op: 'setNote', node: 'n2', text: 'why' }, accepted: true, before: 'let sum = 0;', after: '// why' },
			{ change: { op: 'remove', node: 'n4' }, accepted: false, reason: 'nothing after a return runs' },
		], ['line 40 is not in total']), [
			'Proposed 2 changes to **total**, 1 of which can be applied. They are on the Blueprint for review: nothing is applied until you pick them there.',
			'',
			'1. Comment: `let sum = 0;` → `// why`',
			'2. Remove a statement - *refused: nothing after a return runs*',
			'',
			'One more could not be placed in total: line 40 is not in total.',
		].join('\n'));
	});

	test('two comments on one statement become one, rather than one replacing the other', () => {
		const reply = JSON.stringify({
			changes: [
				{ op: 'comment', line: 2, text: 'Checks the item' },
				{ op: 'comment', line: 2, text: 'and skips the rest' },
			]
		});
		const notes = resolveChanges(reply, DRAWING).changes.filter(change => change.op === 'setNote');
		assert.deepStrictEqual(notes.map(change => change.op === 'setNote' ? change.text : ''), ['Checks the item. and skips the rest']);
	});

	test('a value that is the whole statement is read as rewriting the statement, which is what the model meant', () => {
		const source = 'function report(items) {\n\tconst total = sum(items);\n\tlog(total, "eur");\n\treturn total;\n}';
		const reply = JSON.stringify({
			changes: [
				{ op: 'setValue', line: 2, find: 'const total = sum(items)', text: 'const total = sum(items) * 2;' },
				{ op: 'replace', line: 3, text: 'log(total, "usd");' },
			]
		});
		assert.deepStrictEqual(resolveChanges(reply, DRAWING, { text: source, startLine: 1 }).changes.map(change => change.op), ['replace', 'replace']);
	});

	test('a statement added after the function\'s own line goes first in its body', () => {
		const reply = JSON.stringify({ changes: [{ op: 'insertAfter', line: 1, text: 'let sum = 0;' }, { op: 'remove', line: 1 }] });
		const resolved = resolveChanges(reply, DRAWING);
		assert.deepStrictEqual({ changes: resolved.changes, unresolved: resolved.unresolved.map(entry => entry.reason) }, {
			changes: [{ op: 'insertAfter', node: 'entry1', text: 'let sum = 0;' }],
			unresolved: ['no statement on line 1'],
		});
	});
});
