/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { computeMetrics, entryPoints, findCycles, idsInCycles, importanceTier, isolatedIds, neighbourhood } from '../analysis';
import { DependencyGraph } from '../graph';

function graph(pairs: [string, string][], extra: string[] = []): DependencyGraph {
	const ids = new Set<string>(extra);
	for (const [source, target] of pairs) {
		ids.add(source);
		ids.add(target);
	}
	return {
		nodes: [...ids].map(id => ({
			id,
			label: id.split('/').pop()!,
			folder: id.includes('/') ? id.slice(0, id.indexOf('/')) : '.',
		})),
		edges: pairs.map(([source, target]) => ({ source, target, kind: 'import' as const, specifier: `./${target}` })),
		truncated: false,
	};
}

suite('Nexus Graph - analysis', () => {

	test('fan-in and fan-out count the edges each way', () => {
		const metrics = computeMetrics(graph([['a', 'shared'], ['b', 'shared'], ['shared', 'c']]));

		assert.deepStrictEqual(
			['a', 'b', 'shared', 'c'].map(id => [id, metrics.get(id)!.fanIn, metrics.get(id)!.fanOut]),
			[['a', 0, 1], ['b', 0, 1], ['shared', 2, 1], ['c', 1, 0]],
		);
	});

	test('importance tiers step at the documented fan-in thresholds', () => {
		assert.deepStrictEqual(
			[0, 2, 3, 7, 8, 40].map(importanceTier),
			[0, 0, 1, 1, 2, 2],
		);
	});

	test('cycles are reported as whole strongly connected components, largest first', () => {
		const cycles = findCycles(graph([
			['a', 'b'], ['b', 'c'], ['c', 'a'],
			['x', 'y'], ['y', 'x'],
			['lone', 'a'],
		]));

		assert.deepStrictEqual({
			cycles,
			members: [...idsInCycles(cycles)].sort(),
		}, {
			cycles: [['a', 'b', 'c'], ['x', 'y']],
			members: ['a', 'b', 'c', 'x', 'y'],
		});
	});

	test('an acyclic graph, however tangled, reports no cycles', () => {
		assert.deepStrictEqual(
			findCycles(graph([['a', 'b'], ['a', 'c'], ['b', 'd'], ['c', 'd'], ['a', 'd']])),
			[],
		);
	});

	test('a long chain does not overflow the stack', () => {
		const pairs: [string, string][] = [];
		for (let index = 0; index < 5000; index++) {
			pairs.push([`n${index}`, `n${index + 1}`]);
		}
		pairs.push(['n5000', 'n0']);

		assert.strictEqual(findCycles(graph(pairs)).length, 1);
	});

	test('files with no dependency either way are reported as isolated', () => {
		assert.deepStrictEqual(
			[...isolatedIds(graph([['a', 'b']], ['config.js', 'notes.ts']))].sort(),
			['config.js', 'notes.ts'],
		);
	});

	test('a neighbourhood walks both directions and grows with depth', () => {
		const chain = graph([['a', 'b'], ['b', 'c'], ['c', 'd']]);

		assert.deepStrictEqual({
			depth0: [...neighbourhood(chain, 'b', 0)].sort(),
			depth1: [...neighbourhood(chain, 'b', 1)].sort(),
			depth2: [...neighbourhood(chain, 'b', 2)].sort(),
		}, {
			depth0: ['b'],
			depth1: ['a', 'b', 'c'],
			depth2: ['a', 'b', 'c', 'd'],
		});
	});

	test('entry points are the files nobody imports that import something themselves', () => {
		assert.deepStrictEqual(
			entryPoints(graph([['main.ts', 'lib.ts'], ['cli.ts', 'lib.ts']], ['README.ts'])),
			['cli.ts', 'main.ts'],
		);
	});
});
