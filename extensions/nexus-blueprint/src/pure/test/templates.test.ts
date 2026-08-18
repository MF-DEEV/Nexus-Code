/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { blueprintsFromSource } from '../fromSource';
import { EXPRESSION_TEMPLATES, expand, STATEMENT_TEMPLATES, Template, templateById } from '../templates';
import { applyEdits, planEdit } from '../toEdits';

const HOST = [
	'function host(items) {',
	'\tconst total = items.length;',
	'\treport(total);',
	'}',
].join('\n');

/** Runs a template through the planner exactly as the palette would, and returns the new file. */
function inserted(template: Template, source = HOST): string {
	const blueprint = blueprintsFromSource('sample.ts', source)[0];
	const after = blueprint.nodes.find(node => node.title === 'report')!;
	const plan = planEdit(blueprint, source, { op: 'insertAfter', node: after.id, text: expand(template) });
	if (!plan.ok) {
		return `refused: ${plan.reason}`;
	}
	const applied = applyEdits(source, plan.edits);
	return applied.ok ? applied.text : `refused: ${applied.reason}`;
}

/** Wraps a template around what a pin reads, exactly as dropping a wire in empty space would. */
function wrapped(template: Template, source = HOST): string {
	const blueprint = blueprintsFromSource('sample.ts', source)[0];
	const node = blueprint.nodes.find(candidate => candidate.title === 'report')!;
	const pin = node.inputs.find(candidate => candidate.id === 'a0')!;
	const plan = planEdit(blueprint, source, { op: 'setPin', node: node.id, pin: pin.id, text: expand(template, pin.text) });
	if (!plan.ok) {
		return `refused: ${plan.reason}`;
	}
	const applied = applyEdits(source, plan.edits);
	return applied.ok ? applied.text : `refused: ${applied.reason}`;
}

suite('Nexus Blueprint - what the palette can add', () => {

	// This is the only place in the product where new code is written rather than read, so the
	// whole set goes through the planner here. A template with a typo in it is caught by this test
	// rather than by whoever picked it out of the list.
	test('every statement the palette offers is one the planner accepts', () => {
		assert.deepStrictEqual(
			STATEMENT_TEMPLATES.filter(template => inserted(template).startsWith('refused:'))
				.map(template => `${template.id}: ${inserted(template)}`),
			[]);
	});

	test('every expression the palette offers is one the planner accepts', () => {
		assert.deepStrictEqual(
			EXPRESSION_TEMPLATES.filter(template => wrapped(template).startsWith('refused:'))
				.map(template => `${template.id}: ${wrapped(template)}`),
			[]);
	});

	// An expression template is built around what is already there, so losing it would be a delete
	// wearing the wrong name - and the pin would quietly stop reading what it read.
	test('every expression keeps what the pin already read', () => {
		assert.deepStrictEqual(
			EXPRESSION_TEMPLATES.filter(template => !expand(template, 'total').includes('total')).map(one => one.id),
			[]);
	});

	// `a + b` put into `multiply` has to become `(a + b) * value`. Without the brackets it parses
	// perfectly and means something else, which is the one failure the planner cannot catch.
	test('an expression that would change meaning inside another is bracketed', () => {
		assert.deepStrictEqual({
			compound: expand(templateById('multiply')!, 'a + b'),
			name: expand(templateById('multiply')!, 'total'),
			path: expand(templateById('multiply')!, 'user.age'),
			call: expand(templateById('multiply')!, 'size(x)'),
			ternary: expand(templateById('add')!, 'a ? b : c'),
		}, {
			compound: '(a + b) * value',
			name: 'total * value',
			path: 'user.age * value',
			call: 'size(x) * value',
			ternary: '(a ? b : c) + value',
		});
	});

	test('a statement over several lines arrives indented like the one it follows', () => {
		assert.strictEqual(inserted(templateById('if')!), [
			'function host(items) {',
			'\tconst total = items.length;',
			'\treport(total);',
			'\tif (condition) {',
			'\t}',
			'}',
		].join('\n'));
	});

	// A function with nothing in it has no statement to come after, and the entry is the only node
	// there is. Refused, an empty function is the one thing nothing can ever be added to.
	test('a statement can be added to a function with nothing in it', () => {
		const empty = 'function host() {\n}';
		const blueprint = blueprintsFromSource('sample.ts', empty)[0];
		const entry = blueprint.nodes.find(node => node.kind === 'entry')!;
		const plan = planEdit(blueprint, empty, { op: 'insertAfter', node: entry.id, text: expand(templateById('return')!) });
		assert.ok(plan.ok, plan.ok ? '' : plan.reason);

		const applied = applyEdits(empty, plan.edits);
		assert.ok(applied.ok);
		assert.strictEqual(applied.text, 'function host() {\n\treturn value;\n}');
	});

	test('an id nothing offers is nothing, rather than something near it', () => {
		assert.deepStrictEqual([templateById('multiply')?.id, templateById('nonsense')], ['multiply', undefined]);
	});
});
