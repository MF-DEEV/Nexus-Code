/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { blueprintsFromSource } from '../fromSource';
import { Box, layoutBlueprint, nodeSize, pinOffset } from '../layout';
import { Blueprint, dataPin, execPin, isValueNode } from '../model';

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

	test('a run of statements reads left to right', () => {
		const blueprint = only(NESTED);
		const at = new Map(layoutBlueprint(blueprint).boxes.map(box => [box.id, box]));
		const find = (title: string) => at.get(blueprint.nodes.find(node => node.title === title)!.id)!;

		assert.deepStrictEqual({
			acrossNotDown: find('branch').x > find('classify').x && find('return').x > find('branch').x,
			onOneLine: find('classify').y === find('branch').y && find('branch').y === find('return').y,
		}, {
			acrossNotDown: true,
			onOneLine: true,
		});
	});

	// A column for every statement, nested ones included, measured 4835px wide on average over 300
	// real functions. What a branch contains gets its own band instead, so it costs no width.
	test('what a statement contains hangs below it and does not widen the run', () => {
		const blueprint = only(NESTED);
		const at = new Map(layoutBlueprint(blueprint).boxes.map(box => [box.id, box]));
		const find = (title: string) => at.get(blueprint.nodes.find(node => node.title === title)!.id)!;

		assert.deepStrictEqual({
			armBelowTheBranch: find('warn').y > find('branch').y,
			armIndentedUnderIt: find('warn').x > find('branch').x && find('warn').x < find('branch').x + find('branch').width,
			bodyOfTheLoopLowerStill: find('visit').y > find('for each').y,
			returnStaysOnTheRun: find('return').y === find('branch').y,
			depthCounted: [find('branch').depth, find('warn').depth, find('visit').depth],
		}, {
			armBelowTheBranch: true,
			armIndentedUnderIt: true,
			bodyOfTheLoopLowerStill: true,
			returnStaysOnTheRun: true,
			depthCounted: [0, 1, 2],
		});
	});

	// Without wrapping, a run of thirty statements is thirty columns.
	test('a long run wraps instead of reaching forever', () => {
		const long = `function f(a) {\n${'\tstep(a);\n'.repeat(30)}}`;
		const layout = layoutBlueprint(only(long));
		const rows = new Set(layout.boxes.map(box => box.y));

		assert.deepStrictEqual({
			wrapped: rows.size > 1,
			staysWithinReach: layout.width < 3000,
			everythingPlaced: layout.boxes.length,
			noOverlap: overlapping(layout.boxes),
		}, {
			wrapped: true,
			staysWithinReach: true,
			everythingPlaced: 31,
			noOverlap: [],
		});
	});

	test('no two boxes overlap', () => {
		const cases = [NESTED, 'function f() {}', 'function g(a) { try { x(a); } catch (e) { y(e); } finally { z(); } }'];

		assert.deepStrictEqual(cases.map(code => overlapping(layoutBlueprint(only(code)).boxes)), [[], [], []]);
	});

	test('values come in on the left and go out on the right', () => {
		const node = only('function f(a, b) {\n\tsend(a, b);\n}').nodes[1];
		const size = nodeSize(node);

		assert.deepStrictEqual({
			execIn: pinOffset(node, 'in', 'in'),
			firstArgument: pinOffset(node, 'a0', 'in'),
			outOnTheRightEdge: pinOffset(node, 'out', 'out').x === size.width,
			everyPinInsideTheBox: [...node.inputs, ...node.outputs]
				.every(pin => pinOffset(node, pin.id, node.inputs.includes(pin) ? 'in' : 'out').y < size.height),
		}, {
			execIn: { x: 0, y: 49, axis: 'x' },
			firstArgument: { x: 0, y: 71, axis: 'x' },
			outOnTheRightEdge: true,
			everyPinInsideTheBox: true,
		});
	});

	// The comment is drawn inside the box. Leaving it out of the box's height put the node beside it
	// in the wrong place and left the pins sitting on the comment's first line.
	test('a comment makes its box taller and pushes its pins down', () => {
		const plain = only('function f(a) {\n\tsend(a);\n}').nodes[1];
		const noted = only('function f(a) {\n\t// why this is here at all\n\tsend(a);\n}').nodes[1];

		assert.deepStrictEqual({
			taller: nodeSize(noted).height > nodeSize(plain).height,
			pinsMovedDown: pinOffset(noted, 'a0', 'in').y > pinOffset(plain, 'a0', 'in').y,
			stillInsideTheBox: pinOffset(noted, 'a0', 'in').y < nodeSize(noted).height,
		}, {
			taller: true,
			pinsMovedDown: true,
			stillInsideTheBox: true,
		});
	});

	// Measured in the running canvas: where the drawing let a comment find its own height, a wire
	// ended 15px away from the pin it was drawn from on every node whose comment wrapped further
	// than this file guessed. The box now carries the height, and the canvas draws to it.
	test('a box says how much room its comment gets, so the drawing cannot disagree', () => {
		const blueprint = only('function f(a) {\n\t// a comment long enough that it has to wrap more than once inside a narrow box\n\tsend(a);\n\tsend(a);\n}');
		const boxes = layoutBlueprint(blueprint).boxes;
		const noted = boxes[1];
		const plain = boxes[2];

		assert.deepStrictEqual({
			plainHasNoRoom: plain.note,
			notedHasSome: noted.note > 0,
			wholeLines: (noted.note - 9) % 15,
			pinsStartBelowIt: pinOffset(blueprint.nodes[1], 'in', 'in').y > noted.note,
		}, {
			plainHasNoRoom: 0,
			notedHasSome: true,
			wholeLines: 0,
			pinsStartBelowIt: true,
		});
	});

	test('the layout hands out one answer for where each pin is', () => {
		const blueprint = only(NESTED);
		const layout = layoutBlueprint(blueprint);

		const missing = blueprint.nodes.flatMap(node =>
			[...node.inputs, ...node.outputs]
				.filter(pin => !layout.pins[node.id]?.[node.inputs.includes(pin) ? 'in' : 'out'][pin.id])
				.map(pin => `${node.id}:${pin.id}`));

		assert.deepStrictEqual({ missing, nodes: Object.keys(layout.pins).length }, { missing: [], nodes: blueprint.nodes.length });
	});

	test('the canvas is big enough to hold everything it arranged', () => {
		const layout = layoutBlueprint(only(NESTED));
		const escapes = layout.boxes.filter(box => box.x + box.width > layout.width || box.y + box.height > layout.height);

		assert.deepStrictEqual(escapes, []);
	});

	test('arranging the same function twice gives the same arrangement', () => {
		assert.deepStrictEqual(layoutBlueprint(only(NESTED)), layoutBlueprint(only(NESTED)));
	});

	// Kept in one map, an output with the same id as an input took its place, and the wire into the
	// input was drawn from the far side of the box. The reader no longer hands out two such pins,
	// so this one is written by hand.
	test('an input and an output of the same id are each where they are', () => {
		const node = {
			id: 'n1',
			kind: 'set' as const,
			title: 'value',
			inputs: [execPin('in'), dataPin('value', 'value')],
			outputs: [execPin('out'), dataPin('value', 'value')],
			span: { start: 0, end: 1, startLine: 1, endLine: 1 },
		};
		const blueprint: Blueprint = { ...only(NESTED), nodes: [node], wires: [] };
		const pins = layoutBlueprint(blueprint).pins.n1;

		assert.deepStrictEqual([pins.in.value, pins.out.value], [pinOffset(node, 'value', 'in'), pinOffset(node, 'value', 'out')]);
	});

	// The widest row was found by spreading every row into Math.max, which runs the stack out on
	// an array literal of some hundred thousand numbers - one pin, so one row, each.
	test('a node with a hundred and fifty thousand pins is laid out', () => {
		const span = { start: 0, end: 1, startLine: 1, endLine: 1 };
		const inputs = Array.from({ length: 150000 }, (_, index) => dataPin(`e${index}`, String(index)));
		const node = { id: 'n1', kind: 'call' as const, title: 'table', inputs: [execPin('in'), ...inputs], outputs: [execPin('out')], span };
		const blueprint: Blueprint = { ...only(NESTED), nodes: [node], wires: [] };

		assert.strictEqual(layoutBlueprint(blueprint).boxes.length, 1);
	});

	// An `else if` is a body inside the one before it, so a chain is as many bands deep as it is
	// long, and a band placed by recursion ran the stack out on the 3000 that generated code writes.
	test('a chain of thousands of else ifs is laid out', () => {
		const chain = `function f(x) {\n${Array.from({ length: 3000 }, (_, index) => `${index ? 'else ' : ''}if (x === ${index}) { a${index}(); }`).join('\n')}\n}`;
		const blueprint = only(chain);

		assert.strictEqual(layoutBlueprint(blueprint).boxes.length, blueprint.nodes.length);
	});
});

