/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { ArrangeMode, arrangeNodes, Placed } from '../arrange';
import { NodePins } from '../layout';
import { Wire } from '../model';

const BOXES: Placed[] = [
	{ id: 'a', x: 0, y: 0, width: 100, height: 60 },
	{ id: 'b', x: 200, y: 30, width: 140, height: 40 },
	{ id: 'c', x: 500, y: 90, width: 100, height: 80 },
];

/** One output on the right edge, one input on the left, both a third of the way down. */
const PINS: Record<string, NodePins> = {
	a: { in: {}, out: { out: { x: 100, y: 20, axis: 'x' } } },
	b: { in: { in: { x: 0, y: 10, axis: 'x' } }, out: { out: { x: 140, y: 10, axis: 'x' } } },
	c: { in: { in: { x: 0, y: 50, axis: 'x' } }, out: {} },
};

const WIRES: Wire[] = [
	{ from: { node: 'a', pin: 'out' }, to: { node: 'b', pin: 'in' }, kind: 'exec' },
	{ from: { node: 'b', pin: 'out' }, to: { node: 'c', pin: 'in' }, kind: 'exec' },
];

function run(mode: ArrangeMode, selection = ['a', 'b', 'c']): Record<string, { x: number; y: number }> {
	return arrangeNodes({ boxes: BOXES, pins: PINS, wires: WIRES, selection, mode });
}

suite('Nexus Blueprint - tidying up by hand', () => {

	test('an edge alignment goes to the far edge of the selection', () => {
		assert.deepStrictEqual({
			top: run('top'),
			bottom: run('bottom'),
			left: run('left'),
			right: run('right'),
		}, {
			top: { b: { x: 200, y: 0 }, c: { x: 500, y: 0 } },
			bottom: { a: { x: 0, y: 110 }, b: { x: 200, y: 130 } },
			left: { b: { x: 0, y: 30 }, c: { x: 0, y: 90 } },
			right: { a: { x: 500, y: 0 }, b: { x: 460, y: 30 } },
		});
	});

	test('centring puts the middles on one line', () => {
		const middle = run('middle');
		const centre = run('centre');
		const at = new Map(BOXES.map(box => [box.id, box]));
		const lines = (moved: Record<string, { x: number; y: number }>, axis: 'x' | 'y') =>
			[...new Set(BOXES.map(box => {
				const point = moved[box.id] ?? box;
				return Math.round(point[axis] + (axis === 'y' ? at.get(box.id)!.height : at.get(box.id)!.width) / 2);
			}))];

		assert.deepStrictEqual({ middle: lines(middle, 'y'), centre: lines(centre, 'x') }, { middle: [70], centre: [290] });
	});

	// An even share of what is left over is a negative one once the boxes are wider than the ground
	// they stand on, and the drawing would come out a pile with no wire visible between anything.
	test('spacing out never pushes one box under another', () => {
		const crowded: Placed[] = [
			{ id: 'a', x: 0, y: 0, width: 200, height: 40 },
			{ id: 'b', x: 60, y: 0, width: 200, height: 40 },
			{ id: 'c', x: 120, y: 0, width: 200, height: 40 },
		];
		const moved = arrangeNodes({ boxes: crowded, pins: PINS, wires: WIRES, selection: ['a', 'b', 'c'], mode: 'distributeHorizontally' });
		const at = crowded.map(box => ({ ...box, ...(moved[box.id] ?? {}) }));

		assert.deepStrictEqual(
			[at[1].x - (at[0].x + at[0].width), at[2].x - (at[1].x + at[1].width)],
			[120, 120]);
	});

	test('distributing leaves the ends alone and evens the gaps between the rest', () => {
		const moved = run('distributeHorizontally');
		const at = new Map(BOXES.map(box => [box.id, { ...box, ...(moved[box.id] ?? {}) }]));
		const order = ['a', 'b', 'c'].map(id => at.get(id)!);

		assert.deepStrictEqual({
			endsHeldStill: [moved.a, moved.c],
			gaps: [order[1].x - (order[0].x + order[0].width), order[2].x - (order[1].x + order[1].width)],
		}, {
			endsHeldStill: [undefined, undefined],
			gaps: [130, 130],
		});
	});

	// The point of straightening: the wire between two nodes comes out flat.
	test('straightening lines the pins of a wire up with each other', () => {
		const moved = run('straighten');
		const at = new Map(BOXES.map(box => [box.id, { ...box, ...(moved[box.id] ?? {}) }]));
		const pinY = (node: string, pin: 'in' | 'out') => at.get(node)!.y + PINS[node][pin][pin].y;

		assert.deepStrictEqual({
			firstWire: [pinY('a', 'out'), pinY('b', 'in')],
			secondWire: [pinY('b', 'out'), pinY('c', 'in')],
			leftmostHeldStill: moved.a,
			nothingMovedSideways: [at.get('b')!.x, at.get('c')!.x],
		}, {
			firstWire: [20, 20],
			secondWire: [20, 20],
			leftmostHeldStill: undefined,
			nothingMovedSideways: [200, 500],
		});
	});

	test('a node nothing reaches is left where it is', () => {
		const loose: Placed[] = [...BOXES, { id: 'd', x: 700, y: 400, width: 90, height: 30 }];
		const moved = arrangeNodes({ boxes: loose, pins: PINS, wires: WIRES, selection: ['a', 'b', 'c', 'd'], mode: 'straighten' });

		assert.deepStrictEqual(moved.d, undefined);
	});

	test('one node is already aligned with itself, and a gesture that changes nothing writes nothing', () => {
		assert.deepStrictEqual({
			alone: run('top', ['b']),
			none: run('top', []),
			alreadyThere: arrangeNodes({
				boxes: [BOXES[0], { ...BOXES[1], y: 0 }],
				pins: PINS, wires: WIRES, selection: ['a', 'b'], mode: 'top',
			}),
		}, { alone: {}, none: {}, alreadyThere: {} });
	});

	test('only what was picked out moves', () => {
		assert.deepStrictEqual(run('top', ['a', 'c']), { c: { x: 500, y: 0 } });
	});
});
