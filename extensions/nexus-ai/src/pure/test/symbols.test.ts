/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { Declared, FoundSymbol, nearestSymbol, rankSymbols } from '../symbols';

const CLASS = 4;
const METHOD = 5;
const PROPERTY = 6;
const FUNCTION = 11;
const VARIABLE = 12;

function found(name: string, kind: number, path: string, line = 1, container?: string): FoundSymbol {
	return { name, kind, path, line, ...(container ? { container } : {}) };
}

suite('Nexus AI - a function or a class named by its name', () => {

	// A language server matches fuzzily, so what it hands back for `@cart` includes names that merely
	// have those letters in them. The list is cut to what the reader could have meant, best first.
	test('what was typed exactly, then what starts with it, then what holds it', () => {
		const answered = [
			found('calculateRemainingTax', FUNCTION, 'src/tax.ts'),
			found('shoppingCart', VARIABLE, 'src/state.ts'),
			found('CartItem', CLASS, 'src/cart/item.ts'),
			found('cart', VARIABLE, 'src/cart/index.ts'),
			found('Cart', CLASS, 'src/cart/cart.ts'),
			found('cartTotal', FUNCTION, 'src/cart/total.ts'),
			found('cartLabel', PROPERTY, 'src/cart/view.ts'),
			found('Cart', CLASS, 'node_modules/shop/cart.d.ts'),
		];
		assert.deepStrictEqual(rankSymbols('cart', answered, 10).map(one => `${one.name} ${one.path}`), [
			// Exactly the name: the class before the variable of the same name.
			'Cart src/cart/cart.ts',
			'cart src/cart/index.ts',
			'CartItem src/cart/item.ts',
			'cartTotal src/cart/total.ts',
			'shoppingCart src/state.ts',
		]);
	});

	// TypeScript's own labels: every function and method is `name()`. Compared as written, the method
	// the reader typed exactly ranked below a variable of the same name.
	test('a signature in the label does not stop an exact name from being exact', () => {
		assert.deepStrictEqual(rankSymbols('total', [
			found('totalize()', FUNCTION, 'src/a.ts'),
			found('total', VARIABLE, 'src/b.ts'),
			found('total()', METHOD, 'src/cart.ts', 20, 'Cart'),
		]).map(one => one.name), ['total()', 'total', 'totalize()']);
	});

	test('nothing typed is nothing offered, the same declaration twice is one, and the list stops', () => {
		const twice = [found('checkout', FUNCTION, 'src/a.ts', 3), found('checkout', FUNCTION, 'src/a.ts', 3), found('checkoutAll', FUNCTION, 'src/a.ts', 9)];
		assert.deepStrictEqual({
			empty: rankSymbols('  ', twice),
			once: rankSymbols('checkout', twice).length,
			capped: rankSymbols('checkout', twice, 1).map(one => one.line),
			method: rankSymbols('total', [found('total', METHOD, 'src/cart.ts', 20, 'Cart')])[0].container,
		}, { empty: [], once: 2, capped: [3], method: 'Cart' });
	});

	// What a pill means when the message is sent, in the file as it is then.
	test('a pill finds its declaration by name, wherever it has moved to', () => {
		const outline: Declared[] = [
			{ name: 'total', container: 'Order', start: 5, end: 9 },
			{ name: 'checkout', start: 40, end: 70 },
			{ name: 'total', container: 'Cart', start: 80, end: 88 },
			{ name: 'total', container: 'Cart', start: 120, end: 124 },
		];
		assert.deepStrictEqual({
			// Chosen at line 12, and forty lines have been written above it since.
			moved: nearestSymbol(outline, 'checkout', undefined, 12),
			byContainer: nearestSymbol(outline, 'total', 'Cart', 1)?.start,
			// Two of the same name in the same container: the one nearest where it was.
			nearest: nearestSymbol(outline, 'total', 'Cart', 118)?.start,
			// A container that is no longer there does not lose the name.
			containerGone: nearestSymbol(outline, 'total', 'Basket', 6)?.start,
			signature: nearestSymbol([{ name: 'total(int)', start: 3, end: 4 }], 'total', undefined, 1)?.start,
			gone: nearestSymbol(outline, 'pay', undefined, 40),
			// A name that is all bracket is a whole name, not an empty one every other matches.
			anonymous: nearestSymbol([{ name: '<unknown>', start: 1, end: 2 }], '(anonymous)', undefined, 1),
		}, {
			moved: { name: 'checkout', start: 40, end: 70 },
			byContainer: 80,
			nearest: 120,
			containerGone: 5,
			signature: 3,
			gone: undefined,
			anonymous: undefined,
		});
	});
});
