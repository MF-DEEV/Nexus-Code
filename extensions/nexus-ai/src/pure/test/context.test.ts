/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { BlueprintDto } from '../../api/nexusBlueprint';
import { assembleContext, describeCode, describeFunction, describeNeighbourhood } from '../context';

const node = (over: Partial<BlueprintDto['nodes'][number]>): BlueprintDto['nodes'][number] => ({
	id: 'n', kind: 'call', title: 'x', startLine: 1, endLine: 1, value: false, values: [], produces: [], ...over,
});

/** A function with a loop and a branch, so nesting has something to show. */
const CHECKOUT: BlueprintDto = {
	name: 'checkout',
	key: 'checkout:0',
	startLine: 1,
	endLine: 12,
	coverage: 1,
	nodes: [
		node({ id: 'e', kind: 'entry', title: 'checkout', startLine: 1, endLine: 12, produces: ['cart', 'user'] }),
		node({ id: 'n1', kind: 'call', title: 'list', startLine: 2, endLine: 2, values: [{ pin: 'target', name: 'cart', text: 'cart' }], produces: ['items'] }),
		node({ id: 'n2', kind: 'set', title: 'total', startLine: 3, endLine: 3, values: [{ pin: 'value', name: '0', text: '0' }], produces: ['total'] }),
		node({ id: 'n3', kind: 'loop', title: 'for each', startLine: 4, endLine: 6, values: [{ pin: 'over', name: 'items', text: 'items' }], produces: ['item'] }),
		node({ id: 'n4', kind: 'set', title: 'total', startLine: 5, endLine: 5, values: [{ pin: 'value', name: 'item.price', text: 'item.price' }], produces: ['total'] }),
		node({ id: 'n5', kind: 'branch', title: 'branch', startLine: 7, endLine: 10, values: [{ pin: 'condition', name: 'total > user.limit', text: 'total > user.limit' }] }),
		node({ id: 'n6', kind: 'return', title: 'return', startLine: 8, endLine: 8, values: [{ pin: 'value', name: 'null', text: 'null' }], note: 'over the limit' }),
		node({ id: 'n7', kind: 'return', title: 'return', startLine: 11, endLine: 11, values: [{ pin: 'value', name: 'total', text: 'total' }] }),
	],
};

suite('Nexus AI - what the assistant is told about the code', () => {

	// A wall of indented text is exactly what a model reads badly; the order things run in and what
	// sits inside what is the part the editor already knows and can simply state.
	test('a function is described as steps, nested the way the code nests', () => {
		assert.strictEqual(describeFunction(CHECKOUT, 4000), [
			'Function checkout, lines 1-12:',
			'  takes cart, user',
			'  2: call list with cart -> items',
			'  3: set total = 0',
			'  4: for each over items as item',
			'    5: set total = item.price',
			'  7: if total > user.limit',
			'    8: return null   // over the limit',
			'  11: return total',
		].join('\n'));
	});

	test('a function too long for the budget says how much it left out', () => {
		const described = describeFunction(CHECKOUT, 150);

		assert.deepStrictEqual({
			startsTheSame: described.startsWith('Function checkout, lines 1-12:'),
			withinBudget: described.length < 260,
			saysWhatIsMissing: /and \d+ more statements/.test(described),
		}, {
			startsTheSame: true,
			withinBudget: true,
			saysWhatIsMissing: true,
		});
	});

	test('a file is placed among the ones that reach it', () => {
		assert.strictEqual(describeNeighbourhood({
			file: 'src/checkout.ts',
			imports: ['src/gateway.ts', 'src/mailer.ts'],
			importedBy: ['src/orders.ts'],
		}, 400), [
			'src/checkout.ts in this workspace:',
			'  imports: src/gateway.ts, src/mailer.ts',
			'  imported by: src/orders.ts',
		].join('\n'));
	});

	test('nothing on either side is said plainly rather than left blank', () => {
		assert.strictEqual(describeNeighbourhood({ file: 'a.ts', imports: [], importedBy: [] }, 400), [
			'a.ts in this workspace:',
			'  imports: nothing',
			'  imported by: nothing',
		].join('\n'));
	});

	test('the code is still sent, and says so when it was cut', () => {
		const long = 'x'.repeat(500);

		assert.deepStrictEqual({
			whole: describeCode('a.ts', 'ts', 'let a = 1;', 400),
			cutSaysSo: describeCode('a.ts', 'ts', long, 200).startsWith('a.ts (truncated):'),
			cutFits: describeCode('a.ts', 'ts', long, 200).length <= 200 + 20,
		}, {
			whole: 'a.ts:\n```ts\nlet a = 1;\n```',
			cutSaysSo: true,
			cutFits: true,
		});
	});

	// The parts are given in the order they are worth having, so a small budget keeps the structure
	// and loses the wall of source rather than the other way round.
	test('assembling keeps what fits, in order, and names what it dropped', () => {
		const parts = [
			{ title: 'function', body: 'A'.repeat(40) },
			{ title: 'workspace', body: 'B'.repeat(40) },
			{ title: 'code', body: 'C'.repeat(400) },
		];
		const assembled = assembleContext(parts, 120);

		assert.deepStrictEqual({
			included: assembled.included,
			dropped: assembled.dropped,
			joined: assembled.text.includes('\n\n'),
			withinBudget: assembled.text.length <= 120,
		}, {
			included: ['function', 'workspace'],
			dropped: ['code'],
			joined: true,
			withinBudget: true,
		});
	});

	test('an empty part is not a part', () => {
		const assembled = assembleContext([{ title: 'function', body: '' }, { title: 'code', body: 'x' }], 100);

		assert.deepStrictEqual({ included: assembled.included, dropped: assembled.dropped, text: assembled.text }, {
			included: ['code'], dropped: [], text: 'x',
		});
	});
});
