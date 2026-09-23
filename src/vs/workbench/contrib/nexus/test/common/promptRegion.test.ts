/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { Range } from '../../../../../editor/common/core/range.js';
import { Selection } from '../../../../../editor/common/core/selection.js';
import { ITextModel } from '../../../../../editor/common/model.js';
import { createTextModel } from '../../../../../editor/test/common/testTextModel.js';
import { above, below, codeIn, CONTEXT_CHARS, indentAt, linesFor, MOST_CHARS, MOST_LINES, regionFor, tooMuch } from '../../common/promptRegion.js';

const SOURCE = [
	'export function checkout(items) {',
	'\tconst total = items.reduce(sum, 0);',
	'\treturn total;',
	'}',
	'',
	'\t',
].join('\n');

suite('Nexus - which lines the prompt bar is about', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function model(): ITextModel {
		return store.add(createTextModel(SOURCE));
	}

	test('a selection grows to whole lines, so what is replaced is code and not a fragment', () => {
		const text = model();
		const region = regionFor(text, new Selection(2, 8, 2, 13));
		assert.strictEqual(text.getValueInRange(region), '\tconst total = items.reduce(sum, 0);');
	});

	test('a selection over two lines takes both of them whole', () => {
		const text = model();
		const region = regionFor(text, new Selection(2, 4, 3, 4));
		assert.strictEqual(text.getValueInRange(region), '\tconst total = items.reduce(sum, 0);\n\treturn total;');
	});

	// Dragging down over two lines leaves the caret at the start of the third, and rewriting a line
	// nobody highlighted is the surprise that costs the whole gesture its credibility.
	test('a selection stopping at the start of a line does not drag that line in', () => {
		const text = model();
		const region = regionFor(text, new Selection(2, 1, 3, 1));
		assert.strictEqual(text.getValueInRange(region), '\tconst total = items.reduce(sum, 0);');
	});

	test('no selection is the line the caret is on', () => {
		const text = model();
		assert.strictEqual(text.getValueInRange(regionFor(text, new Selection(3, 5, 3, 5))), '\treturn total;');
	});

	test('no selection at all is the first line, rather than nothing at all', () => {
		assert.strictEqual(regionFor(model(), null).startLineNumber, 1);
	});

	test('an empty line is a region with nothing in it, which is what asks for new code', () => {
		const text = model();
		assert.strictEqual(text.getValueInRange(regionFor(text, new Selection(5, 1, 5, 1))), '');
	});
});

suite('Nexus - lines handed to the prompt bar by number', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function model(): ITextModel {
		return store.add(createTextModel(SOURCE));
	}

	// The numbers were worked out on the far side of a command, against a document that may have
	// changed since - so whatever arrives has to land on lines that exist rather than throw.
	test('lines named by number are taken whole, and kept inside the file whatever arrives', () => {
		const text = model();
		const region = (start: number, end: number) => linesFor(text, start, end);
		assert.deepStrictEqual({
			function: text.getValueInRange(region(1, 4)),
			one: text.getValueInRange(region(3, 3)),
			backwards: region(3, 2).toString(),
			pastTheEnd: region(5, 400).toString(),
			beforeTheStart: region(-3, 0).toString(),
			notNumbers: region(Number.NaN, 2.5).toString(),
		}, {
			function: SOURCE.split('\n').slice(0, 4).join('\n'),
			one: '\treturn total;',
			backwards: '[2,1 -> 3,15]',
			pastTheEnd: '[5,1 -> 6,2]',
			beforeTheStart: '[1,1 -> 1,34]',
			notNumbers: '[1,1 -> 1,34]',
		});
	});
});

suite('Nexus - where the prompt bar tells the model to land', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function model(): ITextModel {
		return store.add(createTextModel(SOURCE));
	}

	test('a line with code on it says its own indentation', () => {
		assert.strictEqual(indentAt(model(), 2), '\t');
		assert.strictEqual(indentAt(model(), 1), '');
	});

	test('a line of nothing but whitespace already says where the caret is', () => {
		assert.strictEqual(indentAt(model(), 6), '\t');
	});

	// An empty line carries no indentation of its own, and told there is none the model writes new
	// code at column one in the middle of a function body.
	test('an empty line takes the indentation of the nearest line above with something on it', () => {
		assert.strictEqual(indentAt(model(), 5), '');
		assert.strictEqual(indentAt(store.add(createTextModel('function f() {\n\tconst a = 1;\n\n')), 3), '\t');
	});

	test('an empty file asks for nothing', () => {
		assert.strictEqual(indentAt(store.add(createTextModel('')), 1), '');
	});
});

suite('Nexus - how much the prompt bar will take on', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function of(text: string): ITextModel {
		return store.add(createTextModel(text));
	}

	function whole(model: ITextModel): Range {
		return new Range(1, 1, model.getLineCount(), model.getLineMaxColumn(model.getLineCount()));
	}

	test('an ordinary selection is taken on', () => {
		const model = of('const a = 1;\nconst b = 2;\n');
		assert.strictEqual(tooMuch(model, whole(model)), false);
	});

	test('more lines than one gesture is for is refused', () => {
		const model = of('x\n'.repeat(MOST_LINES + 1));
		assert.strictEqual(tooMuch(model, whole(model)), true);
	});

	// The region's own text, not what `codeIn` makes of it: whitespace reads as an insertion and
	// comes back empty, so a selection of ten thousand blank lines walked straight through this and
	// was emptied anyway, along with a view zone one DOM node tall per blank line.
	test('a selection of nothing but blank lines is refused on its size, not excused by it', () => {
		const model = of('\n'.repeat(MOST_LINES + 10));
		assert.strictEqual(codeIn(model, whole(model)), '');
		assert.strictEqual(tooMuch(model, whole(model)), true);
	});

	test('one enormous line is refused on its characters', () => {
		const model = of('x'.repeat(MOST_CHARS + 1));
		assert.strictEqual(tooMuch(model, whole(model)), true);
	});
});

suite('Nexus - what the prompt bar shows the model of the file around it', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	const FILE = ['one', 'two', 'three', 'four', 'five'].join('\n');

	function model(): ITextModel {
		return store.add(createTextModel(FILE));
	}

	test('what is above the region stops at the line before it', () => {
		assert.strictEqual(above(model(), 3), 'one\ntwo');
	});

	test('what is below it starts at the line after it', () => {
		assert.strictEqual(below(model(), 3), 'four\nfive');
	});

	test('a region at either end of the file has nothing on that side', () => {
		assert.strictEqual(above(model(), 1), '');
		assert.strictEqual(below(model(), 5), '');
	});

	// The nearest code is the code that matters. Cut from the other end, what survives is a file
	// header and a licence comment.
	test('what is kept is the end of what is above and the start of what is below', () => {
		const long = store.add(createTextModel(`${'a'.repeat(CONTEXT_CHARS)}NEAR\nmiddle\nNEAR${'b'.repeat(CONTEXT_CHARS)}`));
		assert.ok(above(long, 2).endsWith('NEAR'));
		assert.ok(below(long, 2).startsWith('NEAR'));
	});
});
