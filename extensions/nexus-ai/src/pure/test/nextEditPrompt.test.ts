/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { CURRENT, SEPARATOR, UPDATED, frameNextEdit, historyDiff, narrowTo, parseNextEdit } from '../nextEditPrompt';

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
});
