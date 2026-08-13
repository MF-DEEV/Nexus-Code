/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { HEADER_FAMILIES, PIN_FAMILIES, pinType } from '../palette';

suite('Nexus Blueprint - colour families', () => {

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

	// The stylesheet binds one custom property per family, so a family it has never heard of
	// resolves to nothing and the pin comes out invisible.
	test('every family a pin can be given is one the stylesheet paints', () => {
		const samples = ['', 'true', '42', '1.5', '"x"', '[1]', '{a:1}', 'load(x)', 'a === b'];
		const produced = new Set(samples.map(text => pinType({ kind: 'data', text })));
		produced.add(pinType({ kind: 'exec' }));

		assert.deepStrictEqual([...produced].filter(family => !PIN_FAMILIES.includes(family as never)), []);
	});

	test('every node kind wears a family, and kinds that mean the same thing share one', () => {
		const kinds = ['entry', 'call', 'set', 'branch', 'switch', 'loop', 'try', 'jump', 'return', 'throw', 'code'];

		assert.deepStrictEqual({
			missing: kinds.filter(kind => !HEADER_FAMILIES[kind]),
			choice: HEADER_FAMILIES.branch === HEADER_FAMILIES.switch,
			failure: HEADER_FAMILIES.try === HEADER_FAMILIES.throw,
			plain: HEADER_FAMILIES.jump === HEADER_FAMILIES.return,
			callIsItsOwn: HEADER_FAMILIES.call !== HEADER_FAMILIES.set,
		}, {
			missing: [],
			choice: true,
			failure: true,
			plain: true,
			callIsItsOwn: true,
		});
	});
});
