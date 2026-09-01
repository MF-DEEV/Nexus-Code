/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import {
	cutAtDedent, cutAtRepeatingLines, cutAtSimilarLine, cutAtStopToken, cutWhereSuffixRepeats,
	isExtremeRepetition, isWorthShowing, limitToLines, pendingStopLength, rewritesLineAbove,
	shouldBeSingleLine, trimOverlapWithSuffix, withEol, withoutRepeatedIndent,
} from '../completionShape';

suite('Nexus AI - what of a completion is worth showing', () => {

	/**
	 * The real one, taken from a measured run: asked to fill the body of `unbracketed` in this
	 * repository, the model wrote the body, closed the brace, and carried on inventing a doc comment
	 * for a function that already exists further up the file. 510 characters of which 39 were wanted.
	 */
	test('a completion that leaves the block it was filling is cut where it leaves', () => {
		const written = 'return text.replace(/\\[[^\\]]*\\]/g, \'\');\n}\n\n/**\n * A name with anything in parentheses taken out.';
		const at = cutAtDedent(written, '\t');
		assert.strictEqual(written.slice(0, at), 'return text.replace(/\\[[^\\]]*\\]/g, \'\');');
	});

	test('a completion written at the top level is left alone, having nothing to dedent from', () => {
		assert.strictEqual(cutAtDedent('function a() {\n\treturn 1;\n}\n\nfunction b() {}', ''), -1);
	});

	test('a completion that stays inside its block is left alone', () => {
		assert.strictEqual(cutAtDedent('if (x) {\n\t\treturn 1;\n\t}\n\treturn 2;', '\t'), -1);
	});

	/**
	 * The other half of the same failure: instead of inventing, the model copies what is already
	 * after the cursor. Caught on a rolling window because it has to fire while the answer is still
	 * arriving, not after the reader has watched twenty lines of their own file appear in grey.
	 */
	test('a completion that starts restating the text after the cursor is cut where it starts', () => {
		const suffix = '\n}\n\nexport function next(): void {\n\tconsole.log(1);\n}';
		const written = 'return 1;\n}\n\nexport function next(): void {';
		const at = cutWhereSuffixRepeats(written, suffix);
		assert.strictEqual(written.slice(0, at), 'return 1;\n');
	});

	test('nothing is cut where the text after the cursor is too short to recognise', () => {
		assert.strictEqual(cutWhereSuffixRepeats('return 1;\n}', '\n}'), -1);
	});

	test('a marker the model wrote ends the completion there', () => {
		assert.strictEqual(cutAtStopToken('return 1;<|fim_pad|>rubbish', ['<|fim_pad|>', '<|endoftext|>']), 9);
		assert.strictEqual(cutAtStopToken('return 1;', ['<|fim_pad|>']), -1);
	});

	/**
	 * A marker arrives a token at a time, so a trailing fragment of one is held back rather than
	 * drawn and taken away again a moment later.
	 */
	test('a marker still arriving is held back rather than shown', () => {
		assert.deepStrictEqual([
			pendingStopLength('return 1;<|fim', ['<|fim_pad|>']),
			pendingStopLength('return 1;', ['<|fim_pad|>']),
			pendingStopLength('return 1;<', ['<|fim_pad|>']),
		], [5, 0, 1]);
	});

	test('a model stuck on one line is cut at the third time it writes it', () => {
		const written = 'a();\nb();\nb();\nb();\nc();';
		assert.strictEqual(written.slice(0, cutAtRepeatingLines(written)), 'a();\nb();\nb();\n');
	});

	test('a model cycling through several lines is thrown away whole', () => {
		const loop = Array.from({ length: 5 }, () => 'push(a);\npush(b);').join('\n');
		assert.strictEqual(isExtremeRepetition(loop), true);
		assert.strictEqual(isExtremeRepetition('one();\ntwo();\nthree();'), false);
	});

	/**
	 * Near enough rather than equal: a model rewrites while it copies. Lines of closing punctuation
	 * are exempt or every completion ending in a brace would match the brace below it.
	 */
	test('a completion that reaches the line already below the cursor stops there', () => {
		const written = 'const a = 1;\nreturn compute(a, b);';
		assert.strictEqual(written.slice(0, cutAtSimilarLine(written, 'return compute(a, b)')), 'const a = 1;\n');
		assert.strictEqual(cutAtSimilarLine('const a = 1;\n}', '}'), -1);
	});

	test('a completion that rewrites the line it sits on is refused', () => {
		assert.strictEqual(rewritesLineAbove('const total = sum(items);', 'const total = sum(item);'), true);
		assert.strictEqual(rewritesLineAbove('sum(items);', 'const total = '), false);
	});

	test('the tail is trimmed where it has started rewriting what comes next', () => {
		assert.strictEqual(trimOverlapWithSuffix('return 1;\n}\n', '\n}\n\nnext();'), 'return 1;');
		assert.strictEqual(trimOverlapWithSuffix('return 1;', '\n}\n'), 'return 1;');
	});

	/**
	 * Seen in a real window: the cursor one tab in, the model answering with a tab of its own. Left
	 * alone that is a doubly-indented line, and the editor will not take it on Tab at all - it
	 * refuses a suggestion beginning with a full indent and indents the line instead.
	 */
	test('indentation the file already has is not written twice', () => {
		assert.strictEqual(withoutRepeatedIndent('\tlet max = items[0];', '\t'), 'let max = items[0];');
		assert.strictEqual(withoutRepeatedIndent('    let max = 1;', '  '), 'let max = 1;');
		// Nothing before the cursor: the model's indentation is the only indentation there is.
		assert.strictEqual(withoutRepeatedIndent('\tlet max = 1;', ''), '\tlet max = 1;');
		// Real code before the cursor: the space is part of the line, not indentation.
		assert.strictEqual(withoutRepeatedIndent(' + rest()', '\tconst a = b'), ' + rest()');
	});

	test('a completion is kept to the lines it is allowed', () => {
		assert.strictEqual(limitToLines('a\nb\nc\nd', 2), 'a\nb');
		assert.strictEqual(limitToLines('a\nb', 8), 'a\nb');
	});

	/**
	 * Multi-line is the case that makes the feature worth having, so the single-line rule has to be
	 * narrow: the reader is mid-line, mid-comment, or choosing from the suggest widget.
	 */
	test('when a suggestion is kept to one line', () => {
		const read = (label: string, on: boolean) => `${label}: ${on}`;
		assert.deepStrictEqual([
			read('end of line, nothing after', shouldBeSingleLine('\tconst a = ', '', false)),
			read('only a brace after', shouldBeSingleLine('\tconst a = ', ');', false)),
			read('real code after', shouldBeSingleLine('\tconst a = ', ' + rest();', false)),
			read('inside a line comment', shouldBeSingleLine('\t// the ', '', false)),
			read('suggest widget open', shouldBeSingleLine('\tconst a = ', '', true)),
		], [
			'end of line, nothing after: false',
			'only a brace after: false',
			'real code after: true',
			'inside a line comment: true',
			'suggest widget open: true',
		]);
	});

	test('nothing worth drawing is not drawn', () => {
		assert.deepStrictEqual([isWorthShowing(''), isWorthShowing('   \n\t'), isWorthShowing(')')], [false, false, true]);
	});

	/**
	 * Most files in this repository are CRLF. A completion written with bare newlines and inserted
	 * verbatim would leave lines with the wrong ending in the middle of a file that has one.
	 */
	test('a completion takes the line endings of the file it is going into', () => {
		assert.strictEqual(withEol('a\nb', '\r\n'), 'a\r\nb');
		assert.strictEqual(withEol('a\r\nb', '\n'), 'a\nb');
		assert.strictEqual(withEol('a\r\nb', '\r\n'), 'a\r\nb');
	});
});
