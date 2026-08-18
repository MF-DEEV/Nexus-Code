/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { findInBlueprint } from '../find';
import { blueprintsFromSource } from '../fromSource';
import { Blueprint } from '../model';

function only(code: string): Blueprint {
	return blueprintsFromSource('sample.ts', code)[0];
}

const SAMPLE = `
	function report(rows, out) {
		// the totals nobody reads
		const total = sum(rows);
		if (total > 0) {
			out.write(formatTotal(total));
		}
		return total;
	}
`;

suite('Nexus Blueprint - looking for something in a drawing', () => {

	// The node that writes `total` is titled after the call that produces it, so the word is found
	// on it in its comment - which is the honest answer, and says why the row came back.
	test('a word finds every statement that mentions it, in the order they are written', () => {
		assert.deepStrictEqual(
			findInBlueprint(only(SAMPLE), 'total').map(hit => [hit.title, hit.part, hit.text]),
			[
				['sum', 'comment', 'the totals nobody reads'],
				['>', 'value', 'total'],
				['branch', 'value', 'total'],
				['formatTotal', 'title', 'formatTotal'],
				['write', 'value', 'formatTotal'],
				['return', 'value', 'total'],
			]);
	});

	test('a second word narrows the answer rather than widening it', () => {
		const found = findInBlueprint(only(SAMPLE), 'total write');

		assert.deepStrictEqual(found.map(hit => hit.title), ['write']);
	});

	test('the comment a statement was written with is searched too', () => {
		assert.deepStrictEqual(
			findInBlueprint(only(SAMPLE), 'nobody').map(hit => [hit.title, hit.part, hit.text]),
			[['sum', 'comment', 'the totals nobody reads']]);
	});

	test('case does not matter and a blank query asks nothing', () => {
		assert.deepStrictEqual({
			shouting: findInBlueprint(only(SAMPLE), 'FORMATTOTAL').map(hit => hit.title),
			blank: findInBlueprint(only(SAMPLE), '   '),
		}, {
			shouting: ['formatTotal', 'write'],
			blank: [],
		});
	});

	// A pin's label is an abbreviation of the expression: searching only labels loses whatever is
	// past the cut, which is exactly where a distinguishing word tends to be.
	test('a word only present in the full expression is still found, on its own line', () => {
		const long = only('function f(a) {\n\tsend(a === undefined ? fallbackForMissingInput : a);\n}');
		const found = findInBlueprint(long, 'fallbackForMissingInput');

		assert.deepStrictEqual(found.map(hit => [hit.title, hit.part]), [['select', 'value'], ['send', 'value']]);
	});

	test('a hit carries the line, so the reader can find it in the text', () => {
		const found = findInBlueprint(only(SAMPLE), 'write');

		assert.deepStrictEqual(found.map(hit => ({ kind: hit.kind, line: hit.line })), [{ kind: 'call', line: 6 }]);
	});

	test('a term nobody wrote finds nothing at all', () => {
		assert.deepStrictEqual(findInBlueprint(only(SAMPLE), 'kangaroo'), []);
	});
});
