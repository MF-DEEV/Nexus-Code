/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { blueprintsFromSource } from '../fromSource';
import { PLACES_VERSION } from '../identity';
import { MAX_REROUTES, pointsFrom, reroutesFor, reroutesFrom, wireKey, withRoute } from '../reroutes';

const SOURCE = [
	'function f(a) {',
	'\tconst b = a * 2;',
	'\tlog(b);',
	'}',
].join('\n');

suite('Nexus Blueprint - the knots a wire is pulled through', () => {

	test('a route survives an edit that renumbers every node, because it is kept by what the ends are', () => {
		const before = blueprintsFromSource('sample.ts', SOURCE)[0];
		const index = before.wires.findIndex(wire => wire.kind === 'data' && before.nodes.find(node => node.id === wire.to.node)?.title === 'log');
		const routes = withRoute(before, {}, index, [{ x: 10, y: 20 }]);

		const after = blueprintsFromSource('sample.ts', `function f(a) {\n\tstart();\n${SOURCE.split('\n').slice(1).join('\n')}`)[0];
		const drawn = reroutesFor(after, routes);
		const moved = after.wires.findIndex(wire => wireKey(after, wire) === wireKey(before, before.wires[index]));
		assert.deepStrictEqual(drawn, { [String(moved)]: [{ x: 10, y: 20 }] });
	});

	test('no points takes the route away, and routes of wires that are gone are dropped', () => {
		const blueprint = blueprintsFromSource('sample.ts', SOURCE)[0];
		const routes = withRoute(blueprint, { 'gone#x>gone#y': [{ x: 1, y: 1 }] }, 0, [{ x: 5, y: 5 }]);
		assert.deepStrictEqual([Object.keys(routes).length, Object.keys(withRoute(blueprint, routes, 0, [])).length], [1, 0]);
	});

	test('what is read back from storage or the canvas is only ever a short list of finite points', () => {
		assert.deepStrictEqual({
			good: pointsFrom([{ x: 1, y: 2 }]),
			notFinite: pointsFrom([{ x: NaN, y: 2 }]),
			notList: pointsFrom({ x: 1 }),
			tooMany: pointsFrom(new Array(MAX_REROUTES + 1).fill({ x: 0, y: 0 })),
			otherLayout: reroutesFrom({ version: PLACES_VERSION - 1, wires: { k: [{ x: 1, y: 1 }] } }),
			thisLayout: reroutesFrom({ version: PLACES_VERSION, wires: { k: [{ x: 1, y: 1 }], empty: [] } }),
		}, {
			good: [{ x: 1, y: 2 }],
			notFinite: undefined,
			notList: undefined,
			tooMany: undefined,
			otherLayout: {},
			thisLayout: { k: [{ x: 1, y: 1 }] },
		});
	});
});