suite('Nexus Blueprint - where a worked-out value sits', () => {

	const CLUSTER = `
		function ring(progress, items) {
			const offset = CIRCUMFERENCE * (1 - progress);
			send(offset, items.length);
		}
	`;

	// Unreal puts what is worked out to the left of whatever reads it, so the eye follows the data
	// rightwards into the node and the execution onwards from there. Laid out by span instead, an
	// expression looks like a statement nested inside one and lands in a band underneath.
	test('an expression is left of the node that reads it, never below it', () => {
		const blueprint = only(CLUSTER);
		const layout = layoutBlueprint(blueprint);
		const at = new Map(layout.boxes.map(box => [box.id, box]));
		const behind = blueprint.wires
			.filter(wire => wire.kind === 'data' && blueprint.nodes.some(node => node.id === wire.from.node && isValueNode(node)))
			.map(wire => `${wire.from.node}->${wire.to.node}`)
			.filter(pair => {
				const [from, to] = pair.split('->');
				return at.get(from)!.x >= at.get(to)!.x;
			});

		assert.deepStrictEqual({ behind, everyNodePlaced: layout.boxes.length === blueprint.nodes.length }, {
			behind: [],
			everyNodePlaced: true,
		});
	});

	test('expression nodes never land on top of anything', () => {
		const drawings = [CLUSTER, NESTED, 'function f(a) {\n\tif (a.b > (a.c + 1) * 2) { go(a.d[0], { x: 1 }); }\n}'];

		assert.deepStrictEqual(drawings.map(code => overlapping(layoutBlueprint(only(code)).boxes)), [[], [], []]);
	});

	// A statement's own box is what its body is indented under. Measuring from the cluster's left
	// edge instead puts a nested body under the arithmetic feeding the branch, not under the branch.
	test('a nested body is indented under the statement, not under what feeds it', () => {
		const blueprint = only('function f(a) {\n\tif (a + 1 > 2) {\n\t\tgo();\n\t}\n}');
		const layout = layoutBlueprint(blueprint);
		const at = (title: string) => layout.boxes.find(box => box.id === blueprint.nodes.find(node => node.title === title)!.id)!;

		assert.ok(at('go').x > at('branch').x, `expected go right of branch, got ${at('go').x} and ${at('branch').x}`);
	});
});
