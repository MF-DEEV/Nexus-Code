/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { splitIdentifier, tokenizeCode, tokenizePath } from '../tokenize';

suite('index/tokenize', () => {

	test('an identifier comes apart the way it was put together', () => {
		const cases: Record<string, string[]> = {};
		for (const word of [
			'getBlueprintApi', 'HTTPServerError', 'snake_case', 'kebab-case', 'IPv6Addr',
			'parseHTML', 'qwen2', 'utf8Decoder', '__dirname', 'x', 'ALLCAPS', 'a1B2',
		]) {
			cases[word] = splitIdentifier(word);
		}

		assert.deepStrictEqual(cases, {
			getBlueprintApi: ['get', 'blueprint', 'api'],
			HTTPServerError: ['http', 'server', 'error'],
			snake_case: ['snake', 'case'],
			'kebab-case': ['kebab', 'case'],
			// A splitter, not a dictionary: nothing in the shape of the word says `v6` goes with `IP`.
			IPv6Addr: ['i', 'pv6', 'addr'],
			parseHTML: ['parse', 'html'],
			qwen2: [],
			utf8Decoder: ['utf8', 'decoder'],
			__dirname: [],
			x: [],
			ALLCAPS: [],
			a1B2: ['a1', 'b2'],
		});
	});

	test('every identifier contributes itself and its parts, and nothing one letter long', () => {
		assert.deepStrictEqual(tokenizeCode('const getUserById = (id) => db.x;'), [
			'const', 'getuserbyid', 'get', 'user', 'by', 'id', 'id', 'db',
		]);
	});

	test('a path is the words somebody would ask for it by', () => {
		assert.deepStrictEqual(tokenizePath('src/pure/fimFamilies.ts'), [
			'src', 'pure', 'fimfamilies', 'fim', 'families', 'ts',
		]);
	});

	test('a backslash separates a path as surely as a slash does', () => {
		assert.deepStrictEqual(tokenizePath('src\\pure\\fim.ts'), tokenizePath('src/pure/fim.ts'));
	});

	test('nothing at all is not an error', () => {
		assert.deepStrictEqual({ code: tokenizeCode(''), path: tokenizePath(''), punctuation: tokenizeCode('!!! ??? ...') }, {
			code: [], path: [], punctuation: [],
		});
	});
});
