/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import * as ts from 'typescript';
import { blueprintsFromSource } from '../fromSource';
import { EXPRESSION_TEMPLATES, expand, expandReading, READING_TEMPLATES, STATEMENT_TEMPLATES, Template, templateById, WRAP_TEMPLATES } from '../templates';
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
	test('everything offered for a name is accepted written after the statement that introduces it', () => {
		const blueprint = blueprintsFromSource('sample.ts', HOST)[0];
		const producer = blueprint.nodes.find(node => node.outputs.some(pin => pin.name === 'total'))!;
		const refused = READING_TEMPLATES.map(template => {
			const plan = planEdit(blueprint, HOST, { op: 'insertAfter', node: producer.id, text: expand(template, 'total') });
			return plan.ok ? undefined : `${template.id}: ${plan.reason}`;
		}).filter(reason => !!reason);
		assert.deepStrictEqual(refused, []);
	});

	test('a template never declares the name it reads, or one already taken', () => {
		const forEach = READING_TEMPLATES.find(template => template.id === 'readForEach')!;
		const field = READING_TEMPLATES.find(template => template.id === 'readField')!;
		assert.deepStrictEqual([
			expandReading(forEach, 'items'),
			expandReading(forEach, 'item'),
			expandReading(field, 'value', new Set(['value2'])),
		], [
			'for (const item of items) {\n}',
			'for (const item2 of item) {\n}',
			'const value3 = value.field;',
		]);
	});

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
			compound: '(a + b) * 1',
			name: 'total * 1',
			path: 'user.age * 1',
			call: 'size(x) * 1',
			ternary: '(a ? b : c) + 0',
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

suite('Nexus Blueprint - no template writes a name nobody declared', () => {

	/** Globals any file can read without declaring them, plus what the substituted value stands in for. */
	const ALWAYS_THERE = new Set(['undefined', 'NaN', 'Infinity', 'Error', 'console', 'here']);

	/**
	 * Every name the expanded template reads. Property names are left out - `x.field` names a field
	 * rather than a variable, so a wrong one is a type error the reader can see, not a value that
	 * silently is not there - and so is anything the template declares itself.
	 */
	function namesRead(written: string, asExpression: boolean): string[] {
		const body = asExpression ? `const probe = (${written});` : written;
		const wrapped = ts.createSourceFile('t.ts', `function wrapper() {\n${body}\n}`, ts.ScriptTarget.Latest, true);
		const wrapper = wrapped.statements[0] as ts.FunctionDeclaration;
		const declared = new Set<string>();
		const read: string[] = [];
		const visit = (node: ts.Node): void => {
			if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
				declared.add(node.name.text);
			}
			if (ts.isCatchClause(node) && node.variableDeclaration && ts.isIdentifier(node.variableDeclaration.name)) {
				declared.add(node.variableDeclaration.name.text);
			}
			if (ts.isIdentifier(node)) {
				const parent = node.parent;
				const isProperty = (ts.isPropertyAccessExpression(parent) && parent.name === node)
					|| (ts.isPropertyAssignment(parent) && parent.name === node);
				if (!isProperty) {
					read.push(node.text);
				}
			}
			ts.forEachChild(node, visit);
		};
		// Only what the template itself writes: the wrapper is scaffolding for the parser and its own
		// name would come back as a name nobody declared.
		ts.forEachChild(wrapper.body!, visit);
		return read.filter(name => !declared.has(name));
	}

	/**
	 * Every template, reduced to the one thing these rules care about: the code it writes. A wrap
	 * writes a header and a footer with the reader's own statements between them, and what it can
	 * leave behind is decided by those two alone - so they are read as the block they will become.
	 */
	function everyTemplate(): { id: string; placeholder?: string; written: string; asExpression: boolean }[] {
		return [
			...STATEMENT_TEMPLATES.map(template => ({ id: template.id, placeholder: template.placeholder, written: expand(template, 'here'), asExpression: false })),
			...EXPRESSION_TEMPLATES.map(template => ({ id: template.id, placeholder: template.placeholder, written: expand(template, 'here'), asExpression: true })),
			...READING_TEMPLATES.map(template => ({ id: template.id, placeholder: template.placeholder, written: expand(template, 'here'), asExpression: false })),
			...WRAP_TEMPLATES.map(template => ({ id: template.id, placeholder: template.placeholder, written: `${template.header}\n${template.footer}`, asExpression: false })),
		];
	}

	// The rule this suite exists for. A template that writes `factor * value` leaves behind a name
	// nobody declared: the file parses, so planEdit lets it through, and it will not compile. Either
	// the second operand is a value written down, or the template says which word is a placeholder
	// and the editor opens on it the moment it lands.
	test('every name a template reads is a global, in scope, or a declared placeholder', () => {
		const offenders: string[] = [];
		for (const template of everyTemplate()) {
			for (const name of namesRead(template.written, template.asExpression)) {
				if (!ALWAYS_THERE.has(name) && name !== template.placeholder) {
					offenders.push(`${template.id}: ${name}`);
				}
			}
		}

		assert.deepStrictEqual(offenders, []);
	});

	// A placeholder that is never actually written is a promise the editor cannot keep: it would open
	// on nothing, leaving the reader with a word they were told they would be asked about.
	test('every declared placeholder is a word the template really writes', () => {
		assert.deepStrictEqual(
			everyTemplate()
				.filter(template => template.placeholder && !template.written.includes(template.placeholder))
				.map(template => template.id),
			[]);
	});

	// namesRead only tells the truth about code the parser understood. A header and a footer are
	// halves of one block and neither parses alone, so a wrap whose two halves do not close each
	// other would sail through the rule above by having nothing readable in it at all.
	test('the two halves of a wrap close each other, so what the rule reads is a real block', () => {
		assert.deepStrictEqual(
			WRAP_TEMPLATES
				.filter(template => {
					const source = ts.createSourceFile('t.ts', `function wrapper() {\n${template.header}\n${template.footer}\n}`, ts.ScriptTarget.Latest, true);
					const errors = (source as ts.SourceFile & { parseDiagnostics?: readonly unknown[] }).parseDiagnostics;
					return (errors?.length ?? 0) > 0;
				})
				.map(template => template.id),
			[]);
	});
});
