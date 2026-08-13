/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { blueprintsFromSource } from '../fromSource';
import { Box, layoutBlueprint, nodeSize, pinOffset } from '../layout';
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

suite('Nexus Blueprint - arranging the canvas', () => {

	test('execution reads left to right: every node starts right of what runs before it', () => {
		const blueprint = only(NESTED);
		const layout = layoutBlueprint(blueprint);
		const at = new Map(layout.boxes.map(box => [box.id, box]));

		const backwards = blueprint.wires
			.filter(wire => wire.kind === 'exec')
			.filter(wire => at.get(wire.to.node)!.x <= at.get(wire.from.node)!.x);

		assert.deepStrictEqual({ wires: blueprint.wires.length > 0, backwards: backwards.length }, { wires: true, backwards: 0 });
	});

	test('what a branch contains hangs below the arm that opened it', () => {
		const blueprint = only(NESTED);
		const at = new Map(layoutBlueprint(blueprint).boxes.map(box => [box.id, box]));
		const find = (title: string) => at.get(blueprint.nodes.find(node => node.title === title)!.id)!;

		assert.deepStrictEqual({
			thenBelowBranch: find('warn').y > find('branch').y,
			elseBelowBranch: find('note').y > find('branch').y,
			loopBodyBelowLoop: find('visit').y > find('for each').y,
		}, {
			thenBelowBranch: true,
			elseBelowBranch: true,
			loopBodyBelowLoop: true,
		});
	});

	test('no two boxes overlap', () => {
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
			shortOnesStillReadable: nodeSize(few).width >= 148,
		}, {
			tallerWithMorePins: true,
			widerWithLongerLabels: true,
			shortOnesStillReadable: true,
		});
	});

	test('a pin sits on the edge it faces, one row below the last', () => {
		const node = only('function f(a, b) {\n\tsend(a, b);\n}').nodes[1];
		const size = nodeSize(node);

		assert.deepStrictEqual({
			execIn: pinOffset(node, 'in', 'in'),
			firstArgument: pinOffset(node, 'a0', 'in'),
			secondArgument: pinOffset(node, 'a1', 'in'),
			execOutOnTheRightEdge: pinOffset(node, 'out', 'out').x === size.width,
			everyPinInsideTheBox: [...node.inputs, ...node.outputs]
				.every(pin => pinOffset(node, pin.id, node.inputs.includes(pin) ? 'in' : 'out').y < size.height),
		}, {
			execIn: { x: 0, y: 47 },
			firstArgument: { x: 0, y: 69 },
			secondArgument: { x: 0, y: 91 },
			execOutOnTheRightEdge: true,
			everyPinInsideTheBox: true,
		});
	});

	test('the canvas is big enough to hold everything it arranged', () => {
		const layout = layoutBlueprint(only(NESTED));
		const escapes = layout.boxes.filter(box => box.x + box.width > layout.width || box.y + box.height > layout.height);

		assert.deepStrictEqual(escapes, []);
	});

	test('arranging the same function twice gives the same arrangement', () => {
		assert.deepStrictEqual(layoutBlueprint(only(NESTED)), layoutBlueprint(only(NESTED)));
	});
});
