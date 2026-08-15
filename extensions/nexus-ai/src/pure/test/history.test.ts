/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { forget, remember, Remembered, titleOf } from '../history';

function entry(id: string, at: number): Remembered<string> {
	return { id, title: id, updatedAt: at, turns: [] };
}

suite('Nexus AI - keeping what was said before', () => {

	test('a conversation is called by its first question', () => {
		assert.deepStrictEqual([
			titleOf('Why does checkout return null?'),
			titleOf('  Why does\n  checkout   return null?  '),
			titleOf(''),
			titleOf('   '),
		], [
			'Why does checkout return null?',
			'Why does checkout return null?',
			'Untitled',
			'Untitled',
		]);
	});

	test('a long question is cut at a word, and a long word is cut anyway', () => {
		const long = 'Why does the checkout function return null when the payment gateway declines the card?';
		const unbroken = `x${'y'.repeat(90)}`;

		assert.deepStrictEqual({
			atAWord: titleOf(long),
			within: titleOf(long).length <= 64,
			unbroken: titleOf(unbroken).length,
		}, {
			atAWord: 'Why does the checkout function return null when the payment…',
			within: true,
			unbroken: 64,
		});
	});

	// The panel saves after every answer, so without this a long conversation fills the whole list
	// with copies of itself and pushes every other one out.
	test('writing the same conversation again moves it rather than duplicating it', () => {
		const kept = remember([entry('a', 1), entry('b', 2)], entry('b', 3), 30);

		assert.deepStrictEqual(kept.map(one => one.id), ['b', 'a']);
	});

	test('the oldest goes when the list is full, and the newest never does', () => {
		let kept: Remembered<string>[] = [];
		for (const id of ['a', 'b', 'c', 'd']) {
			kept = remember(kept, entry(id, 1), 3);
		}

		assert.deepStrictEqual(kept.map(one => one.id), ['d', 'c', 'b']);
	});

	test('forgetting one leaves the rest, and forgetting nothing leaves everything', () => {
		const kept = [entry('a', 1), entry('b', 2)];

		assert.deepStrictEqual(
			[forget(kept, 'a').map(one => one.id), forget(kept, 'zzz').map(one => one.id)],
			[['b'], ['a', 'b']]);
	});
});
