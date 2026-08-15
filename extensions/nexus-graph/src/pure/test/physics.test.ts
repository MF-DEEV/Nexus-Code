/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { PULL_FALLOFF, pullWeights } from '../physics';

/** a - b - c - d - e, plus f hanging off b, and g attached to nothing. */
const CHAIN = [
	{ source: 'a', target: 'b' },
	{ source: 'b', target: 'c' },
	{ source: 'c', target: 'd' },
	{ source: 'd', target: 'e' },
	{ source: 'f', target: 'b' },
];

suite('Nexus Graph - what a dragged node pulls', () => {

	// Direction is deliberately ignored: f imports b, b imports c, and dragging b has to move
	// both. A dependency you cannot feel is a dependency the drawing did not show you.
	test('each ring follows less than the one inside it, whichever way the edges point', () => {
		assert.deepStrictEqual(pullWeights(CHAIN, 'b'), {
			a: PULL_FALLOFF[0],
			c: PULL_FALLOFF[0],
			f: PULL_FALLOFF[0],
			d: PULL_FALLOFF[1],
			e: PULL_FALLOFF[2],
		});
	});

	// The node under the pointer is not sprung towards anything - it goes where the pointer goes -
	// and a node reached by two paths takes the shorter one rather than the sum of both.
	test('the dragged node is not in the result, and the nearest path wins', () => {
		const diamond = [
			{ source: 'a', target: 'b' },
			{ source: 'a', target: 'c' },
			{ source: 'b', target: 'd' },
			{ source: 'c', target: 'd' },
		];

		assert.deepStrictEqual(pullWeights(diamond, 'a'), {
			b: PULL_FALLOFF[0],
			c: PULL_FALLOFF[0],
			d: PULL_FALLOFF[1],
		});
	});

	test('past the falloff nothing moves, and a graph with no edges moves nothing at all', () => {
		assert.deepStrictEqual({
			beyondReach: pullWeights(CHAIN, 'a')['e'],
			detached: pullWeights(CHAIN, 'g'),
			edgeless: pullWeights([], 'a'),
			oneRingOnly: pullWeights(CHAIN, 'b', [0.5]),
		}, {
			beyondReach: undefined,
			detached: {},
			edgeless: {},
			oneRingOnly: { a: 0.5, c: 0.5, f: 0.5 },
		});
	});

	// A node joined to itself would be sprung towards its own moving position for as long as the
	// drag lasts, which is a node that never settles.
	test('a self-edge pulls nothing', () => {
		assert.deepStrictEqual(pullWeights([{ source: 'a', target: 'a' }, { source: 'a', target: 'b' }], 'a'), {
			b: PULL_FALLOFF[0],
		});
	});
});
