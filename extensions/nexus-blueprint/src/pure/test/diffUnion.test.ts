/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { diffBlueprints } from '../diff';
import { NOT_A_FILE } from '../diffUnion';
import { blueprintsFromSource } from '../fromSource';
import { Box, layoutBlueprint } from '../layout';
import { Blueprint } from '../model';
import { planEdit } from '../toEdits';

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

/** Where every box sits, said by whatever the caller calls the nodes rather than by union id. */
function placed(blueprint: Blueprint, names?: ReadonlyMap<string, string>): Record<string, string> {
	const layout = layoutBlueprint(blueprint);
	const at: Record<string, string> = {};
	for (const box of layout.boxes) {
		at[names ? names.get(box.id) ?? box.id : box.id] = `${box.x},${box.y} ${box.width}x${box.height} d${box.depth}`;
	}
	return at;
}

const BEFORE = `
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

const AFTER = `
	function classify(items, flag) {
		const first = items[0];
		check(first);
		if (flag) {
			for (const item of items) {
				visit(item);
			}
		} else {
			note(first);
			shout(first);
		}
		return first;
	}
`;

suite('Nexus Blueprint - three drawings that share one set of names', () => {

	// The whole promise of the "after" state: what somebody is shown before saying yes is, to the
	// pixel, the drawing they get once they have said it. The state is laid out from a blueprint
	// this file made up, with made-up spans, so nothing but a comparison against the real one proves
	// the made-up part changed nothing.
	test('the after state is laid out exactly as the real function after the change is', () => {
		const after = only(AFTER);
		const diff = diffBlueprints(only(BEFORE), after);
		const names = new Map([...diff.union.fromAfter].map(([real, union]) => [union, real]));
		assert.deepStrictEqual(placed(diff.states.after, names), placed(after));
	});

	test('the before state is laid out exactly as the real function before the change is', () => {
		const before = only(BEFORE);
		const diff = diffBlueprints(before, only(AFTER));
		const names = new Map([...diff.union.fromBefore].map(([real, union]) => [union, real]));
		assert.deepStrictEqual(placed(diff.states.before, names), placed(before));
	});

	test('where a pin sits is the same in the state as it is in the real function', () => {
		const after = only(AFTER);
		const diff = diffBlueprints(only(BEFORE), after);
		const names = new Map([...diff.union.fromAfter].map(([real, union]) => [union, real]));
		const state = layoutBlueprint(diff.states.after).pins;
		const real = layoutBlueprint(after).pins;
		assert.deepStrictEqual(
			Object.fromEntries(Object.entries(state).map(([id, pins]) => [names.get(id) ?? id, pins])),
			real);
	});

	test('the middle state holds every node of both readings, and each of them once', () => {
		const before = only(BEFORE);
		const after = only(AFTER);
		const diff = diffBlueprints(before, after);
		assert.deepStrictEqual({
			everyBeforeNode: before.nodes.every(node => diff.union.fromBefore.has(node.id)),
			everyAfterNode: after.nodes.every(node => diff.union.fromAfter.has(node.id)),
			drawn: diff.states.both.nodes.length,
			distinct: new Set(diff.states.both.nodes.map(node => node.id)).size,
			// One union node per pair, and one each for whatever only one side has.
			expected: diff.union.nodes.length,
		}, {
			everyBeforeNode: true,
			everyAfterNode: true,
			drawn: diff.union.nodes.length,
			distinct: diff.union.nodes.length,
			expected: diff.union.nodes.length,
		});
	});

	test('nothing in the middle state is drawn on top of anything else', () => {
		const diff = diffBlueprints(only(BEFORE), only(AFTER));
		assert.deepStrictEqual(
			[diff.states.before, diff.states.both, diff.states.after]
				.map(state => overlapping(layoutBlueprint(state).boxes)),
			[[], [], []]);
	});

	// The middle state says what changed in the label itself, so a box that has to hold both names
	// is measured for both of them. Nothing about that is special-cased in the layout, and that is
	// the whole reason the layout needed no changes at all.
	test('a node that changed says both of its names in the middle state', () => {
		const diff = diffBlueprints(
			only('function price(a, b) { return a * b; }'),
			only('function price(a, b) { return a + b; }'));
		const titles = diff.states.both.nodes.map(node => node.title).sort();
		// allow-any-unicode-next-line
		assert.deepStrictEqual(titles, ['* → +', 'price', 'return']);
	});

	test('the spans a state is given rise, and hold what is written inside them', () => {
		const diff = diffBlueprints(only(BEFORE), only(AFTER));
		const nodes = diff.states.both.nodes;
		const rising = nodes.every((node, at) => at === 0 || nodes[at - 1].span.start < node.span.start);
		const branch = nodes.find(node => node.kind === 'branch')!;
		const inside = nodes.filter(node => node.span.start > branch.span.start && node.span.end < branch.span.end);
		assert.deepStrictEqual({
			rising,
			branchHoldsItsBody: inside.some(node => node.title === 'note') && inside.some(node => node.title === 'visit'),
			everySpanClosesAfterItOpens: nodes.every(node => node.span.end > node.span.start),
		}, {
			rising: true,
			branchHoldsItsBody: true,
			everySpanClosesAfterItOpens: true,
		});
	});

	// The spans in these are made up, so an edit planned against one would replace whatever now
	// happens to sit at those bytes. `planEdit` refuses on a checksum that does not match the text
	// it is handed, and no text can produce this one.
	test('an edit planned against a state is refused rather than landing somewhere', () => {
		const diff = diffBlueprints(only(BEFORE), only(AFTER));
		const node = diff.states.both.nodes.find(one => one.kind === 'call')!;
		const plan = planEdit(diff.states.both, AFTER, { op: 'remove', node: node.id });
		assert.deepStrictEqual({
			checksum: diff.states.both.checksum,
			refused: plan.ok === false,
		}, {
			checksum: NOT_A_FILE,
			refused: true,
		});
	});
});
