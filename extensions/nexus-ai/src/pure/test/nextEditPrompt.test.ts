/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { asksAModel, contextLinesFor, CURRENT, installedNextEditModel, isNextEditModel, NEXT_EDIT_MODEL, nextEditModelFor, SEPARATOR, UPDATED, frameNextEdit, frameSweep, historyDiff, narrowTo, nextEditFormatOf, parseNextEdit, parseSweep, sweepMaxTokens } from '../nextEditPrompt';

const EVENT = { path: 'src/tax.ts', line: 11, was: '\tconst total = sum(items);', now: '\tconst total = sum(items, rate);' };
const SITE = {
	path: 'src/report.ts',
	before: ['export function report(order: Order) {', '\tconst lines = order.lines;'],
	region: '\tconst owed = sum(lines);',
	after: ['\treturn owed;', '}'],
};
const STOPS = ['<|endoftext|>', '<|file_sep|>'];

suite('Nexus AI - asking a model what goes at the next place', () => {

	test('the change just made is written as a diff of the one line it was', () => {
		assert.strictEqual(historyDiff(EVENT), [
			'--- a/src/tax.ts',
			'+++ b/src/tax.ts',
			'@@ -12,1 +12,1 @@',
			'-\tconst total = sum(items);',
			'+\tconst total = sum(items, rate);',
		].join('\n'));
	});

	/**
	 * Both halves have to be non-empty or Ollama stops treating this as a fill-in-the-middle
	 * request and answers with prose about the code instead - the trap already written down in
	 * notes/tab-completion.md. Here that is guaranteed by the shape rather than patched afterwards.
	 */
	test('the question is framed with the place between markers and the code after it in the suffix', () => {
		const framed = frameNextEdit(EVENT, SITE, 'qwen', 'nexus', STOPS);
		assert.ok(framed.prefix.startsWith('<|repo_name|>nexus\n<|file_sep|>edit_history\n'));
		assert.ok(framed.prefix.includes('<|file_sep|>src/report.ts\n'));
		assert.ok(framed.prefix.endsWith(`${CURRENT}\n\tconst owed = sum(lines);\n${SEPARATOR}\n`));
		assert.strictEqual(framed.suffix, '\n\treturn owed;\n}\n');
		assert.ok(framed.prefix.length > 0 && framed.suffix.length > 0);
		assert.ok(framed.stop.some(one => UPDATED.startsWith(one)));
	});

	test('a model with no file separator of its own is given the same thing as comments', () => {
		const framed = frameNextEdit(EVENT, SITE, undefined, 'nexus', STOPS);
		assert.ok(framed.prefix.startsWith('// the change just made, in src/tax.ts\n'));
		assert.ok(framed.prefix.includes('// --- a/src/tax.ts'));
	});

	/** The stop sequence is stripped before anybody sees it, so the refusal cannot be one. */
	test('the refusal survives into the answer rather than being a stop sequence', () => {
		const framed = frameNextEdit(EVENT, SITE, 'qwen', 'nexus', STOPS);
		assert.ok(!framed.stop.some(one => one.includes('NO_EDITS')));
		assert.deepStrictEqual(parseNextEdit('NO_EDITS', SITE.region, STOPS), { kind: 'no' });
		assert.deepStrictEqual(parseNextEdit('\nNO_EDITS\n', SITE.region, STOPS), { kind: 'no' });
	});

	test('a rewritten line comes back as the line', () => {
		assert.deepStrictEqual(
			parseNextEdit('\tconst owed = sum(lines, rate);\n', SITE.region, STOPS),
			{ kind: 'edit', replacement: '\tconst owed = sum(lines, rate);' },
		);
	});

	test('the same line back again is a refusal, not an edit', () => {
		assert.deepStrictEqual(parseNextEdit(SITE.region, SITE.region, STOPS), { kind: 'no' });
	});

	/**
	 * Measured, not imagined: asked this question for real, `qwen2.5-coder:7b` answered with the
	 * right line, closed the region with `>>>>>>> OTHER` - git's other spelling, not the one it was
	 * given - and then carried on writing the rest of the function. Rejecting that for being more
	 * than one line would have thrown away a correct answer.
	 */
	test('a model that closes the region in its own words is read up to where it closed it', () => {
		assert.deepStrictEqual(
			parseNextEdit('\tconst owed = sum(lines, rate);\n>>>>>>> OTHER\n\treturn owed;\n}', SITE.region, STOPS),
			{ kind: 'edit', replacement: '\tconst owed = sum(lines, rate);' },
		);
	});

	test('anything that is not one line of code in the same shape is thrown away', () => {
		const region = SITE.region;
		assert.strictEqual(parseNextEdit('', region, STOPS).kind, 'unusable');
		assert.strictEqual(parseNextEdit('\tconst a = 1;\n\tconst b = 2;', region, STOPS).kind, 'unusable');
		assert.strictEqual(parseNextEdit('const owed = sum(lines, rate);', region, STOPS).kind, 'unusable');
		assert.strictEqual(parseNextEdit('\tconst owed = x;<|endoftext|>', region, STOPS).kind, 'unusable');
		assert.strictEqual(parseNextEdit('\tconst owed = <|cursor|>;', region, STOPS).kind, 'unusable');
	});

	/**
	 * The editor draws a word being replaced rather than a line being rewritten, which is both
	 * quieter and easier to read - so what is offered is the part that differs, not the whole line.
	 */
	test('what is offered is the part of the line that differs', () => {
		assert.deepStrictEqual(
			narrowTo('\tconst owed = sum(lines);', '\tconst owed = sum(lines, rate);'),
			{ column: 23, length: 0, text: ', rate' },
		);
		assert.deepStrictEqual(narrowTo('a', 'a'), undefined);
	});
	test('a model trained for this is asked in its own format, recognised by name', () => {
		assert.deepStrictEqual(
			['hf.co/sweepai/sweep-next-edit-1.5B', 'hf.co/sweepai/sweep-next-edit-1.5B:Q8_0', 'qwen2.5-coder:7b', 'sweep:latest'].map(nextEditFormatOf),
			['sweep', 'sweep', 'fim', 'fim'],
		);
	});

	/**
	 * Character for character the layout of Sweep's own `run_model.py`: a `.diff` section, the window
	 * before and now, and an open `updated/` section with no newline after its header.
	 */
	test('Sweep is shown the change, the window before and now, and an open section to write', () => {
		assert.strictEqual(frameSweep(EVENT, SITE), [
			'<|file_sep|>src/tax.ts.diff',
			'original:',
			'\tconst total = sum(items);',
			'updated:',
			'\tconst total = sum(items, rate);',
			'<|file_sep|>original/src/report.ts',
			'export function report(order: Order) {\n\tconst lines = order.lines;\n\tconst owed = sum(lines);\n\treturn owed;\n}',
			'<|file_sep|>current/src/report.ts',
			'export function report(order: Order) {\n\tconst lines = order.lines;\n\tconst owed = sum(lines);\n\treturn owed;\n}',
			'<|file_sep|>updated/src/report.ts',
		].join('\n'));
	});

	test('where the window reaches the line just changed, its before-picture shows that line as it was', () => {
		const event = { path: 'src/report.ts', line: 1, was: '\tconst lines = order.items;', now: '\tconst lines = order.lines;' };
		const sections = (framed: string) => framed.split('<|file_sep|>').slice(2, 4).map(one => one.includes('order.items'));
		assert.deepStrictEqual([
			sections(frameSweep(event, { ...SITE, line: 2 })),
			// Another file, or no line known: nothing to put back.
			sections(frameSweep({ ...event, path: 'src/other.ts' }, { ...SITE, line: 2 })),
			sections(frameSweep(event, SITE)),
		], [[true, false], [false, false], [false, false]]);
	});

	test('Sweep\'s answer is the window again: unchanged is a refusal, the place changed is an edit, anything else is thrown away', () => {
		const window = (place: string, last = '}') => `\nexport function report(order: Order) {\n\tconst lines = order.lines;\n${place}\n\treturn owed;\n${last}\n`;
		assert.deepStrictEqual([
			parseSweep(window('\tconst owed = sum(lines);'), SITE),
			parseSweep(window('\tconst owed = sum(lines, rate);'), SITE),
			parseSweep(window('\tconst owed = sum(lines);', '} // done'), SITE).kind,
			parseSweep(window('\tconst owed = sum(lines, rate);\n\tlog(owed);'), SITE).kind,
			parseSweep(window('const owed = sum(lines, rate);'), SITE).kind,
			parseSweep(window('\t'), SITE).kind,
			parseSweep('\n<|file_sep|>x', SITE).kind,
			parseSweep(window('\tconst owed = sum(lines);  '), SITE),
		], [
			{ kind: 'no' },
			{ kind: 'edit', replacement: '\tconst owed = sum(lines, rate);' },
			'unusable',
			'unusable',
			'unusable',
			'unusable',
			'unusable',
			{ kind: 'no' },
		]);
	});

	// The window of a place near the end of a file ends in the empty line after its last newline, and
	// the model ends its section however it likes: neither is part of the answer.
	test('a window ending in blank lines lines up with an answer that ends however it ends', () => {
		const site = { ...SITE, after: ['\treturn owed;', '}', ''] };
		const reply = (place: string, ending: string) => `\nexport function report(order: Order) {\n\tconst lines = order.lines;\n${place}\n\treturn owed;\n}${ending}`;
		assert.deepStrictEqual([
			parseSweep(reply('\tconst owed = sum(lines, rate);', '\n'), site),
			parseSweep(reply('\tconst owed = sum(lines, rate);', ''), site),
			parseSweep(reply('\tconst owed = sum(lines, rate);', '\n\n\n'), site),
			parseSweep(reply('\tconst owed = sum(lines);', '\n'), site),
		], [
			{ kind: 'edit', replacement: '\tconst owed = sum(lines, rate);' },
			{ kind: 'edit', replacement: '\tconst owed = sum(lines, rate);' },
			{ kind: 'edit', replacement: '\tconst owed = sum(lines, rate);' },
			{ kind: 'no' },
		]);
	});

	// Off unless asked for: by the switch, or by naming a model trained for this. Borrowing the Tab
	// model is the case measured as an interruption and still waits for the switch.
	test('stage 2 asks a model where it is switched on or a model trained for it is named, and Sweep reads a smaller window', () => {
		assert.deepStrictEqual({
			nothing: asksAModel(false, ''),
			tabModelNamed: asksAModel(false, 'qwen2.5-coder:7b'),
			switch: asksAModel(true, ''),
			sweepNamed: asksAModel(false, ' hf.co/sweepai/sweep-next-edit-1.5B '),
			windows: [contextLinesFor(undefined, ''), contextLinesFor(undefined, 'hf.co/sweepai/sweep-next-edit-1.5B'), contextLinesFor(6, 'hf.co/sweepai/sweep-next-edit-1.5B'), contextLinesFor(-1, '')],
		}, { nothing: false, tabModelNamed: false, switch: true, sweepNamed: true, windows: [8, 4, 6, 0] });
	});

	// Installed is enough: pressing Install on a model whose whole job is this is the yes. Named
	// beats installed, and the switch turns the installed one off without uninstalling it.
	test('the model answering is the one named, else the next-edit model installed unless turned off', () => {
		const installed = installedNextEditModel(['qwen2.5-coder:7b', 'hf.co/sweepai/sweep-next-edit-1.5B:latest', 'llama3.2:1b']);
		assert.deepStrictEqual({
			installed,
			none: installedNextEditModel(['qwen2.5-coder:7b']),
			recognised: [NEXT_EDIT_MODEL, 'qwen2.5-coder:7b'].map(isNextEditModel),
			chosen: [
				nextEditModelFor('', installed, true),
				nextEditModelFor('', installed, false),
				nextEditModelFor(' qwen2.5-coder:7b ', installed, true),
				nextEditModelFor(' qwen2.5-coder:7b ', installed, false),
				nextEditModelFor('', undefined, true),
				// Turn Off on the card turns off the trained model however it was chosen.
				nextEditModelFor(NEXT_EDIT_MODEL, undefined, true),
				nextEditModelFor(NEXT_EDIT_MODEL, undefined, false),
			],
			asks: [asksAModel(false, nextEditModelFor('', installed, true)), asksAModel(false, nextEditModelFor('', installed, false))],
		}, {
			installed: 'hf.co/sweepai/sweep-next-edit-1.5B:latest',
			none: undefined,
			recognised: [true, false],
			chosen: ['hf.co/sweepai/sweep-next-edit-1.5B:latest', '', 'qwen2.5-coder:7b', 'qwen2.5-coder:7b', '', NEXT_EDIT_MODEL, ''],
			asks: [true, false],
		});
	});

	test('Sweep\'s budget is the window it writes back, with a ceiling', () => {
		assert.deepStrictEqual([sweepMaxTokens(SITE), sweepMaxTokens({ ...SITE, after: [...SITE.after, 'x'.repeat(10_000)] })], [100, 1024]);
	});
});
