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

	test('removing an else-if empties the else rather than leaving it dangling', () => {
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
			'\t} else ;',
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
				body: 'function f() { a();\nb(); }\n',
				sharedLine: 'function order() {\n\topen();\n\twrite(); close();\n}\n',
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
});
