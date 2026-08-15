/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { blueprintsFromSource } from '../fromSource';
import { findByKey, nodeKey, PLACES_VERSION, placesFrom } from '../identity';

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
