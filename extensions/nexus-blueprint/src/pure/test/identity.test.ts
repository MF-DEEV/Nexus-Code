/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { blueprintsFromSource } from '../fromSource';
import { blueprintKey, findByKey, nodeKey, PLACES_VERSION, placesFrom } from '../identity';

const SAMPLE = 'function f(a) {\n\tsend(a);\n\tsend(a);\n\treturn a;\n}';

suite('Nexus Blueprint - naming a node so it survives the file changing', () => {

	test('two statements that look alike are told apart by their order', () => {
		const blueprint = blueprintsFromSource('sample.ts', SAMPLE)[0];
		const keys = blueprint.nodes.map(node => nodeKey(blueprint, node));

		assert.deepStrictEqual({
			keys,
			foundAgain: keys.map(key => findByKey(blueprint, key)?.id),
			nothingNamesNothing: findByKey(blueprint, 'call:missing:0'),
		}, {
			keys: ['entry:f:0', 'call:send:0', 'call:send:1', 'return:return:0'],
			foundAgain: blueprint.nodes.map(node => node.id),
			nothingNamesNothing: undefined,
		});
	});

	// Positions only mean anything next to the ones laid out around them. Kept across a change to
	// the layout, a few remembered nodes sit where the old arrangement put them and the rest are
	// somewhere new, which is a drawing of boxes on top of each other.
	test('positions remembered by an older arrangement are not read back', () => {
		const places = { 'call:send:0': { x: 10, y: 20 } };

		assert.deepStrictEqual({
			ours: placesFrom({ version: PLACES_VERSION, places }),
			older: placesFrom({ version: PLACES_VERSION - 1, places }),
			fromBeforeThereWasAVersion: placesFrom(places),
			nonsense: [placesFrom(undefined), placesFrom(null), placesFrom(7), placesFrom({ version: PLACES_VERSION })],
			halfAPoint: placesFrom({ version: PLACES_VERSION, places: { a: { x: 1 }, b: { x: 1, y: 'high' }, c: { x: 1, y: 2 } } }),
		}, {
			ours: places,
			older: {},
			fromBeforeThereWasAVersion: {},
			nonsense: [{}, {}, {}, {}],
			halfAPoint: { c: { x: 1, y: 2 } },
		});
	});
});

suite('Nexus Blueprint - naming one function among many', () => {

	// A file with several classes holds several functions called `constructor`. Keyed by name they
	// would share one set of remembered positions, and changes meant for one would be planned
	// against another - the same shape of bug, one silent and one not.
	test('functions sharing a name are told apart by their order', () => {
		const blueprints = blueprintsFromSource('sample.ts', [
			'class A { constructor() { first(); } }',
			'class B { constructor() { second(); } }',
			'function plain() { third(); }',
		].join('\n'));

		assert.deepStrictEqual({
			keys: blueprints.map(blueprint => blueprintKey(blueprints, blueprint)),
			eachIsItsOwn: new Set(blueprints.map(blueprint => blueprintKey(blueprints, blueprint))).size === blueprints.length,
		}, {
			keys: ['constructor:0', 'constructor:1', 'plain:0'],
			eachIsItsOwn: true,
		});
	});
});
