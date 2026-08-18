/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { blueprintsFromSource } from '../fromSource';
import { Blueprint } from '../model';
import { enclosingStatement, nameIntroducedAfter, namesInScopeAt } from '../scope';

const SOURCE = [
	`import { format } from './format';`,
	'',
	'const RATE = 3;',
	'',
	'function bill(items, customer) {',
	'\tconst total = sum(items);',
	'\tfor (const item of items) {',
	'\t\tnote(item);',
	'\t}',
	'\ttry {',
	'\t\tsend(total);',
	'\t} catch (failure) {',
	'\t\treport(failure);',
	'\t}',
	'\tconst tax = total * RATE;',
	'\treturn tax;',
	'}',
].join('\n');

function billing(): Blueprint {
	return blueprintsFromSource('sample.ts', SOURCE).find(one => one.name === 'bill')!;
}

/** What could be read at the statement whose node says this. */
function atStatement(title: string): string[] {
	const blueprint = billing();
	const node = blueprint.nodes.find(one => one.title === title)!;
	return namesInScopeAt(blueprint, node.span.start).map(one => `${one.name} (${one.from})`);
}

suite('Nexus Blueprint - what a name means at a point', () => {

	// The graph already knows every name the function introduces: a parameter leaves the entry node,
	// a const leaves the node that sets it, an element leaves the loop, an error leaves the catch.
	// So this needs no type checker - and it is what lets the palette offer real names.
	test('everything handed out before a statement can be read at it', () => {
		assert.deepStrictEqual(atStatement('tax'), [
			'items (parameter)',
			'customer (parameter)',
			'total (line 6)',
			'item (loop element, line 7)',
			'failure (caught error, line 10)',
			'format (from this file)',
			'RATE (from this file)',
			'bill (from this file)',
		]);
	});

	// A name introduced further down parses perfectly well where it is not yet a value, and then
	// throws the moment the line runs. That is the break the parser cannot see, so it is refused
	// here instead.
	test('a name introduced later is not in scope yet, and is reported when read', () => {
		const blueprint = billing();
		// `const total = sum(items)` draws as the call that produces it, so the node is `sum` and
		// `total` is the name on its output pin.
		const early = blueprint.nodes.find(one => one.title === 'sum')!;

		assert.deepStrictEqual({
			atTheFirstStatement: atStatement('sum').map(one => one.split(' ')[0]),
			readingOneFromLater: nameIntroducedAfter(blueprint, 'tax + 1', early.span.start),
			readingOneFromBefore: nameIntroducedAfter(blueprint, 'items', early.span.start),
		}, {
			atTheFirstStatement: ['items', 'customer', 'format', 'RATE', 'bill'],
			readingOneFromLater: 'tax',
			readingOneFromBefore: undefined,
		});
	});

	// Inside `const tax = total * RATE` the name `tax` is not yet a value: offering it would offer
	// something that does not exist until the line it is on has finished running.
	test('a statement does not offer the name it is itself introducing', () => {
		const blueprint = billing();
		const multiply = blueprint.nodes.find(one => one.title === '*')!;
		const statement = enclosingStatement(blueprint, multiply)!;

		assert.deepStrictEqual({
			statementIs: statement.title,
			offered: namesInScopeAt(blueprint, statement.span.start).map(one => one.name).includes('tax'),
		}, {
			statementIs: 'tax',
			offered: false,
		});
	});

	test('what the file brings in and declares is in scope in every function of it', () => {
		assert.deepStrictEqual(
			billing().fileNames,
			['format', 'RATE', 'bill']);
	});
});
