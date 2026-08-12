/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { blueprintsFromSource } from '../fromSource';
import { Box, layoutBlueprint, nodeSize } from '../layout';
import { Blueprint } from '../model';

function only(code: string): Blueprint {
	return blueprintsFromSource('sample.ts', code)[0];
}

function overlapping(boxes: readonly Box[]): string[] {
	const clashes: string[] = [];
	for (let i = 0; i < boxes.length; i++) {
		for (let j = i + 1; j < boxes.length; j++) {
			const a = boxes[i];
			const b = boxes[j];
			if (a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height) {
				clashes.push(`${a.id}/${b.id}`);
			}
		}
	}
	return clashes;
}

/** Only axis-aligned segments are produced, so an overlap test is enough. */
function segmentCrossesBox(a: { x: number; y: number }, b: { x: number; y: number }, box: Box): boolean {
	const left = Math.min(a.x, b.x);
	const right = Math.max(a.x, b.x);
	const top = Math.min(a.y, b.y);
	const bottom = Math.max(a.y, b.y);
	return left < box.x + box.width && box.x < right && top < box.y + box.height && box.y < bottom;
}

const NESTED = `
	function classify(items, flag) {
		const first = items[0];
		if (flag) {
			warn(first);
			for (const item of items) {
				visit(item);
			}
		} else {
			note(first);
		}
		return first;
	}
`;

suite('Nexus Blueprint - laying out the canvas', () => {

	test('nesting indents: what a branch contains sits deeper than the branch', () => {
		const blueprint = only(NESTED);
		const layout = layoutBlueprint(blueprint);
		const depth = new Map(layout.boxes.map(box => [box.id, box.depth]));
		const named = (title: string) => blueprint.nodes.filter(node => node.title === title).map(node => depth.get(node.id));

		assert.deepStrictEqual({
			entry: named('classify'),
			branch: named('branch'),
			insideThen: named('warn'),
			loop: named('for each'),
			insideLoop: named('visit'),
			insideElse: named('note'),
			afterRejoin: named('return'),
		}, {
			entry: [0],
			branch: [0],
			insideThen: [1],
			loop: [1],
			insideLoop: [2],
			insideElse: [1],
			// Back at the function's level: what follows an `if` is not inside it, however the
			// execution wires happen to rejoin.
			afterRejoin: [0],
		});
	});

	test('no two boxes ever overlap', () => {
		const cases = [NESTED, 'function f() {}', 'function g(a) { try { x(a); } catch (e) { y(e); } finally { z(); } }'];

		assert.deepStrictEqual(cases.map(code => overlapping(layoutBlueprint(only(code)).boxes)), [[], [], []]);
	});

	test('a box is tall enough for its pins and wide enough for its longest row', () => {
		const many = only('function f(alpha, beta) {\n\tsendSomethingRatherLong(alpha, beta);\n}').nodes[1];
		const few = only('function g() {\n\ttick();\n}').nodes[1];
		const short = only('function h(a) {\n\tgo(a);\n}').nodes[1];

		assert.deepStrictEqual({
			tallerWithMorePins: nodeSize(many).height > nodeSize(few).height,
			widerWithLongerLabels: nodeSize(many).width > nodeSize(short).width,
			shortOnesStillReadable: nodeSize(few).width >= 140,
			everyBoxPositive: layoutBlueprint(only(NESTED)).boxes.every(box => box.width > 0 && box.height > 0),
		}, {
			tallerWithMorePins: true,
			widerWithLongerLabels: true,
			shortOnesStillReadable: true,
			everyBoxPositive: true,
		});
	});

	test('every wire starts and ends inside the boxes it joins', () => {
		const blueprint = only(NESTED);
		const layout = layoutBlueprint(blueprint);
		const boxes = new Map(layout.boxes.map(box => [box.id, box]));

		const stray = layout.wires.filter(routed => {
			const from = boxes.get(routed.wire.from.node)!;
			const to = boxes.get(routed.wire.to.node)!;
			const start = routed.points[0];
			const end = routed.points[routed.points.length - 1];
			return start.y < from.y || start.y > from.y + from.height || end.y < to.y || end.y > to.y + to.height;
		});

		assert.deepStrictEqual({ wires: layout.wires.length > 0, stray: stray.length }, { wires: true, stray: 0 });
	});

	test('a wire never runs through a box it is not attached to', () => {
		const layout = layoutBlueprint(only(NESTED));
		const through: string[] = [];
		for (const routed of layout.wires) {
			for (const box of layout.boxes) {
				if (box.id === routed.wire.from.node || box.id === routed.wire.to.node) {
					continue;
				}
				for (let index = 1; index < routed.points.length; index++) {
					if (segmentCrossesBox(routed.points[index - 1], routed.points[index], box)) {
						through.push(`${routed.wire.from.node}->${routed.wire.to.node} through ${box.id}`);
					}
				}
			}
		}

		assert.deepStrictEqual({ wires: layout.wires.length > 0, through }, { wires: true, through: [] });
	});

	test('the canvas is big enough to hold everything it drew', () => {
		const layout = layoutBlueprint(only(NESTED));
		const escapes = layout.boxes.filter(box => box.x + box.width > layout.width || box.y + box.height > layout.height);

		assert.deepStrictEqual(escapes, []);
	});

	test('laying out the same function twice gives the same drawing', () => {
		const first = layoutBlueprint(only(NESTED));
		const second = layoutBlueprint(only(NESTED));

		assert.deepStrictEqual(first, second);
	});
});
