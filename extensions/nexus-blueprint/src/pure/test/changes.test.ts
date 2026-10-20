/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { BlueprintChangeDto } from '../../api/nexusBlueprint';
import { judge, keysOf, rebind, toDto, toEdit } from '../changes';
import { blueprintsFromSource } from '../fromSource';
import { applyEdits, planEdit } from '../toEdits';

const SOURCE = [
	'function checkout(cart, user) {',
	'\tconst items = collect(cart);',
	'\tconst total = price(items);',
	'\tif (user) {',
	'\t\tnotify(user);',
	'\t}',
	'\treturn total;',
	'}',
].join('\n');

/** Runs one edit and hands back the file it produced, failing the test if it was refused. */
function after(source: string, edit: Parameters<typeof planEdit>[2]): string {
	const plan = planEdit(read(source).blueprint, source, edit);
	assert.ok(plan.ok, plan.ok ? '' : plan.reason);
	const applied = applyEdits(source, plan.edits);
	assert.ok(applied.ok);
	return applied.text;
}

function read(source = SOURCE) {
	const blueprints = blueprintsFromSource('sample.ts', source);
	return { blueprint: blueprints[0], blueprints };
}

/** The node whose box says this, in source order. */
function id(title: string, source = SOURCE): string {
	const node = read(source).blueprint.nodes
		.filter(candidate => candidate.title === title)
		.sort((left, right) => left.span.start - right.span.start)[0];
	assert.ok(node, `no node titled ${title}`);
	return node.id;
}

