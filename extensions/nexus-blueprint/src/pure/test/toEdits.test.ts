/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { blueprintsFromSource } from '../fromSource';
import { applyEdits, BlueprintEdit, planEdit, planRemovals, statementRun } from '../toEdits';
import { WrapKind } from '../templates';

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
		const source = 'function report(user, items) {\n\tconst total = sum(items);\n\tlog(total, user);\n\taudit(user);\n\treturn total;\n}';
		assert.strictEqual(edited({ op: 'move', node: id('log', source), after: id('audit', source) }, source), [
			'function report(user, items) {',
			'\tconst total = sum(items);',
			'\taudit(user);',
			'\tlog(total, user);',
			'\treturn total;',
			'}',
		].join('\n'));
	});

	test('nothing is moved or added after a return, where it would never run', () => {
		assert.deepStrictEqual([
			edited({ op: 'move', node: id('log'), after: id('return') }),
			edited({ op: 'insertAfter', node: id('return'), text: 'f();' }),
		], [
			'refused: nothing after a return runs; put the step before it, or after what it leaves',
			'refused: nothing after a return runs; put the step before it, or after what it leaves',
		]);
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
			nowReads: blueprintsFromSource('sample.ts', after.text)[0].nodes
				.find(node => node.title === 'sum')!.inputs.find(pin => pin.id === 'a0')!.text,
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

	test('removing an else-if takes the else with it rather than leaving it dangling', () => {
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

		assert.strictEqual(edited({ op: 'remove', node: inner.id }, source), [
			'function classify(n) {',
			'\tif (n < 0) {',
			'\t\tnegative();',
			'\t}',
			'}',
		].join('\n'));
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

	// Everything below was found by an adversarial pass that looked for edits which leave the file
	// parsing - so the guard sees nothing wrong - while changing what the program does.
	suite('edits that parse but change the meaning', () => {

		test('emptying a braceless body does not hand it the next statement', () => {
			const source = 'function charge(user, amount) {\n\tif (user.blocked) refuse(user);\n\tcapture(amount);\n}\n';

			assert.deepStrictEqual({
				removed: edited({ op: 'remove', node: id('refuse', source) }, source),
				cannotAddASecond: edited({ op: 'insertAfter', node: id('refuse', source), text: 'log();' }, source),
			}, {
				removed: 'function charge(user, amount) {\n\tif (user.blocked) ;\n\tcapture(amount);\n}\n',
				cannotAddASecond: 'refused: that statement is the whole body of a branch written without braces',
			});
		});

		test('a statement added to a one-line body stays inside it', () => {
			assert.deepStrictEqual({
				body: edited({ op: 'insertAfter', node: id('a', 'function f() { a(); }\n'), text: 'b();' }, 'function f() { a(); }\n'),
				sharedLine: edited(
					{ op: 'insertAfter', node: id('open', 'function order() {\n\topen(); close();\n}\n'), text: 'write();' },
					'function order() {\n\topen(); close();\n}\n'),
			}, {
				body: 'function f() { a();\nb();\n}\n',
				sharedLine: 'function order() {\n\topen();\n\twrite();\n\tclose();\n}\n',
			});
		});

		test('a drawing made from different text is refused rather than applied blind', () => {
			const before = 'function f(a) {\n\tsend(a);\n\treturn a;\n}\n';
			const after = 'function f(a) {\n\tconst b = wrap(a);\n\tsend(a);\n\treturn a;\n}\n';
			const stale = blueprintsFromSource('sample.ts', before)[0];
			const plan = planEdit(stale, after, { op: 'remove', node: id('send', before) });

			assert.deepStrictEqual(plan, { ok: false, reason: 'the file changed since this drawing was made' });
		});

		test('a .tsx file is judged as .tsx, not as .ts', () => {
			const source = 'export function Row(props) {\n\tconst label = format(props.value);\n\treturn <li>{label}</li>;\n}\n';
			const blueprint = blueprintsFromSource('Row.tsx', source)[0];
			const call = blueprint.nodes.find(node => node.kind === 'call')!;
			const attempt = (text: string) => {
				const plan = planEdit(blueprint, source, { op: 'setPin', node: call.id, pin: 'a0', text });
				return plan.ok ? 'allowed' : plan.reason;
			};

			assert.deepStrictEqual({
				legalInTsx: attempt('props.value as <T,>(x: T) => T'),
				breaksTheJsx: attempt('props.value + <div>'),
			}, {
				legalInTsx: 'allowed',
				breaksTheJsx: 'that edit would not leave the file parsing',
			});
		});

		test('a node is not moved above something it reads, because the wire says it cannot be', () => {
			const source = 'function report(items) {\n\tconst total = sum(items);\n\tconst label = name(items);\n\tlog(label, total);\n}\n';

			assert.strictEqual(
				edited({ op: 'move', node: id('log', source), after: id('sum', source) }, source),
				'refused: that would put it above name, which it reads from',
			);
		});

		// Dropping a wire onto a pin asks it to read that value. Reading one that the file has not
		// introduced yet parses perfectly and throws the moment the line runs.
		test('a pin is not given a value that does not exist yet', () => {
			const source = 'function f(items) {\n\tsend(items);\n\tconst later = count(items);\n\treturn later;\n}\n';
			const blueprint = blueprintsFromSource('x.ts', source)[0];
			const send = blueprint.nodes.find(node => node.title === 'send')!;
			const count = blueprint.nodes.find(node => node.title === 'count')!;
			const attempt = (node: string, text: string) => {
				const plan = planEdit(blueprint, source, { op: 'setPin', node, pin: 'a0', text });
				return plan.ok ? 'allowed' : plan.reason;
			};

			assert.deepStrictEqual({
				fromBelow: attempt(send.id, 'later'),
				insideAnExpression: attempt(send.id, 'later.length'),
				fromAbove: attempt(count.id, 'items'),
				somethingTheGraphNeverMade: attempt(send.id, 'globalThing'),
			}, {
				fromBelow: 'later does not exist yet at this point',
				insideAnExpression: 'later does not exist yet at this point',
				fromAbove: 'allowed',
				somethingTheGraphNeverMade: 'allowed',
			});
		});

		// A name declared inside a block is gone once the block closes, and read after it is the same
		// throw as reading one too early. What only looks like a later name is not one: assigning to
		// `n` further down is the `n` already there, and `user.total` reads `user`.
		test('a pin is not given a name from a block that has closed, and is always given back what it read', () => {
			const source = [
				'function f(user, xs) {',
				'\tlet n = 0;',
				'\tfor (const x of xs) {',
				'\t\tconst doubled = x * 2;',
				'\t}',
				'\tlog(n);',
				'\tn = 1;',
				'\tconst total = 2;',
				'\treturn total;',
				'}',
			].join('\n');
			const blueprint = blueprintsFromSource('x.ts', source)[0];
			const log = blueprint.nodes.find(node => node.title === 'log')!;
			const attempt = (text: string) => {
				const plan = planEdit(blueprint, source, { op: 'setPin', node: log.id, pin: 'a0', text });
				return plan.ok ? 'allowed' : plan.reason;
			};

			assert.deepStrictEqual({
				itsOwnText: attempt('n'),
				aField: attempt('user.total'),
				theLoopsElement: attempt('x'),
				declaredInTheLoop: attempt('doubled'),
			}, {
				itsOwnText: 'allowed',
				aField: 'allowed',
				theLoopsElement: 'x only exists inside a block this is not in',
				declaredInTheLoop: 'doubled only exists inside a block this is not in',
			});
		});

		test('a comment written against a statement goes with it', () => {
			const trailing = 'function pay(order) {\n\tcheck(order); // TODO: retry on 429\n\treturn order;\n}\n';
			const directive = 'function scan(list) {\n\t// eslint-disable-next-line no-console\n\tconsole.log(list);\n\teval(list);\n}\n';

			assert.deepStrictEqual({
				trailing: edited({ op: 'remove', node: id('check', trailing) }, trailing),
				directive: edited({ op: 'remove', node: id('log', directive) }, directive),
			}, {
				trailing: 'function pay(order) {\n\treturn order;\n}\n',
				directive: 'function scan(list) {\n\teval(list);\n}\n',
			});
		});
	});

	// A note on a node is the file's own comment. There is nowhere else for it to live, so writing
	// one writes a comment and clearing one removes it.
	suite('comments belong to the code', () => {
		const ABOVE = 'function pay(order) {\n\t// retry on 429\n\tcharge(order);\n\treturn order;\n}\n';
		const BESIDE = 'function pay(order) {\n\tcharge(order); // fire and forget\n\treturn order;\n}\n';
		const BARE = 'function pay(order) {\n\tcharge(order);\n}\n';

		test('a node carries the comment written against it, above or beside', () => {
			const read = (source: string) => blueprintsFromSource('x.ts', source)[0].nodes
				.filter(node => node.kind !== 'entry')
				.map(node => node.note?.text);

			assert.deepStrictEqual({
				above: read(ABOVE),
				beside: read(BESIDE),
				none: read(BARE),
				// Two lines of comment are one note, and the slashes are punctuation, not words.
				wrapped: read('function f() {\n\t// first half\n\t// second half\n\tgo();\n}\n'),
				// A comment with a blank line under it was written about the block, not the line.
				detached: read('function f() {\n\t// about everything below\n\n\tgo();\n}\n'),
			}, {
				above: ['retry on 429', undefined],
				beside: ['fire and forget', undefined],
				none: [undefined],
				wrapped: ['first half second half'],
				detached: [undefined],
			});
		});

		test('writing a note writes the comment where the comment belongs', () => {
			assert.deepStrictEqual({
				changedAbove: edited({ op: 'setNote', node: id('charge', ABOVE), text: 'give up after three' }, ABOVE),
				changedBeside: edited({ op: 'setNote', node: id('charge', BESIDE), text: 'awaited elsewhere' }, BESIDE),
				addedWhereThereWasNone: edited({ op: 'setNote', node: id('charge', BARE), text: 'the only side effect' }, BARE),
				cleared: edited({ op: 'setNote', node: id('charge', ABOVE), text: '' }, ABOVE),
				nothingToClear: edited({ op: 'setNote', node: id('charge', BARE), text: '' }, BARE),
			}, {
				changedAbove: 'function pay(order) {\n\t// give up after three\n\tcharge(order);\n\treturn order;\n}\n',
				changedBeside: 'function pay(order) {\n\tcharge(order); // awaited elsewhere\n\treturn order;\n}\n',
				addedWhereThereWasNone: 'function pay(order) {\n\t// the only side effect\n\tcharge(order);\n}\n',
				cleared: 'function pay(order) {\n\tcharge(order);\n\treturn order;\n}\n',
				nothingToClear: 'refused: there is no comment here to clear',
			});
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

suite('Nexus Blueprint - editing an expression drawn as nodes', () => {

	const RING = 'function ring(progress) {\n\tconst offset = SIZE * (1 - progress);\n\treturn offset;\n}';

	/** The node whose box says this, in a given source. */
	function node(title: string, source: string) {
		const found = blueprintsFromSource('sample.ts', source)[0].nodes.find(candidate => candidate.title === title);
		assert.ok(found, `no node titled ${title}`);
		return found;
	}

	// The invariant that makes the write direction safe is untouched by drawing an expression as
	// nodes: a pin still names exactly the bytes it reads, so retyping an operand replaces those
	// bytes and leaves the rest of the line - including the operator around it - alone.
	test('retyping an operand replaces that operand and nothing around it', () => {
		assert.strictEqual(
			edited({ op: 'setPin', node: node('*', RING).id, pin: 'a', text: 'RADIUS * 2' }, RING),
			'function ring(progress) {\n\tconst offset = RADIUS * 2 * (1 - progress);\n\treturn offset;\n}');
	});

	test('retyping deep inside an expression reaches exactly that operand', () => {
		assert.strictEqual(
			edited({ op: 'setPin', node: node('-', RING).id, pin: 'b', text: 'eased' }, RING),
			'function ring(progress) {\n\tconst offset = SIZE * (1 - eased);\n\treturn offset;\n}');
	});

	// An expression is not a line. Deleting one would leave the statement around it half-written,
	// and moving one would carry those bytes onto another line entirely, so both are refused with
	// a reason rather than approximated - the same rule as everything else here.
	test('an expression node cannot be removed, moved, or commented on', () => {
		const multiply = node('*', RING).id;

		assert.deepStrictEqual([
			edited({ op: 'remove', node: multiply }, RING),
			edited({ op: 'move', node: multiply, after: node('return', RING).id }, RING),
			edited({ op: 'setNote', node: multiply, text: 'why' }, RING),
			edited({ op: 'move', node: node('return', RING).id, after: multiply }, RING),
		], [
			'refused: * works out a value inside a statement, so there is no line here to remove',
			'refused: * works out a value inside a statement, so there is no line here to move',
			'refused: * works out a value inside a statement, so there is no line here to comment',
			'refused: * is part of a statement, not a step to run after',
		]);
	});

	test('the file still parses, and the drawing of it still says the same thing', () => {
		const after = edited({ op: 'setPin', node: node('-', RING).id, pin: 'a', text: '100' }, RING);

		assert.deepStrictEqual({
			text: after,
			shape: blueprintsFromSource('sample.ts', after)[0].nodes.map(one => `${one.kind}:${one.title}`),
		}, {
			text: 'function ring(progress) {\n\tconst offset = SIZE * (100 - progress);\n\treturn offset;\n}',
			shape: ['entry:ring', 'op:-', 'op:*', 'set:offset', 'return:return'],
		});
	});
});

suite('Nexus Blueprint - changing what a node does', () => {

	const SOURCE_WITH_OPS = 'function ring(user, items) {\n\tconst size = items.length * 2;\n\tsend(user.name, size);\n}';

	function node(title: string, source: string) {
		const found = blueprintsFromSource('sample.ts', source)[0].nodes.find(candidate => candidate.title === title);
		assert.ok(found, `no node titled ${title}`);
		return found;
	}

	// The title of an operator, of a property being read and of a call all stand for exactly the
	// bytes they were read from, so retyping one is a replacement of that token and nothing else.
	test('an operator, a property and a call can all be retyped', () => {
		assert.deepStrictEqual([
			edited({ op: 'setTitle', node: node('*', SOURCE_WITH_OPS).id, text: '+' }, SOURCE_WITH_OPS),
			edited({ op: 'setTitle', node: node('length', SOURCE_WITH_OPS).id, text: 'size' }, SOURCE_WITH_OPS),
			edited({ op: 'setTitle', node: node('name', SOURCE_WITH_OPS).id, text: 'label' }, SOURCE_WITH_OPS),
			edited({ op: 'setTitle', node: node('send', SOURCE_WITH_OPS).id, text: 'report' }, SOURCE_WITH_OPS),
		], [
			'function ring(user, items) {\n\tconst size = items.length + 2;\n\tsend(user.name, size);\n}',
			'function ring(user, items) {\n\tconst size = items.size * 2;\n\tsend(user.name, size);\n}',
			'function ring(user, items) {\n\tconst size = items.length * 2;\n\tsend(user.label, size);\n}',
			'function ring(user, items) {\n\tconst size = items.length * 2;\n\treport(user.name, size);\n}',
		]);
	});

	// A title that says more than the file does has nothing to replace. `await f` is two things and
	// only one of them is written there, so retyping the whole of it would rewrite half of it.
	test('a title that is not a token in the file is refused rather than half-written', () => {
		const decorated = 'async function f(client) {\n\tconst row = await client.get(1);\n\tif (row) { go(); }\n}';

		assert.deepStrictEqual([
			edited({ op: 'setTitle', node: node('await get', decorated).id, text: 'fetch' }, decorated),
			edited({ op: 'setTitle', node: node('branch', decorated).id, text: 'unless' }, decorated),
			edited({ op: 'setTitle', node: node('*', SOURCE_WITH_OPS).id, text: '   ' }, SOURCE_WITH_OPS),
		], [
			'refused: await get is not something written in the file that can be retyped',
			'refused: branch is not something written in the file that can be retyped',
			'refused: a node cannot be given an empty name',
		]);
	});

	test('a retyped title that would not parse is refused', () => {
		assert.strictEqual(
			edited({ op: 'setTitle', node: node('*', SOURCE_WITH_OPS).id, text: ')(' }, SOURCE_WITH_OPS),
			'refused: that edit would not leave the file parsing');
	});
});

suite('Nexus Blueprint - giving a worked-out value a name', () => {

	const RING = 'function ring(items, factor) {\n\tconst size = items.length * factor;\n\treturn size;\n}';

	function node(title: string, source: string) {
		const found = blueprintsFromSource('sample.ts', source)[0].nodes.find(candidate => candidate.title === title);
		assert.ok(found, `no node titled ${title}`);
		return found;
	}

	// Pulling a wire off something that works a value out has nowhere to go: an expression is
	// written in one place and has no name. Giving it one is the answer, and it is two edits - a
	// statement above, and the name where the expression stood.
	test('an expression becomes a const above the statement that read it', () => {
		assert.strictEqual(
			edited({ op: 'extract', node: node('length', RING).id, text: 'count' }, RING),
			'function ring(items, factor) {\n\tconst count = items.length;\n\tconst size = count * factor;\n\treturn size;\n}');
	});

	test('the whole of a nested expression can be named, not only its innermost part', () => {
		assert.strictEqual(
			edited({ op: 'extract', node: node('*', RING).id, text: 'scaled' }, RING),
			'function ring(items, factor) {\n\tconst scaled = items.length * factor;\n\tconst size = scaled;\n\treturn size;\n}');
	});

	test('a name that is taken, malformed, or on a step rather than a value is refused', () => {
		assert.deepStrictEqual([
			edited({ op: 'extract', node: node('*', RING).id, text: 'size' }, RING),
			edited({ op: 'extract', node: node('*', RING).id, text: '2 things' }, RING),
			edited({ op: 'extract', node: node('*', RING).id, text: '' }, RING),
			edited({ op: 'extract', node: node('return', RING).id, text: 'whatever' }, RING),
		], [
			'refused: size is already the name of something here',
			'refused: that is not a name a value can be given',
			'refused: that is not a name a value can be given',
			'refused: return is a step rather than a value, so it already has somewhere to be read from',
		]);
	});

	// `const await = ...` and `const eval = ...` have the shape of a name and are refused by the
	// engine; `const fetch = ...` is legal and turns the `fetch(size)` below into a call of a number.
	test('a word that cannot be declared, or that would hide something read below, is refused', () => {
		const reading = 'function ring(items) {\n\tconst size = items.length * 2;\n\treturn fetch(size);\n}';

		assert.deepStrictEqual([
			edited({ op: 'extract', node: node('*', RING).id, text: 'await' }, RING),
			edited({ op: 'extract', node: node('*', RING).id, text: 'eval' }, RING),
			edited({ op: 'extract', node: node('*', reading).id, text: 'fetch' }, reading),
		], [
			'refused: that is not a name a value can be given',
			'refused: that is not a name a value can be given',
			'refused: fetch is already the name of something here',
		]);
	});

	test('what comes out still parses and draws the same way', () => {
		const after = edited({ op: 'extract', node: node('length', RING).id, text: 'count' }, RING);

		assert.deepStrictEqual(
			blueprintsFromSource('sample.ts', after)[0].nodes.map(one => `${one.kind}:${one.title}`),
			['entry:ring', 'get:length', 'set:count', 'op:*', 'set:size', 'return:return']);
	});
});

suite('Nexus Blueprint - how many things a call is given', () => {

	function node(title: string, source: string) {
		const found = blueprintsFromSource('sample.ts', source)[0].nodes.find(candidate => candidate.title === title);
		assert.ok(found, `no node titled ${title}`);
		return found;
	}

	function pinOf(title: string, source: string, at: number) {
		return node(title, source).inputs.filter(pin => /^a\d+$/.test(pin.id))[at];
	}

	const THREE = 'function f(a, b, c) {\n\treport(a, b, c);\n}';

	// The number of arguments used to be whatever stood in the file, and nothing on the canvas could
	// change it - so a call could have its function and every argument retyped, and not its shape.
	test('an argument can be added to a call with none, one, or several', () => {
		assert.deepStrictEqual([
			edited({ op: 'addArgument', node: node('report', 'function f() {\n\treport();\n}').id }, 'function f() {\n\treport();\n}'),
			edited({ op: 'addArgument', node: node('report', 'function f(a) {\n\treport(a);\n}').id }, 'function f(a) {\n\treport(a);\n}'),
			edited({ op: 'addArgument', node: node('report', THREE).id }, THREE),
		], [
			'function f() {\n\treport(0);\n}',
			'function f(a) {\n\treport(a, 0);\n}',
			'function f(a, b, c) {\n\treport(a, b, c, 0);\n}',
		]);
	});

	// The comma goes with the argument. Left behind, either side of it is a hole in the list.
	test('removing an argument takes its comma, whichever side it is on', () => {
		assert.deepStrictEqual([
			edited({ op: 'removeArgument', node: node('report', THREE).id, pin: pinOf('report', THREE, 0).id }, THREE),
			edited({ op: 'removeArgument', node: node('report', THREE).id, pin: pinOf('report', THREE, 1).id }, THREE),
			edited({ op: 'removeArgument', node: node('report', THREE).id, pin: pinOf('report', THREE, 2).id }, THREE),
		], [
			'function f(a, b, c) {\n\treport(b, c);\n}',
			'function f(a, b, c) {\n\treport(a, c);\n}',
			'function f(a, b, c) {\n\treport(a, b);\n}',
		]);
	});

	test('the last argument can go, leaving a call that is given nothing', () => {
		const one = 'function f(a) {\n\treport(a);\n}';

		assert.strictEqual(
			edited({ op: 'removeArgument', node: node('report', one).id, pin: pinOf('report', one, 0).id }, one),
			'function f(a) {\n\treport();\n}');
	});

	test('a call nested inside an expression can be given one too', () => {
		const nested = 'function f(a) {\n\tconst n = size(a) + 1;\n}';

		assert.strictEqual(
			edited({ op: 'addArgument', node: node('size', nested).id }, nested),
			'function f(a) {\n\tconst n = size(a, 0) + 1;\n}');
	});

	test('what is not a call, and what is not an argument, are both refused', () => {
		assert.deepStrictEqual([
			edited({ op: 'addArgument', node: node('branch', 'function f(a) {\n\tif (a) { go(); }\n}').id }, 'function f(a) {\n\tif (a) { go(); }\n}'),
			edited({ op: 'removeArgument', node: node('report', THREE).id, pin: 'in' }, THREE),
		], [
			'refused: branch is not a call, so there is nothing to hand anything to',
			'refused: that pin is not one of the things a call is given',
		]);
	});
});

suite('Nexus Blueprint - giving a name a different one', () => {

	const TALLY = [
		'function tally(items) {',
		'\tconst total = items.length;',
		'\tif (total > 0) {',
		'\t\treport(total, { total });',
		'\t}',
		'\treturn total;',
		'}',
	].join('\n');

	function producer(name: string, source: string) {
		const blueprint = blueprintsFromSource('sample.ts', source)[0];
		for (const node of blueprint.nodes) {
			const pin = node.outputs.find(candidate => candidate.name === name);
			if (pin) {
				return { node: node.id, pin: pin.id };
			}
		}
		throw new Error(`nothing hands out ${name}`);
	}

	// A pin carries the whole expression it reads, so a name inside one has no span of its own on
	// the canvas. The occurrences are read out of the file instead.
	test('a name is changed everywhere the function reads it', () => {
		const where = producer('total', TALLY);

		assert.strictEqual(edited({ op: 'rename', node: where.node, pin: where.pin, text: 'sum' }, TALLY), [
			'function tally(items) {',
			'\tconst sum = items.length;',
			'\tif (sum > 0) {',
			'\t\treport(sum, { total: sum });',
			'\t}',
			'\treturn sum;',
			'}',
		].join('\n'));
	});

	// `{ total }` is both a read and a key. Renaming only the identifier would quietly change what
	// the object is called from the outside.
	test('a shorthand property keeps its key and reads the new name', () => {
		const where = producer('total', TALLY);

		assert.ok(edited({ op: 'rename', node: where.node, pin: where.pin, text: 'sum' }, TALLY).includes('{ total: sum }'));
	});

	// There is no type checker here, so the one thing a checker would be needed for is done by hand:
	// a function that declares the name again is about a different value from top to bottom.
	test('a name declared again inside a callback is left alone', () => {
		const shadowed = [
			'function outer(rows) {',
			'\tconst total = rows.length;',
			'\trows.forEach(row => {',
			'\t\tconst total = row.size;',
			'\t\tuse(total);',
			'\t});',
			'\treturn total;',
			'}',
		].join('\n');
		const where = producer('total', shadowed);

		assert.strictEqual(edited({ op: 'rename', node: where.node, pin: where.pin, text: 'sum' }, shadowed), [
			'function outer(rows) {',
			'\tconst sum = rows.length;',
			'\trows.forEach(row => {',
			'\t\tconst total = row.size;',
			'\t\tuse(total);',
			'\t});',
			'\treturn sum;',
			'}',
		].join('\n'));
	});

	// `const { total } = obj` is a shorthand the other way round: renaming the binding alone reads a
	// field called `sum` that is not there, and the value quietly becomes undefined.
	test('a destructured name keeps reading the field it was read from', () => {
		const destructured = 'function f(obj) {\n\tconst { total, size = 0 } = obj;\n\treturn total + size;\n}';
		const where = producer('total', destructured);

		assert.strictEqual(edited({ op: 'rename', node: where.node, pin: where.pin, text: 'sum' }, destructured),
			'function f(obj) {\n\tconst { total: sum, size = 0 } = obj;\n\treturn sum + size;\n}');
	});

	// A declaration is about its own block, not the whole function it is written in: the `total`
	// inside the `if` is another value there and only there, and the callback's last line still
	// reads the outer one.
	test('a block that declares the name again hides it only inside that block', () => {
		const shadowed = [
			'function outer(rows) {',
			'\tconst total = rows.length;',
			'\treturn rows.map(row => {',
			'\t\tif (row.big) {',
			'\t\t\tconst total = 0;',
			'\t\t\tuse(total);',
			'\t\t}',
			'\t\treturn row.size + total;',
			'\t});',
			'}',
		].join('\n');
		const where = producer('total', shadowed);

		assert.strictEqual(edited({ op: 'rename', node: where.node, pin: where.pin, text: 'sum' }, shadowed),
			shadowed.replace('const total = rows', 'const sum = rows').replace('row.size + total', 'row.size + sum'));
	});

	// Each of these is written `total` and names something other than the value: an attribute, a
	// method, an accessor, a class field, a key, a label, `new.target`, a member of a type and a
	// word in a string. None of them is renamed.
	test('something else spelled the same way is never renamed', () => {
		const source = [
			'function f() {',
			'\tconst target = 1;',
			'\tconst total = target;',
			'\tclass K { total = 1; get total2() { return total; } }',
			'\tconst o: { total: number } = { total: total, total() { return 2; } };',
			'\ttotal: for (;;) { break total; }',
			'\tif (new.target) { log(\'total\'); }',
			'\treturn <Bar total={total} />;',
			'}',
		].join('\n');
		const blueprint = blueprintsFromSource('sample.tsx', source)[0];
		const rename = (name: string, text: string) => {
			const node = blueprint.nodes.find(candidate => candidate.outputs.some(pin => pin.name === name))!;
			const plan = planEdit(blueprint, source, { op: 'rename', node: node.id, pin: node.outputs.find(pin => pin.name === name)!.id, text });
			const applied = plan.ok ? applyEdits(source, plan.edits) : undefined;
			return applied?.ok ? applied.text.split('\n').slice(2, 8) : plan;
		};

		assert.deepStrictEqual({ total: rename('total', 'sum'), target: rename('target', 'goal') }, {
			total: [
				'\tconst sum = target;',
				'\tclass K { total = 1; get total2() { return sum; } }',
				'\tconst o: { total: number } = { total: sum, total() { return 2; } };',
				'\ttotal: for (;;) { break total; }',
				'\tif (new.target) { log(\'total\'); }',
				'\treturn <Bar total={sum} />;',
			],
			target: [
				'\tconst total = goal;',
				'\tclass K { total = 1; get total2() { return total; } }',
				'\tconst o: { total: number } = { total: total, total() { return 2; } };',
				'\ttotal: for (;;) { break total; }',
				'\tif (new.target) { log(\'total\'); }',
				'\treturn <Bar total={total} />;',
			],
		});
	});

	test('a field that happens to share the spelling is not a reading of it', () => {
		const field = 'function f(user) {\n\tconst total = 1;\n\tsend(user.total, total);\n}';
		const where = producer('total', field);

		assert.strictEqual(edited({ op: 'rename', node: where.node, pin: where.pin, text: 'sum' }, field),
			'function f(user) {\n\tconst sum = 1;\n\tsend(user.total, sum);\n}');
	});

	test('a name already taken, a name that is not one, and the name it already has are refused', () => {
		const where = producer('total', TALLY);

		assert.deepStrictEqual([
			edited({ op: 'rename', node: where.node, pin: where.pin, text: 'items' }, TALLY),
			edited({ op: 'rename', node: where.node, pin: where.pin, text: '2 things' }, TALLY),
			edited({ op: 'rename', node: where.node, pin: where.pin, text: 'total' }, TALLY),
		], [
			'refused: items is already the name of something here',
			'refused: that is not a name a value can be given',
			'refused: it is already called total',
		]);
	});

	// Legal code, different program, every one: an inner `y` around a reading of `x` would answer
	// it instead; a callback's local named after the function around it hides that one from the
	// line that reads it; `Math` stops being Math; and `let`, `eval` and `arguments` are not names a
	// value can be given at all.
	test('a new name that would capture, hide, or not be a name is refused', () => {
		const inner = 'function f(a) {\n\tconst x = a + 1;\n\tconst g = () => {\n\t\tconst y = 2;\n\t\treturn x + y;\n\t};\n\treturn g();\n}';
		const callback = 'function outer(items) {\n\tconst limit = 3;\n\treturn items.map(item => {\n\t\tconst v = item + limit;\n\t\treturn v;\n\t});\n}';
		const callbackBlueprint = blueprintsFromSource('sample.ts', callback)[1];
		const v = callbackBlueprint.nodes.find(node => node.outputs.some(pin => pin.name === 'v'))!;
		const renamedV = planEdit(callbackBlueprint, callback, { op: 'rename', node: v.id, pin: v.outputs.find(pin => pin.name === 'v')!.id, text: 'limit' });
		const x = producer('x', inner);
		const total = producer('total', TALLY);

		assert.deepStrictEqual({
			capturedByAnInnerOne: edited({ op: 'rename', node: x.node, pin: x.pin, text: 'y' }, inner),
			hidingTheOuterFunctionsOwn: renamedV.ok ? 'allowed' : renamedV.reason,
			hidingAGlobal: edited({ op: 'rename', node: x.node, pin: x.pin, text: 'Math' }, inner),
			theFunctionsOwnName: edited({ op: 'rename', node: total.node, pin: total.pin, text: 'tally' }, TALLY),
			notNames: ['let', 'eval', 'arguments'].map(text => edited({ op: 'rename', node: x.node, pin: x.pin, text }, inner)),
		}, {
			capturedByAnInnerOne: 'refused: y is already the name of something here',
			hidingTheOuterFunctionsOwn: 'limit is already the name of something here',
			hidingAGlobal: 'refused: Math already means something everywhere in JavaScript, and this would hide it',
			theFunctionsOwnName: 'refused: tally is already the name of something here',
			notNames: [
				'refused: that is not a name a value can be given',
				'refused: that is not a name a value can be given',
				'refused: that is not a name a value can be given',
			],
		});
	});
});

suite('Nexus Blueprint - giving a branch an else', () => {

	/** The branch nodes of a sample, in the order they are written. */
	function branches(source: string): string[] {
		return blueprintsFromSource('sample.ts', source).flatMap(blueprint => blueprint.nodes)
			.filter(node => node.kind === 'branch')
			.map(node => node.id);
	}

	/** Adds an else to the nth branch written in a sample, and returns the file or the refusal. */
	function elsed(source: string, which = 0): string {
		const node = branches(source)[which];
		assert.ok(node, `no branch #${which}`);
		return edited({ op: 'addElse', node }, source);
	}

	/** `a * b` is written inside a statement, so it is a value node rather than a line. */
	const TIMES = 'function h(a, b) {\n\tuse(a * b);\n}';

	const BRACED = ['function h(x) {', '\tif (x) {', '\t\tgo();', '\t}', '}'].join('\n');

	test('a branch with no else is given an empty one, indented to match it', () => {
		assert.strictEqual(elsed(BRACED), [
			'function h(x) {',
			'\tif (x) {',
			'\t\tgo();',
			'\t} else {',
			'\t}',
			'}',
		].join('\n'));
	});

	// `if (a) {} else if (b) {}` parses as an if nested inside the outer one's else. Asked for on the
	// outer branch it has to refuse, and asked for on the inner one it has to land there - by node,
	// not by which `if` reads first in the file.
	test('an else if is two branches, and only the inner one can be given an else', () => {
		const chain = ['function h(a, b) {', '\tif (a) {', '\t\tp();', '\t} else if (b) {', '\t\tq();', '\t}', '}'].join('\n');

		assert.deepStrictEqual({
			howMany: branches(chain).length,
			outer: elsed(chain, 0),
			inner: elsed(chain, 1),
		}, {
			howMany: 2,
			outer: 'refused: this branch already has an else',
			inner: ['function h(a, b) {', '\tif (a) {', '\t\tp();', '\t} else if (b) {',
				'\t\tq();', '\t} else {', '\t}', '}'].join('\n'),
		});
	});

	// Tested rather than assumed, because the two read the same on the canvas. Written with a
	// semicolon the else is legal; written without one there is nothing to end the branch it runs,
	// and planEdit would refuse it as unparseable without saying why.
	test('a branch written without braces needs a semicolon before an else can follow it', () => {
		assert.deepStrictEqual({
			withSemicolon: elsed('function h(x) {\n\tif (x) go();\n}'),
			without: elsed('function h(x) {\n\tif (x) go()\n}'),
		}, {
			withSemicolon: 'function h(x) {\n\tif (x) go(); else {\n\t}\n}',
			without: 'refused: the branch it runs is written without braces or a semicolon to end it',
		});
	});

	test('what is not a branch, and what already has an else, are refused with a reason', () => {
		const already = ['function h(x) {', '\tif (x) {', '\t\tgo();', '\t} else {', '\t\tstop();', '\t}', '}'].join('\n');

		assert.deepStrictEqual({
			already: elsed(already),
			aStatement: edited({ op: 'addElse', node: id('log') }),
			anExpression: edited({ op: 'addElse', node: id('*', TIMES) }, TIMES),
			theEntry: edited({ op: 'addElse', node: blueprintsFromSource('sample.ts', SOURCE)[0].nodes[0].id }),
		}, {
			already: 'refused: this branch already has an else',
			aStatement: 'refused: log is not a branch, so there is no else to add',
			anExpression: 'refused: * works out a value inside a statement, so there is no line here to add an else to',
			theEntry: 'refused: the entry node is the function signature, not a statement',
		});
	});

	test('a file written with CRLF gets an else with CRLF', () => {
		const crlf = BRACED.replace(/\n/g, '\r\n');

		assert.deepStrictEqual({
			sameAsLf: elsed(crlf).replace(/\r\n/g, '\n') === elsed(BRACED),
			noBareNewline: !/[^\r]\n/.test(elsed(crlf)),
		}, {
			sameAsLf: true,
			noBareNewline: true,
		});
	});
});

suite('Nexus Blueprint - putting statements inside a block', () => {

	const RUN = [
		'function h(items) {',
		'\tconst a = one(items);',
		'\tconst b = two(a);',
		'\tsend(b);',
		'\treturn b;',
		'}',
	].join('\n');

	/** The ids of the nodes whose boxes say these things, in the order they are written. */
	function nodes(titles: readonly string[], source: string): string[] {
		const blueprint = blueprintsFromSource('sample.ts', source)[0];
		return titles.map(title => {
			const found = blueprint.nodes
				.filter(node => node.title === title)
				.sort((left, right) => left.span.start - right.span.start)[0];
			assert.ok(found, `no node titled ${title}`);
			return found.id;
		});
	}

	/** Wraps the nodes whose boxes say these things, and returns the file or the refusal. */
	function wrapped(titles: readonly string[], kind: WrapKind, source = RUN): string {
		return edited({ op: 'wrap', nodes: nodes(titles, source), kind }, source);
	}

	test('a run whose name is read after it is refused, because the block would end that name', () => {
		assert.strictEqual(wrapped(['one', 'two', 'send'], 'if'),
			'refused: return reads b after these lines, and inside a block it would no longer be there to read');
	});

	test('a run of statements goes inside the block, indented by one step of the file', () => {
		const source = 'function h(items) {\n    const a = one(items);\n    send(a);\n    send(a);\n}';
		const blueprint = blueprintsFromSource('sample.ts', source)[0];
		const plan = planEdit(blueprint, source, { op: 'wrap', nodes: blueprint.nodes.filter(node => node.title === 'send').map(node => node.id), kind: 'if' });
		assert.ok(plan.ok);
		assert.strictEqual(applyEdits(source, plan.edits).ok && (applyEdits(source, plan.edits) as { text: string }).text,
			'function h(items) {\n    const a = one(items);\n    if (condition) {\n        send(a);\n        send(a);\n    }\n}');
	});

	test('one statement is a run of one, and a try closes with a whole catch clause', () => {
		assert.strictEqual(wrapped(['send'], 'try'), [
			'function h(items) {',
			'\tconst a = one(items);',
			'\tconst b = two(a);',
			'\ttry {',
			'\t\tsend(b);',
			'\t} catch (error) {',
			'\t}',
			'\treturn b;',
			'}',
		].join('\n'));
	});

	// `catch (error)` names its error inside the catch block, which is written empty, so lines that
	// read an `error` of their own go on reading it inside the try block.
	test('a try is written round lines that read an error, which its catch does not reach', () => {
		const reads = ['function h(error) {', '\tlog(error);', '}'].join('\n');

		assert.strictEqual(wrapped(['log'], 'try', reads),
			['function h(error) {', '\ttry {', '\t\tlog(error);', '\t} catch (error) {', '\t}', '}'].join('\n'));
	});

	// The reason this is not done by looking for nodes written between the ones picked out. Between
	// the end of `b()` and the start of `c()` there is no node at all, yet they are in different
	// blocks - and wrapping them by span produces balanced braces that parse perfectly well and put
	// `c()` inside the `if`, which is a different program arrived at silently.
	test('statements from different blocks are refused rather than quietly reparented', () => {
		const across = ['function h(x) {', '\tif (x) {', '\t\tb();', '\t}', '\tc();', '}'].join('\n');

		assert.strictEqual(wrapped(['b', 'c'], 'if', across),
			'refused: these statements are not in the same block, so there is no one place to put them');
	});

	test('what is not a run of consecutive statements is refused with the reason', () => {
		const braceless = 'function h(x) {\n\tif (x) go();\n}';
		const shared = 'function h() {\n\tp(); q();\n\tr();\n}';
		const value = 'function h(a, b) {\n\tuse(a * b);\n}';
		const blueprint = blueprintsFromSource('sample.ts', RUN)[0];

		assert.deepStrictEqual({
			skipping: wrapped(['one', 'send'], 'if'),
			braceless: wrapped(['go'], 'if', braceless),
			sharingALine: wrapped(['q'], 'if', shared),
			anExpression: wrapped(['*'], 'if', value),
			theEntry: edited({ op: 'wrap', nodes: [blueprint.nodes[0].id], kind: 'if' }),
			nothing: edited({ op: 'wrap', nodes: [], kind: 'if' }),
			unknown: edited({ op: 'wrap', nodes: ['nope'], kind: 'if' }),
		}, {
			skipping: 'refused: these statements do not follow one another, and what is between them would be wrapped too',
			braceless: 'refused: that statement is the whole body of a branch written without braces',
			sharingALine: 'refused: these statements share their lines with other code',
			anExpression: 'refused: * works out a value inside a statement, so there is no line here to wrap',
			// The entry node's span is the whole function declaration, which is a statement on a
			// statement list - so without saying so here, wrapping it wraps the function in itself.
			theEntry: 'refused: the entry node is the function signature, not a statement',
			nothing: 'refused: nothing to wrap',
			unknown: 'refused: no node nope on this canvas',
		});
	});

	// A comment belongs to the line below it, so it goes inside with that line. Directives most of
	// all: left above the header, an eslint-disable-next-line would start applying to the `if`.
	test('comments and directives written above the first statement go inside with it', () => {
		const noted = [
			'function h(x) {',
			'\t// why this happens',
			'\t// eslint-disable-next-line no-console',
			'\tconsole.log(x);',
			'\tnext();',
			'}',
		].join('\n');

		assert.strictEqual(wrapped(['log', 'next'], 'if', noted), [
			'function h(x) {',
			'\tif (condition) {',
			'\t\t// why this happens',
			'\t\t// eslint-disable-next-line no-console',
			'\t\tconsole.log(x);',
			'\t\tnext();',
			'\t}',
			'}',
		].join('\n'));
	});

	test('a comment written after the last statement goes inside with it', () => {
		const trailing = ['function h() {', '\tp();', '\tq(); // why', '\tr();', '}'].join('\n');

		assert.strictEqual(wrapped(['p', 'q'], 'if', trailing), [
			'function h() {',
			'\tif (condition) {',
			'\t\tp();',
			'\t\tq(); // why',
			'\t}',
			'\tr();',
			'}',
		].join('\n'));
	});

	// Indenting works a line at a time, which inside a string that runs over several lines means
	// putting a tab into the string. The file still parses, so the guard at the end of planEdit
	// would wave it through - which is the one failure this module exists to make impossible.
	test('lines holding a string that runs over more than one line are refused, not indented', () => {
		const multiline = ['function h() {', '\tconst m = `hello', 'world`;', '\tsend(m);', '}'].join('\n');

		assert.strictEqual(wrapped(['m', 'send'], 'if', multiline),
			'refused: a string in these lines runs over more than one line, so they cannot be indented');
	});

	// `for (const item of items)` written round lines that already read an `item` rebinds it: legal
	// code, different program. Refused only where the name is read here, so wrapping lines that
	// merely sit in a function mentioning `item` elsewhere still works.
	test('a header declaring a name the lines already read is refused', () => {
		const reads = ['function h(item) {', '\tuse(item);', '\tlog(item);', '}'].join('\n');
		const doesNot = ['function h(item) {', '\tuse(1);', '\tlog(2);', '}'].join('\n');

		assert.deepStrictEqual({
			shadowing: wrapped(['use', 'log'], 'forEach', reads),
			clear: wrapped(['use', 'log'], 'forEach', doesNot),
		}, {
			shadowing: 'refused: these lines read item, and for each would give that name a different meaning',
			clear: ['function h(item) {', '\tfor (const item of items) {', '\t\tuse(1);', '\t\tlog(2);', '\t}', '}'].join('\n'),
		});
	});

	// A return partway through a wrapped run changes what runs after it, which is what the reader
	// asked for. It still parses and still means something, so it is not this module's to refuse.
	test('a run holding a return, and a branch with its own body, are wrapped whole', () => {
		const branching = ['function h(x) {', '\tp();', '\tif (x) {', '\t\treturn 1;', '\t}', '\tq();', '}'].join('\n');

		assert.strictEqual(wrapped(['p', 'branch', 'q'], 'try', branching), [
			'function h(x) {',
			'\ttry {',
			'\t\tp();',
			'\t\tif (x) {',
			'\t\t\treturn 1;',
			'\t\t}',
			'\t\tq();',
			'\t} catch (error) {',
			'\t}',
			'}',
		].join('\n'));
	});

	test('a file written with CRLF is wrapped the same way, and keeps its line endings', () => {
		const crlf = RUN.replace(/\n/g, '\r\n');

		assert.deepStrictEqual({
			sameAsLf: wrapped(['one', 'two', 'send'], 'if', crlf).replace(/\r\n/g, '\n') === wrapped(['one', 'two', 'send'], 'if'),
			noBareNewline: !/[^\r]\n/.test(wrapped(['one', 'two', 'send'], 'if', crlf)),
		}, {
			sameAsLf: true,
			noBareNewline: true,
		});
	});
});

suite('Nexus Blueprint - removing several nodes at once', () => {

	/** Removes the nodes whose boxes say these things, and returns the file or the refusal. */
	function removed(titles: readonly string[], source = SOURCE): string {
		const blueprint = blueprintsFromSource('sample.ts', source)[0];
		const ids = titles.map(title => {
			const found = blueprint.nodes
				.filter(node => node.title === title)
				.sort((left, right) => left.span.start - right.span.start)[0];
			assert.ok(found, `no node titled ${title}`);
			return found.id;
		});
		const plan = planRemovals(blueprint, source, ids);
		if (!plan.ok) {
			return `refused: ${plan.reason}`;
		}
		const applied = applyEdits(source, plan.edits);
		return applied.ok ? applied.text : `refused: ${applied.reason}`;
	}

	test('every statement picked out goes, in one set of edits', () => {
		assert.strictEqual(removed(['sum', 'log']), 'function report(user, items) {\n\treturn total;\n}');
	});

	// A branch takes its own body with it, so a statement inside another one that is going was
	// never going to survive. Planned one at a time this was a removal against a stale span; planned
	// together it is simply left to the removal that already covers it.
	test('a statement inside a branch that is also going is left to it rather than removed twice', () => {
		const nested = ['function h(x) {', '\tif (x) {', '\t\tinside();', '\t}', '\tafter();', '}'].join('\n');
		const blueprint = blueprintsFromSource('sample.ts', nested)[0];
		const ids = ['branch', 'inside'].map(title => blueprint.nodes.find(node => node.title === title)!.id);
		const plan = planRemovals(blueprint, nested, ids);
		assert.ok(plan.ok);

		assert.deepStrictEqual({
			text: applyEdits(nested, plan.edits).ok ? (applyEdits(nested, plan.edits) as { text: string }).text : 'overlap',
			removed: plan.removed,
			nested: plan.nested,
		}, {
			text: 'function h(x) {\n\tafter();\n}',
			removed: 1,
			nested: 1,
		});
	});

	// Select-all reaches for every node there is, so it always holds the entry and every expression.
	// Refusing the set would turn the most obvious gesture on the canvas into a hard no.
	test('the entry and the expressions are dropped from the set rather than refusing it', () => {
		const blueprint = blueprintsFromSource('sample.ts', SOURCE)[0];
		const everything = blueprint.nodes.map(node => node.id);
		const plan = planRemovals(blueprint, SOURCE, everything);
		assert.ok(plan.ok);

		assert.strictEqual(applyEdits(SOURCE, plan.edits).ok
			? (applyEdits(SOURCE, plan.edits) as { text: string }).text
			: 'overlap', 'function report(user, items) {\n}');
	});

	test('a set with nothing removable in it is refused with the reason that one node would give', () => {
		const value = 'function h(a, b) {\n\tuse(a * b);\n}';
		const blueprint = blueprintsFromSource('sample.ts', SOURCE)[0];

		assert.deepStrictEqual({
			onlyAnExpression: removed(['*'], value),
			onlyTheEntry: (() => {
				const plan = planRemovals(blueprint, SOURCE, [blueprint.nodes[0].id]);
				return plan.ok ? 'allowed' : plan.reason;
			})(),
			nothingAtAll: (() => {
				const plan = planRemovals(blueprint, SOURCE, []);
				return plan.ok ? 'allowed' : plan.reason;
			})(),
			unknown: (() => {
				const plan = planRemovals(blueprint, SOURCE, ['nope']);
				return plan.ok ? 'allowed' : plan.reason;
			})(),
			movedOn: (() => {
				const plan = planRemovals(blueprint, `${SOURCE}\n`, [blueprint.nodes[1].id]);
				return plan.ok ? 'allowed' : plan.reason;
			})(),
		}, {
			onlyAnExpression: 'refused: * works out a value inside a statement, so there is no line here to remove',
			onlyTheEntry: 'the entry node is the function signature, not a statement',
			nothingAtAll: 'nothing to remove',
			unknown: 'no node nope on this canvas',
			movedOn: 'the file changed since this drawing was made',
		});
	});

	test('a file written with CRLF is left with CRLF after several removals', () => {
		const crlf = SOURCE.replace(/\n/g, '\r\n');

		assert.deepStrictEqual({
			sameAsLf: removed(['sum', 'log'], crlf).replace(/\r\n/g, '\n') === removed(['sum', 'log']),
			noBareNewline: !/[^\r]\n/.test(removed(['sum', 'log'], crlf)),
		}, {
			sameAsLf: true,
			noBareNewline: true,
		});
	});
});

suite('Nexus Blueprint - what a statement takes with it', () => {

	const NOTED = ['function h(x) {', '\t// why this matters', '\tfirst(x);', '\tsecond(x);', '}'].join('\n');
	const DIRECTIVE = ['function h(x) {', '\t// eslint-disable-next-line no-console', '\tconsole.log(x);', '\tsecond(x);', '}'].join('\n');

	// A comment left behind does not merely linger, it reattaches. Measured on the sample below,
	// removing `first(x)` left `// why this matters` sitting over `second(x)`, describing something
	// it was never written for - which reads as a comment that has always been wrong.
	test('removing a statement takes the comment written above it', () => {
		assert.strictEqual(edited({ op: 'remove', node: id('first', NOTED) }, NOTED),
			['function h(x) {', '\tsecond(x);', '}'].join('\n'));
	});

	// The same rule from the other end: what the removal takes, the move has to put back. Moving a
	// console.log away from its eslint-disable-next-line deleted the directive outright and left
	// the line running without the exemption it was given.
	test('moving a statement carries its comment and its directives with it', () => {
		assert.deepStrictEqual({
			comment: edited({ op: 'move', node: id('first', NOTED), after: id('second', NOTED) }, NOTED),
			directive: edited({ op: 'move', node: id('log', DIRECTIVE), after: id('second', DIRECTIVE) }, DIRECTIVE),
		}, {
			comment: ['function h(x) {', '\tsecond(x);', '\t// why this matters', '\tfirst(x);', '}'].join('\n'),
			directive: ['function h(x) {', '\tsecond(x);', '\t// eslint-disable-next-line no-console', '\tconsole.log(x);', '}'].join('\n'),
		});
	});

	test('a comment written after a statement, and one over several lines, go with it too', () => {
		const trailing = ['function h(x) {', '\tfirst(x); // right here', '\tsecond(x);', '}'].join('\n');
		const spread = ['function h(x) {', '\t// this one runs', '\t// over two lines', '\tfirst(x);', '\tsecond(x);', '}'].join('\n');

		assert.deepStrictEqual({
			trailing: edited({ op: 'remove', node: id('first', trailing) }, trailing),
			spread: edited({ op: 'remove', node: id('first', spread) }, spread),
			movedSpread: edited({ op: 'move', node: id('first', spread), after: id('second', spread) }, spread),
		}, {
			trailing: ['function h(x) {', '\tsecond(x);', '}'].join('\n'),
			spread: ['function h(x) {', '\tsecond(x);', '}'].join('\n'),
			movedSpread: ['function h(x) {', '\tsecond(x);', '\t// this one runs', '\t// over two lines', '\tfirst(x);', '}'].join('\n'),
		});
	});

	// A comment belongs to the statement it touches. One with a blank line under it is about the
	// block rather than the line, is not read as a note in the first place, and must stay put.
	test('a comment separated by a blank line belongs to the block and is left alone', () => {
		const detached = ['function h(x) {', '\t// about all of this', '', '\tfirst(x);', '\tsecond(x);', '}'].join('\n');

		assert.strictEqual(edited({ op: 'remove', node: id('first', detached) }, detached),
			['function h(x) {', '\t// about all of this', '', '\tsecond(x);', '}'].join('\n'));
	});

	test('removing several statements takes each of their comments', () => {
		const many = [
			'function h(x) {',
			'\t// the first one',
			'\tfirst(x);',
			'\t// the second one',
			'\tsecond(x);',
			'\tthird(x);',
			'}',
		].join('\n');
		const blueprint = blueprintsFromSource('sample.ts', many)[0];
		const ids = ['first', 'second'].map(title => blueprint.nodes.find(node => node.title === title)!.id);
		const plan = planRemovals(blueprint, many, ids);
		assert.ok(plan.ok);
		const applied = applyEdits(many, plan.edits);
		assert.ok(applied.ok);

		assert.strictEqual(applied.text, ['function h(x) {', '\tthird(x);', '}'].join('\n'));
	});
});

suite('Nexus Blueprint - running from an execution output', () => {

	/** The first node of this kind, or titled this. */
	function node(source: string, which: string): string {
		const found = blueprintsFromSource('sample.ts', source)[0].nodes.find(candidate => candidate.kind === which || candidate.title === which);
		assert.ok(found, `no node ${which}`);
		return found.id;
	}

	const BRANCH = [
		'function f(c: boolean) {',
		'\tif (c) {',
		'\t}',
		'\tlater();',
		'\tx();',
		'}',
	].join('\n');

	test('a wire from then puts the step inside the branch, and one from else writes the else it needs', () => {
		assert.deepStrictEqual({
			then: edited({ op: 'move', node: node(BRANCH, 'x'), after: node(BRANCH, 'branch'), pin: 'then' }, BRANCH),
			else: edited({ op: 'move', node: node(BRANCH, 'x'), after: node(BRANCH, 'branch'), pin: 'else' }, BRANCH),
			out: edited({ op: 'move', node: node(BRANCH, 'x'), after: node(BRANCH, 'branch'), pin: 'out' }, BRANCH),
		}, {
			then: 'function f(c: boolean) {\n\tif (c) {\n\t\tx();\n\t}\n\tlater();\n}',
			else: 'function f(c: boolean) {\n\tif (c) {\n\t} else {\n\t\tx();\n\t}\n\tlater();\n}',
			out: 'refused: branch has no execution output out',
		});
	});

	const SPACED = [
		'class K {',
		'    m(c: boolean) {',
		'        a();',
		'        if (c) b();',
		'        for (const i of xs) {',
		'            use(i);',
		'        }',
		'        switch (c) {',
		'            case true:',
		'                one();',
		'                break;',
		'        }',
		'    }',
		'}',
	].join('\n');

	test('each body is entered where its statements start, in the file\'s own indentation', () => {
		const into = (which: string, pin: string) => edited({ op: 'insertAfter', node: node(SPACED, which), pin, text: 'first();' }, SPACED).split('\n');
		assert.deepStrictEqual({
			entry: into('entry', 'out').slice(1, 4),
			braceless: into('branch', 'then').slice(3, 7),
			loop: into('loop', 'body').slice(4, 7),
			case: into('switch', 'c0').slice(8, 11),
			unmatched: into('switch', 'unmatched').slice(9, 14),
		}, {
			entry: ['    m(c: boolean) {', '        first();', '        a();'],
			braceless: ['        if (c) {', '            first();', '            b();', '        }'],
			loop: ['        for (const i of xs) {', '            first();', '            use(i);'],
			case: ['            case true:', '                first();', '                one();'],
			unmatched: ['                one();', '                break;', '            default:', '                first();', '        }'],
		});
	});

	test('a template written with tabs lands in a file indented with spaces as spaces', () => {
		const lines = edited({ op: 'insertAfter', node: node(SPACED, 'a'), text: 'switch (value) {\n\tcase 0:\n\t\tbreak;\n}' }, SPACED).split('\n');
		assert.deepStrictEqual(lines.slice(3, 6), ['        switch (value) {', '            case 0:', '                break;']);
	});

	test('a wire from the entry makes the step the first one, inside the function rather than after it', () => {
		assert.strictEqual(edited({ op: 'move', node: node(SPACED, 'one'), after: node(SPACED, 'entry'), pin: 'out' }, SPACED).split('\n').slice(1, 4).join('\n'),
			'    m(c: boolean) {\n        one();\n        a();');
	});

	test('a step is not moved where whatever reads its name could no longer reach it', () => {
		const source = 'function f(z: boolean) {\n\tconst a = g();\n\tuse(a);\n\tif (z) {\n\t}\n}';
		assert.deepStrictEqual([
			edited({ op: 'move', node: node(source, 'g'), after: node(source, 'use') }, source),
			edited({ op: 'move', node: node(source, 'g'), after: node(source, 'branch'), pin: 'then' }, source),
			edited({ op: 'move', node: node(source, 'branch'), after: node(source, 'branch'), pin: 'then' }, source),
		], [
			'refused: use reads what g hands out, and would no longer be able to',
			'refused: use reads what g hands out, and would no longer be able to',
			'refused: a node cannot be moved inside itself',
		]);
	});

	test('a default that a case above would run on into is refused rather than written', () => {
		const source = 'function f(v: number) {\n\tswitch (v) {\n\t\tcase 1:\n\t\t\tone();\n\t}\n}';
		assert.strictEqual(edited({ op: 'insertAfter', node: node(source, 'switch'), pin: 'unmatched', text: 'other();' }, source),
			'refused: the last case runs on into whatever is written after it, so a default there would run for it too');
	});
});

suite('Nexus Blueprint - edits that parse and still change what the code does', () => {

	/** The node whose box says this, in the first function of that text. */
	function at(source: string, title: string): string {
		const found = blueprintsFromSource('sample.ts', source)[0].nodes.find(candidate => candidate.title === title || candidate.kind === title);
		assert.ok(found, `no node ${title}`);
		return found.id;
	}

	test('a file JavaScript would refuse to load is refused even though it parses', () => {
		const loop = 'function f() {\n\tfor (const x of y) {\n\t\tgo(x);\n\t}\n\tafter();\n}';
		const param = 'function f(value) {\n\tgo(value);\n}';
		assert.deepStrictEqual([
			edited({ op: 'insertAfter', node: at(loop, 'after'), text: 'continue;' }, loop),
			edited({ op: 'insertAfter', node: at(param, 'go'), text: 'const value = 0;' }, param),
		], [
			'refused: that edit would leave code JavaScript refuses to load: Illegal continue statement: no surrounding iteration statement',
			'refused: that edit would leave code JavaScript refuses to load: Identifier \'value\' has already been declared',
		]);
	});

	test('a pin or an operator retyped keeps the sum the box shows', () => {
		const product = 'function f(a, b, c, d) {\n\treturn a * b;\n}';
		const mixed = 'function f(a, b, c) {\n\treturn a - b * c;\n}';
		const line = (result: string) => result.split('\n')[1] ?? result;
		const times = blueprintsFromSource('sample.ts', product)[0].nodes.find(node => node.title === '*')!;
		assert.deepStrictEqual([
			line(edited({ op: 'setPin', node: times.id, pin: times.inputs.find(pin => pin.text === 'b')!.id, text: 'c + d' }, product)),
			line(edited({ op: 'setTitle', node: at(mixed, '*'), text: '+' }, mixed)),
			line(edited({ op: 'setTitle', node: at(mixed, '-'), text: '+' }, mixed)),
			edited({ op: 'setTitle', node: at('function f(a, b, c) {\n\treturn a + b * c;\n}', '+'), text: '**' }, 'function f(a, b, c) {\n\treturn a + b * c;\n}'),
		], [
			'\treturn a * (c + d);',
			'\treturn a - (b + c);',
			'\treturn a + b * c;',
			'refused: ** would take its operands apart here; put brackets round them in the text first',
		]);
	});

	test('what is added after a statement sharing its line does not swallow its neighbour', () => {
		const source = 'function f(a) {\n\tfirst(a); second(a);\n\tthird(a); // why\n}';
		assert.strictEqual(edited({ op: 'move', node: at(source, 'third'), after: at(source, 'first') }, source),
			'function f(a) {\n\tfirst(a);\n\tthird(a); // why\n\tsecond(a);\n}');
	});

	test('a string over several lines is not indented on the way in', () => {
		const source = 'function f() {\n\tgo();\n}';
		assert.strictEqual(edited({ op: 'insertAfter', node: at(source, 'go'), text: 'const s = `one\ntwo`;' }, source),
			'function f() {\n\tgo();\n\tconst s = `one\ntwo`;\n}');
	});

	test('a value worked out only some of the time is not given a name above the statement', () => {
		const cases = [
			['function f(user) {\n\treturn user && load(user.id);\n}', 'load'],
			['function f(c) {\n\treturn c ? big() : 0;\n}', 'big'],
			['function f(q) {\n\twhile (q.size() > 0) {\n\t\tq.pop();\n\t}\n}', '>'],
		];
		assert.deepStrictEqual(cases.map(([source, title]) => edited({ op: 'extract', node: at(source, title), text: 'v' }, source)), [
			'refused: load is only worked out when what is on the left of it does not already decide the answer, and a name above the statement would work it out every time',
			'refused: big is only worked out on one side of a choice, and a name above the statement would work it out every time',
			'refused: > is only worked out when the loop checks whether to go round again, and a name above the statement would work it out every time',
		]);
	});

	test('a name the file already gives is not given again by extracting', () => {
		const source = 'import { limit } from "x";\nfunction f(a) {\n\treturn g(a * 2);\n}';
		assert.strictEqual(edited({ op: 'extract', node: at(source, '*'), text: 'limit' }, source), 'refused: limit is already the name of something here');
	});

	test('a note stays one comment, on the statement it was written for', () => {
		const shared = 'function f(a) {\n\ta(); b();\n}';
		const single = 'function f(a) {\n\tfirst(a);\n}';
		assert.deepStrictEqual([
			edited({ op: 'setNote', node: at(single, 'first'), text: 'line one\nsecond()' }, single),
			edited({ op: 'setNote', node: at(shared, 'b'), text: 'about b' }, shared),
		], [
			'function f(a) {\n\t// line one second()\n\tfirst(a);\n}',
			'function f(a) {\n\ta(); b(); // about b\n}',
		]);
	});

	test('an else that would belong to an inner if is refused', () => {
		const source = 'function f(a, b) {\n\tif (a)\n\t\tif (b) x();\n}';
		assert.strictEqual(edited({ op: 'addElse', node: at(source, 'branch') }, source),
			'refused: the branch it runs ends in an if of its own, which an else written here would belong to');
	});

	test('a call written with a trailing comma takes and gives up arguments around it', () => {
		const source = 'function f(a, b) {\n\tgo(a, b,);\n}';
		assert.deepStrictEqual([
			edited({ op: 'addArgument', node: at(source, 'go') }, source),
			edited({ op: 'removeArgument', node: at(source, 'go'), pin: 'a1' }, source),
		], [
			'function f(a, b) {\n\tgo(a, b, 0,);\n}',
			'function f(a, b) {\n\tgo(a,);\n}',
		]);
	});

	test('a loop is not written round a break that belongs to the loop outside it', () => {
		const source = 'function f(v) {\n\twhile (v) {\n\t\tgo();\n\t\tbreak;\n\t}\n}';
		const blueprint = blueprintsFromSource('sample.ts', source)[0];
		const run = blueprint.nodes.filter(node => node.title === 'go' || node.title === 'break').map(node => node.id);
		assert.strictEqual(edited({ op: 'wrap', nodes: run, kind: 'while' }, source),
			'refused: these lines leave what they are in with a break or continue, and while would make it leave the new loop instead');
	});

	test('a parameter is renamed everywhere it is read, its default values included', () => {
		const source = 'function f(total: number, x = total) {\n\tconst o = { total };\n\treturn total + o.total;\n}';
		const entry = blueprintsFromSource('sample.ts', source)[0].nodes.find(node => node.kind === 'entry')!;
		assert.strictEqual(edited({ op: 'rename', node: entry.id, pin: entry.outputs.find(pin => pin.name === 'total')!.id, text: 'sum' }, source),
			'function f(sum: number, x = sum) {\n\tconst o = { total: sum };\n\treturn sum + o.total;\n}');
	});

	test('a statement is moved up past the values it carries with it', () => {
		const source = 'function f(a) {\n\tconst b = 1;\n\tlog(a * 2);\n}';
		assert.strictEqual(edited({ op: 'move', node: at(source, 'log'), after: at(source, 'entry') }, source),
			'function f(a) {\n\tlog(a * 2);\n\tconst b = 1;\n}');
	});

	test('the edge cases a second audit proved: each keeps what the code does, or is refused', () => {
		const planned = (fileName: string, source: string, pick: (node: { id: string; kind: string; title: string; outputs: readonly { id: string; name: string }[] }) => boolean, make: (id: string, outputs: readonly { id: string; name: string }[]) => BlueprintEdit) => {
			const blueprint = blueprintsFromSource(fileName, source).find(candidate => candidate.nodes.some(pick))!;
			const node = blueprint.nodes.find(pick)!;
			const plan = planEdit(blueprint, source, make(node.id, node.outputs));
			return plan.ok ? (applyEdits(source, plan.edits) as { text: string }).text : `refused: ${plan.reason}`;
		};
		const titled = (title: string) => (node: { title: string }) => node.title === title;
		assert.deepStrictEqual({
			optionalCallArgument: planned('a.ts', 'function f(a) {\n\ta?.run(make());\n}', titled('make'), id => ({ op: 'extract', node: id, text: 'made' })),
			loopInitializer: planned('a.ts', 'function f(n) {\n\tfor (let i = 0, j = twice(i); i < n; i++) {\n\t\tgo(j);\n\t}\n}', titled('twice'), id => ({ op: 'extract', node: id, text: 'tw' })),
			spread: planned('a.ts', 'function f(xs, ys) {\n\tgo(...xs);\n}', titled('go'), id => ({ op: 'setPin', node: id, pin: 'a0', text: 'ys' })),
			parameterProperty: planned('a.ts', 'class K {\n\tconstructor(private readonly total: number) {\n\t\tuse(total);\n\t}\n}', node => node.kind === 'entry',
				(id, outputs) => ({ op: 'rename', node: id, pin: outputs.find(pin => pin.name === 'total')!.id, text: 'sum' })),
			lowerCaseTag: planned('a.tsx', 'function F(props) {\n\tconst Item = pick(props);\n\treturn <Item />;\n}', node => node.outputs.some(pin => pin.name === 'Item'),
				(id, outputs) => ({ op: 'rename', node: id, pin: outputs.find(pin => pin.name === 'Item')!.id, text: 'item' })),
			directiveKept: planned('a.ts', 'function f() {\n\t// why\n\t// @ts-expect-error\n\tgo(1);\n}', titled('go'), id => ({ op: 'setNote', node: id, text: 'because' })),
			moduleFile: planned('a.mts', 'const u = import.meta.url;\nexport function f() {\n\tconst a = 1;\n\tgo(a);\n}', titled('go'), id => ({ op: 'insertAfter', node: id, text: 'const a = 2;' })),
			emptyBlock: planned('a.ts', 'function f(c) {\n\tif (c) {}\n}', node => node.kind === 'branch', id => ({ op: 'insertAfter', node: id, pin: 'then', text: 'x();' })),
			loopStep: planned('a.ts', 'function f(n) {\n\tfor (let i = 0, j = n; i < n; j--) {\n\t\tgo(i);\n\t}\n}', node => node.kind === 'loop', id => ({ op: 'setPin', node: id, pin: 'step', text: 'i++' })),
		}, {
			optionalCallArgument: 'refused: make is only worked out as part of a chain that stops at the first missing value, and a name above the statement would work it out every time',
			loopInitializer: 'refused: twice reads i, which does not exist yet above the statement',
			spread: 'function f(xs, ys) {\n\tgo(...ys);\n}',
			parameterProperty: 'refused: total is also a field of the class, read as this.total wherever it is used',
			lowerCaseTag: 'refused: Item is used as a tag, and a tag starting in lower case is an HTML element rather than Item',
			directiveKept: 'function f() {\n\t// because\n\t// @ts-expect-error\n\tgo(1);\n}',
			moduleFile: 'refused: that edit would leave code JavaScript refuses to load: Identifier \'a\' has already been declared',
			emptyBlock: 'function f(c) {\n\tif (c) {\n\t\tx();\n\t}\n}',
			loopStep: 'function f(n) {\n\tfor (let i = 0, j = n; i < n; i++) {\n\t\tgo(i);\n\t}\n}',
		});
	});

	test('a step written before another goes above its comment and directives, or in front of it on a shared line', () => {
		const own = 'function f() {\n\t// why\n\t// eslint-disable-next-line\n\tgo();\n}';
		const shared = 'function f(v) {\n\tswitch (v) {\n\t\tcase 1: go(); break;\n\t}\n}';
		const at = (source: string, title: string) => blueprintsFromSource('sample.ts', source)[0].nodes.find(node => node.title === title)!.id;
		assert.deepStrictEqual([
			edited({ op: 'insertBefore', node: at(own, 'go'), text: 'first();' }, own),
			edited({ op: 'insertBefore', node: at(shared, 'go'), text: 'first();' }, shared),
		], [
			'function f() {\n\tfirst();\n\t// why\n\t// eslint-disable-next-line\n\tgo();\n}',
			'function f(v) {\n\tswitch (v) {\n\t\tcase 1: first();\n\t\tgo(); break;\n\t}\n}',
		]);
	});

	test('a selection holding a branch and its body is a run of one, for wrapping and for collapsing alike', () => {
		const source = 'function f(c) {\n\tif (c) {\n\t\tgo();\n\t}\n\tafter();\n}';
		const blueprint = blueprintsFromSource('sample.ts', source)[0];
		const all = blueprint.nodes.map(node => node.id);
		const plan = planEdit(blueprint, source, { op: 'wrap', nodes: blueprint.nodes.filter(node => node.kind !== 'entry').map(node => node.id), kind: 'try' });
		assert.deepStrictEqual({
			wrapped: plan.ok ? (applyEdits(source, plan.edits) as { text: string }).text : plan.reason,
			collapsed: statementRun(blueprint, source, all),
			stale: statementRun(blueprint, `${source}\n`, all),
		}, {
			wrapped: 'function f(c) {\n\ttry {\n\t\tif (c) {\n\t\t\tgo();\n\t\t}\n\t\tafter();\n\t} catch (error) {\n\t}\n}',
			collapsed: { ok: true, start: source.indexOf('if'), end: source.indexOf('after();') + 'after();'.length },
			stale: { ok: false, reason: 'the file changed since this drawing was made' },
		});
	});

	test('first in a body means after its directives, so the function stays strict', () => {
		const source = 'function f(a) {\n\t\'use strict\';\n\tgo(a);\n}';
		const entry = blueprintsFromSource('sample.ts', source)[0].nodes.find(node => node.kind === 'entry')!;
		assert.strictEqual(edited({ op: 'insertAfter', node: entry.id, text: 'first();' }, source),
			'function f(a) {\n\t\'use strict\';\n\tfirst();\n\tgo(a);\n}');
	});

	test('a statement written again keeps its comment and its line, and is held to the compile check', () => {
		const source = 'function f(a) {\n\t// why\n\tlog(a);\n}';
		const log = blueprintsFromSource('sample.ts', source)[0].nodes.find(node => node.title === 'log')!;
		assert.deepStrictEqual([
			edited({ op: 'replace', node: log.id, text: 'log(a, a);' }, source),
			edited({ op: 'replace', node: log.id, text: 'continue;' }, source),
			edited({ op: 'replace', node: log.id, text: '  ' }, source),
		], [
			'function f(a) {\n\t// why\n\tlog(a, a);\n}',
			'refused: that edit would leave code JavaScript refuses to load: Illegal continue statement: no surrounding iteration statement',
			'refused: nothing to write there; remove it instead',
		]);
	});
});
