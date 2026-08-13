/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { HEADER_COLORS, PIN_COLORS, pinType } from '../palette';

suite('Nexus Blueprint - colours', () => {

	// These are the colours a Blueprint reader already knows by sight, so they are pinned here:
	// a boolean is dark red, an object is that particular blue, a collection is gold.
	test('a pin type keeps the colour the engine gives it', () => {
		assert.deepStrictEqual({
			exec: PIN_COLORS.exec,
			boolean: PIN_COLORS.boolean,
			integer: PIN_COLORS.integer,
			number: PIN_COLORS.number,
			string: PIN_COLORS.string,
			object: PIN_COLORS.object,
			struct: PIN_COLORS.struct,
			array: PIN_COLORS.array,
		}, {
			exec: '#ffffff',
			boolean: '#940000',
			integer: '#24d7b7',
			number: '#a0ff47',
			string: '#ff00d3',
			object: '#00a8f4',
			struct: '#005aca',
			array: '#ffc927',
		});
	});

	test('every node kind has a header colour', () => {
		const kinds = ['entry', 'call', 'set', 'branch', 'switch', 'loop', 'try', 'jump', 'return', 'throw', 'code'];

		assert.deepStrictEqual(kinds.filter(kind => !/^#[0-9a-f]{6}$/.test(HEADER_COLORS[kind] ?? '')), []);
	});

	test('a value is coloured by what it looks like, since nothing here has a type checker', () => {
		const of = (text: string) => pinType({ kind: 'data', text });

		assert.deepStrictEqual({
			exec: pinType({ kind: 'exec' }),
			trueLiteral: of('true'),
			comparison: of('a === b'),
			negation: of('!ready'),
			whole: of('42'),
			fractional: of('1.5'),
			text: of('"hello"'),
			template: of('`hi ${name}`'),
			list: of('[1, 2]'),
			shape: of('{ a: 1 }'),
			call: of('load(source)'),
			nothing: of(''),
			declaredType: pinType({ kind: 'data', type: 'boolean', text: 'flag' }),
		}, {
			exec: 'exec',
			trueLiteral: 'boolean',
			comparison: 'boolean',
			negation: 'boolean',
			whole: 'integer',
			fractional: 'number',
			text: 'string',
			template: 'string',
			list: 'array',
			shape: 'struct',
			call: 'object',
			nothing: 'unknown',
			declaredType: 'boolean',
		});
	});
});