suite('Nexus Blueprint - what a caller may ask for', () => {

	test('every change the API declares turns into an edit the planner knows', () => {
		const changes: BlueprintChangeDto[] = [
			{ op: 'setValue', node: 'n1', pin: 'a0', text: 'x' },
			{ op: 'insertAfter', node: 'n1', text: 'f();' },
			{ op: 'remove', node: 'n1' },
			{ op: 'move', node: 'n1', after: 'n2' },
			{ op: 'setNote', node: 'n1', text: 'why' },
			{ op: 'addElse', node: 'n1' },
			{ op: 'wrap', nodes: ['n1', 'n2'], kind: 'try' },
		];

		assert.deepStrictEqual(changes.map(toEdit), [
			{ op: 'setPin', node: 'n1', pin: 'a0', text: 'x' },
			{ op: 'insertAfter', node: 'n1', text: 'f();' },
			{ op: 'remove', node: 'n1' },
			{ op: 'move', node: 'n1', after: 'n2' },
			{ op: 'setNote', node: 'n1', text: 'why' },
			{ op: 'addElse', node: 'n1' },
			{ op: 'wrap', nodes: ['n1', 'n2'], kind: 'try' },
		]);
	});

	// Node ids are counted out as a function is read, so the change applied before this one renames
	// every node it was written against. A wrap names a set rather than one, and all of them have to
	// come back: wrapping what is left of a run after something took part of it is a different
	// change from the one that was asked for.
	test('a wrap still names the same statements after an edit renumbered every node', () => {
		const before = read();
		const change: BlueprintChangeDto = { op: 'wrap', nodes: [id('price'), id('branch')], kind: 'try' };
		const keys = keysOf(before.blueprint, change);

		// Something else lands first, and every id below it shifts.
		const moved = read(after(SOURCE, { op: 'insertAfter', node: id('collect'), text: 'audit(cart);' }));

		const rebound = rebind(moved.blueprint, change, keys);
		assert.ok(rebound && rebound.op === 'wrap');

		assert.deepStrictEqual({
			namesTheSameBoxes: rebound.nodes.map(node =>
				moved.blueprint.nodes.find(candidate => candidate.id === node)!.title),
			idsActuallyMoved: rebound.nodes.join() !== change.nodes.join(),
		}, {
			namesTheSameBoxes: ['price', 'branch'],
			idsActuallyMoved: true,
		});
	});

	// Half a run is not the run. Rebinding to whatever survived would apply a change nobody asked
	// for, so it refuses and the caller is told the statement it named is no longer there.
	test('a wrap whose statements are no longer all there refuses rather than wrapping the rest', () => {
		const before = read();
		const change: BlueprintChangeDto = { op: 'wrap', nodes: [id('collect'), id('price')], kind: 'if' };
		const keys = keysOf(before.blueprint, change);

		const shorter = after(SOURCE, { op: 'remove', node: id('price') });

		assert.strictEqual(rebind(read(shorter).blueprint, change, keys), undefined);
	});

	test('a verdict shows the line as it stands and as it would read', () => {
		const { blueprint } = read();
		const verdict = (change: BlueprintChangeDto) => {
			const one = judge(blueprint, SOURCE, change);
			return one.accepted ? `${one.before} -> ${one.after}` : `refused: ${one.reason}`;
		};

		assert.deepStrictEqual({
			wrap: verdict({ op: 'wrap', nodes: [id('price')], kind: 'try' }),
			addElse: verdict({ op: 'addElse', node: id('branch') }),
			elseTwice: verdict({ op: 'addElse', node: id('collect') }),
			wrapNothing: verdict({ op: 'wrap', nodes: [], kind: 'if' }),
		}, {
			wrap: 'const total = price(items); -> try {',
			addElse: '} -> } else {',
			elseTwice: 'refused: collect is not a branch, so there is no else to add',
			wrapNothing: 'refused: nothing to wrap',
		});
	});

	// The far end of the path a model takes: a change named in DTO terms, through the same planner
	// a human gesture uses, to the bytes it leaves. The near end - a raw reply becoming these DTOs -
	// is tested in nexus-ai; the DTO is the seam, and check-api-copies holds the two halves together.
	test('a change asked for through the API reaches the file as the same edit a gesture would', () => {
		const through = (change: BlueprintChangeDto, source = SOURCE) => {
			const plan = planEdit(read(source).blueprint, source, toEdit(change));
			return plan.ok ? (applyEdits(source, plan.edits) as { text: string }).text : `refused: ${plan.reason}`;
		};

		assert.deepStrictEqual({
			wrapped: through({ op: 'wrap', nodes: [id('collect'), id('price')], kind: 'try' }),
			elsed: through({ op: 'addElse', node: id('branch') }),
		}, {
			wrapped: [
				'function checkout(cart, user) {',
				'\ttry {',
				'\t\tconst items = collect(cart);',
				'\t\tconst total = price(items);',
				'\t} catch (error) {',
				'\t}',
				'\tif (user) {',
				'\t\tnotify(user);',
				'\t}',
				'\treturn total;',
				'}',
			].join('\n'),
			elsed: [
				'function checkout(cart, user) {',
				'\tconst items = collect(cart);',
				'\tconst total = price(items);',
				'\tif (user) {',
				'\t\tnotify(user);',
				'\t} else {',
				'\t}',
				'\treturn total;',
				'}',
			].join('\n'),
		});
	});

	// Whether a branch has room for an else is not in the drawing - it draws both execution pins
	// either way - so it has to travel on the node or every proposal to add one is a guess.
	test('the drawing handed out says which branches have an else and which have room for one', () => {
		const withElse = SOURCE.replace('\t}\n\treturn', '\t} else {\n\t}\n\treturn');
		const branches = (source: string) => toDto(read(source).blueprint, read(source).blueprints)
			.nodes.filter(node => node.kind === 'branch').map(node => node.hasElse);

		assert.deepStrictEqual({
			without: branches(SOURCE),
			with: branches(withElse),
			notBranches: toDto(read().blueprint, read().blueprints)
				.nodes.filter(node => node.kind !== 'branch').every(node => node.hasElse === undefined),
		}, {
			without: [false],
			with: [true],
			notBranches: true,
		});
	});

	test('a proposal applied after another is found again by what it was written against, not by its old id', () => {
		const base = 'function f(a: number) {\n\tlog(a);\n\tsave(2);\n\tsend(4);\n}';
		const reviewed = read(base).blueprint;
		const save = reviewed.nodes.find(node => node.title === 'save')!;
		const second: BlueprintChangeDto = { op: 'setValue', node: save.id, pin: 'a0', text: '3' };
		const firstApplied = after(base, { op: 'remove', node: reviewed.nodes.find(node => node.title === 'log')!.id });
		const now = read(firstApplied).blueprint;
		const rebound = rebind(now, second, keysOf(reviewed, second))!;
		assert.strictEqual(after(firstApplied, toEdit(rebound)), 'function f(a: number) {\n\tsave(3);\n\tsend(4);\n}');
	});
});
