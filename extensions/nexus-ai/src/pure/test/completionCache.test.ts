/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { CompletionCache } from '../completionCache';

const AHEAD = '\n}\n\nexport function next(): void { }\n'.padEnd(80, ' ');

suite('Nexus AI - not asking twice for the same completion', () => {

	/**
	 * The case the cache exists for. A completion is suggested, the reader types the beginning of
	 * it, and what is left is still the right suggestion - handed back with nothing asked of the
	 * model. Looking up only the exact cursor position would miss this every time, which is most of
	 * the time, because the cursor has moved by the time a local model has answered.
	 */
	test('typing what was suggested is answered from what was already known', () => {
		const cache = new CompletionCache();
		cache.set('const total = ', AHEAD, 'sum(items);');
		assert.deepStrictEqual([
			cache.get('const total = ', AHEAD),
			cache.get('const total = sum(', AHEAD),
			cache.get('const total = sum(items', AHEAD),
		], ['sum(items);', 'items);', ');']);
	});

	test('typing something else is not answered at all', () => {
		const cache = new CompletionCache();
		cache.set('const total = ', AHEAD, 'sum(items);');
		assert.strictEqual(cache.get('const total = count(', AHEAD), undefined);
	});

	test('typing the whole suggestion leaves nothing to suggest', () => {
		const cache = new CompletionCache();
		cache.set('const total = ', AHEAD, 'sum(items);');
		assert.strictEqual(cache.get('const total = sum(items);', AHEAD), undefined);
	});

	/**
	 * An answer worked out for one continuation of the file is not an answer for a different one.
	 * Without this the cache would happily reuse a completion across an edit that changed what comes
	 * after the cursor, which is the change most likely to have made it wrong.
	 */
	test('a different continuation of the file is a different question', () => {
		const cache = new CompletionCache();
		cache.set('const total = ', AHEAD, 'sum(items);');
		assert.strictEqual(cache.get('const total = sum(', '\n}\n\nexport function other(): void { }\n'.padEnd(80, ' ')), undefined);
	});

	test('the longest remembered prefix is the one that answers', () => {
		const cache = new CompletionCache();
		cache.set('const ', AHEAD, 'total = sum(items);');
		cache.set('const total = ', AHEAD, 'sum(everything);');
		assert.strictEqual(cache.get('const total = ', AHEAD), 'sum(everything);');
	});

	test('it forgets the oldest rather than growing without limit', () => {
		const cache = new CompletionCache(2);
		cache.set('a', AHEAD, 'one');
		cache.set('b', AHEAD, 'two');
		cache.set('c', AHEAD, 'three');
		assert.deepStrictEqual([cache.size, cache.get('a', AHEAD), cache.get('c', AHEAD)], [2, undefined, 'three']);
	});

	test('clearing it leaves nothing behind', () => {
		const cache = new CompletionCache();
		cache.set('a', AHEAD, 'one');
		cache.clear();
		assert.deepStrictEqual([cache.size, cache.get('a', AHEAD)], [0, undefined]);
	});

	test('an empty completion is not worth remembering', () => {
		const cache = new CompletionCache();
		cache.set('a', AHEAD, '');
		assert.strictEqual(cache.size, 0);
	});
});
