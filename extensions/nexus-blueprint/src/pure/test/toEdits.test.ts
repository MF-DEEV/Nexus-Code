/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { blueprintsFromSource } from '../fromSource';
import { applyEdits, BlueprintEdit, planEdit } from '../toEdits';

const SOURCE = [
	'function report(user, items) {',
	'\tconst total = sum(items);',
	'\tlog(total, user);',
	'\treturn total;',
	'}',
].join('\n');

/** Runs an edit against a file and returns the result, or the refusal. */
function edited(edit: BlueprintEdit, source = SOURCE): string {
	const blueprint = blueprintsFromSource('sample.ts', source)[0];
	const plan = planEdit(blueprint, source, edit);
	if (!plan.ok) {
		return `refused: ${plan.reason}`;
	}
	const applied = applyEdits(source, plan.edits);
	return applied.ok ? applied.text : `refused: ${applied.reason}`;
}

/** The node whose box says this. */
function id(title: string, source = SOURCE): string {
	const node = blueprintsFromSource('sample.ts', source)[0].nodes.find(candidate => candidate.title === title);
	assert.ok(node, `no node titled ${title}`);
	return node.id;
}

suite('Nexus Blueprint - writing an edit back', () => {

	test('retyping a pin replaces that expression and nothing else', () => {
		assert.strictEqual(edited({ op: 'setPin', node: id('log'), pin: 'a1', text: 'user.name' }), [
			'function report(user, items) {',
			'\tconst total = sum(items);',
			'\tlog(total, user.name);',
			'\treturn total;',
			'}',
		].join('\n'));
	});

	test('removing a node takes its whole line, indentation and newline included', () => {
		assert.strictEqual(edited({ op: 'remove', node: id('log') }), [
			'function report(user, items) {',
			'\tconst total = sum(items);',
			'\treturn total;',
			'}',
		].join('\n'));
	});

	test('inserting after a node matches the indentation it found there', () => {
		assert.strictEqual(edited({ op: 'insertAfter', node: id('sum'), text: 'audit(total);' }), [
			'function report(user, items) {',
			'\tconst total = sum(items);',
			'\taudit(total);',
			'\tlog(total, user);',
			'\treturn total;',
			'}',
		].join('\n'));
	});

	test('moving a node lifts the statement out and puts it back verbatim', () => {
		assert.strictEqual(edited({ op: 'move', node: id('log'), after: id('return') }), [
			'function report(user, items) {',
			'\tconst total = sum(items);',
			'\treturn total;',
			'\tlog(total, user);',
			'}',
		].join('\n'));
	});

	test('an edit leaves the file parsing, and changes only the bytes it claimed', () => {
		const before = blueprintsFromSource('sample.ts', SOURCE)[0];
		const plan = planEdit(before, SOURCE, { op: 'setPin', node: id('sum'), pin: 'a0', text: 'items.slice(1)' });
		assert.ok(plan.ok);

		const after = applyEdits(SOURCE, plan.edits);
		assert.ok(after.ok);

		const [edit] = plan.edits;
		assert.deepStrictEqual({
			untouchedBefore: after.text.slice(0, edit.start) === SOURCE.slice(0, edit.start),
			untouchedAfter: after.text.slice(edit.start + edit.newText.length) === SOURCE.slice(edit.end),
			stillOneFunction: blueprintsFromSource('sample.ts', after.text).map(blueprint => blueprint.name),
			nowReads: blueprintsFromSource('sample.ts', after.text)[0].nodes[1].inputs[1].name,
		}, {
			untouchedBefore: true,
			untouchedAfter: true,
			stillOneFunction: ['report'],
			nowReads: 'items.slice(1)',
		});
	});

	test('a statement sharing its line keeps that line when a neighbour is removed', () => {
		const source = 'function f() { first(); second(); }';

		assert.strictEqual(edited({ op: 'remove', node: id('first', source) }, source), 'function f() {  second(); }');
	});

	test('an edit that would stop the file parsing is refused, however it was reached', () => {
		// Removing an `else if` would leave the `} else` that introduced it dangling.
		const source = [
			'function classify(n) {',
			'\tif (n < 0) {',
			'\t\tnegative();',
			'\t} else if (n === 0) {',
			'\t\tzero();',
			'\t}',
			'}',
		].join('\n');
		const inner = blueprintsFromSource('sample.ts', source)[0].nodes.filter(node => node.kind === 'branch')[1];

		assert.strictEqual(edited({ op: 'remove', node: inner.id }, source), 'refused: that edit would not leave the file parsing');
	});

	test('what the graph cannot place exactly is refused, not guessed', () => {
		const blueprint = blueprintsFromSource('sample.ts', SOURCE)[0];
		const refusal = (edit: BlueprintEdit) => {
			const plan = planEdit(blueprint, SOURCE, edit);
			return plan.ok ? 'allowed' : plan.reason;
		};

		assert.deepStrictEqual({
			unknownNode: refusal({ op: 'remove', node: 'nope' }),
			entry: refusal({ op: 'remove', node: blueprint.nodes[0].id }),
			unknownPin: refusal({ op: 'setPin', node: id('log'), pin: 'a9', text: 'x' }),
			pinWithoutSource: refusal({ op: 'setPin', node: id('sum'), pin: 'result', text: 'x' }),
			emptyPin: refusal({ op: 'setPin', node: id('log'), pin: 'a0', text: '  ' }),
			emptyInsert: refusal({ op: 'insertAfter', node: id('log'), text: '' }),
			moveOntoItself: refusal({ op: 'move', node: id('log'), after: id('log') }),
			moveAfterNothing: refusal({ op: 'move', node: id('log'), after: 'nope' }),
		}, {
			unknownNode: 'no node nope on this canvas',
			entry: 'the entry node is the function signature, not a statement',
			unknownPin: 'no pin a9 on log',
			pinWithoutSource: 'total does not read anything from the file',
			emptyPin: 'a pin cannot be given an empty expression',
			emptyInsert: 'nothing to insert',
			moveOntoItself: 'a node cannot be moved after itself',
			moveAfterNothing: 'no node nope to move after',
		});
	});

	// Found by running the same edits against the same file written both ways: removing a node left
	// an indented blank line behind, and inserting one put a bare newline into a CRLF file.
	test('a file written with CRLF is edited the same way, and keeps its line endings', () => {
		const crlf = SOURCE.replace(/\n/g, '\r\n');
		const sameAsLf = (edit: (source: string) => BlueprintEdit) =>
			edited(edit(crlf), crlf).replace(/\r\n/g, '\n') === edited(edit(SOURCE), SOURCE);

		assert.deepStrictEqual({
			remove: sameAsLf(source => ({ op: 'remove', node: id('log', source) })),
			insert: sameAsLf(source => ({ op: 'insertAfter', node: id('sum', source), text: 'audit(total);' })),
			move: sameAsLf(source => ({ op: 'move', node: id('log', source), after: id('return', source) })),
			setPin: sameAsLf(source => ({ op: 'setPin', node: id('log', source), pin: 'a1', text: 'user.name' })),
			noBareNewline: !/[^\r]\n/.test(edited({ op: 'insertAfter', node: id('sum', crlf), text: 'audit(total);' }, crlf)),
		}, {
			remove: true, insert: true, move: true, setPin: true, noBareNewline: true,
		});
	});

	// Found by opening the pin editor on a multi-line template literal and pressing Enter without
	// typing anything: the editor had been seeded with the pin's label, which is one line and cut
	// to fit a box, so committing it replaced the expression with an abbreviation of itself. It
	// parsed, so nothing downstream caught it.
	test('a pin carries the source it reads, not just the label that fits in the box', () => {
		const source = 'function greet(mail, u) {\n\tsend(`Hi ${u.n},\nbye`, aVeryLongArgumentNameIndeedYesReally + more);\n}\n';
		const blueprint = blueprintsFromSource('x.ts', source)[0];
		const call = blueprint.nodes.find(node => node.kind === 'call')!;
		const pins = call.inputs.filter(pin => pin.span);

		const unchanged = pins.map(pin => {
			const plan = planEdit(blueprint, source, { op: 'setPin', node: call.id, pin: pin.id, text: pin.text! });
			return plan.ok && applyEdits(source, plan.edits).ok && (applyEdits(source, plan.edits) as { text: string }).text === source;
		});

		assert.deepStrictEqual({
			textIsTheSource: pins.every(pin => source.slice(pin.span!.start, pin.span!.end) === pin.text),
			labelsFitAndAreOneLine: pins.every(pin => pin.name.length <= 40 && !/[\r\n]/.test(pin.name)),
			labelDiffersWhereItMust: pins.filter(pin => pin.name !== pin.text).length,
			writingTheSourceBackChangesNothing: unchanged,
		}, {
			textIsTheSource: true,
			labelsFitAndAreOneLine: true,
			labelDiffersWhereItMust: 2,
			writingTheSourceBackChangesNothing: [true, true],
		});
	});

	test('overlapping edits are reported rather than silently mangling the file', () => {
		const applied = applyEdits('abcdef', [{ start: 0, end: 3, newText: 'X' }, { start: 2, end: 5, newText: 'Y' }]);

		assert.deepStrictEqual(applied, { ok: false, reason: 'edits overlap' });
	});

	test('an edit inside a branch reaches the right statement', () => {
		const source = [
			'function pick(flag) {',
			'\tif (flag) {',
			'\t\twarn("a");',
			'\t} else {',
			'\t\twarn("b");',
			'\t}',
			'}',
		].join('\n');
		const second = blueprintsFromSource('sample.ts', source)[0].nodes.filter(node => node.title === 'warn')[1];

		assert.strictEqual(edited({ op: 'setPin', node: second.id, pin: 'a0', text: '"changed"' }, source), [
			'function pick(flag) {',
			'\tif (flag) {',
			'\t\twarn("a");',
			'\t} else {',
			'\t\twarn("changed");',
			'\t}',
			'}',
		].join('\n'));
	});
});
