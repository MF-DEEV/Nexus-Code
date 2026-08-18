/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { mentionsIn, namesToRead } from '../mentions';

suite('Nexus AI - the files a question names', () => {

	test('a path, a bare name, and one written the other way round', () => {
		assert.deepStrictEqual(mentionsIn('In src/checkout.ts and totals.ts and src\\api\\pay.ts, fix the guard.'), [
			'src/checkout.ts',
			'totals.ts',
			'src/api/pay.ts',
		]);
	});

	test('what a sentence puts around a path is not part of it', () => {
		assert.deepStrictEqual(mentionsIn('Look at `src/a.ts`, then "b.ts" and (c.ts). Also src/d.ts:42.'), [
			'src/a.ts',
			'b.ts',
			'c.ts',
			'src/d.ts',
		]);
	});

	// The one that would make this useless: every sentence ends in a word and a full stop, and a
	// bare name is only a file where the extension is one somebody edits.
	test('ordinary prose names no files', () => {
		assert.deepStrictEqual(mentionsIn('Fix the loop. Then check the total. It returns null.'), []);
	});

	test('a version or a size is not a file', () => {
		assert.deepStrictEqual(mentionsIn('Use qwen2.5-coder:1.5b, about 0.98 GB, in v2.1 of the app.'), []);
	});

	test('the same file twice is one file, and a list of them stops at four', () => {
		assert.deepStrictEqual({
			twice: mentionsIn('a.ts and a.ts again'),
			many: mentionsIn('a.ts b.ts c.ts d.ts e.ts f.ts'),
		}, {
			twice: ['a.ts'],
			many: ['a.ts', 'b.ts', 'c.ts', 'd.ts'],
		});
	});

	test('a path counts whatever its extension, where a bare name would not', () => {
		assert.deepStrictEqual({
			nested: mentionsIn('check build/out/thing.weird'),
			bare: mentionsIn('check thing.weird'),
		}, {
			nested: ['build/out/thing.weird'],
			bare: [],
		});
	});

	test('a file chosen from the list is read, and its path never has to be typed', () => {
		assert.deepStrictEqual(namesToRead('what does this do?', ['src/vs/base/node/bootstrap-cli.ts']), [
			'src/vs/base/node/bootstrap-cli.ts',
		]);
	});

	test('chosen files come first, then the ones the sentence names', () => {
		assert.deepStrictEqual(namesToRead('compare it with helper.ts', ['src/a.ts']), ['src/a.ts', 'helper.ts']);
	});

	test('a chosen file named again in the sentence is still one file', () => {
		assert.deepStrictEqual({
			byName: namesToRead('what about bootstrap-cli.ts?', ['src/base/bootstrap-cli.ts']),
			byPath: namesToRead('what about src/base/bootstrap-cli.ts?', ['src/base/bootstrap-cli.ts']),
			windows: namesToRead('', ['src\\base\\bootstrap-cli.ts']),
		}, {
			byName: ['src/base/bootstrap-cli.ts'],
			byPath: ['src/base/bootstrap-cli.ts'],
			windows: ['src/base/bootstrap-cli.ts'],
		});
	});

	test('choosing nothing leaves the sentence to say what it names', () => {
		assert.deepStrictEqual(namesToRead('look at a.ts', []), ['a.ts']);
	});

	test('nothing at all names nothing', () => {
		assert.deepStrictEqual(mentionsIn(''), []);
	});
});
