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

	// A task running in the background keeps its transcript in this list, and a cap that could
	// drop it would leave the task with nothing to continue from. So a pinned one is never the one
	// that goes: the cap falls on the oldest of the rest, and where everything past the cap is
	// pinned the list runs longer than the cap rather than losing one.
	test('a pinned conversation survives the cap, and the oldest unpinned one goes in its place', () => {
		const write = (ids: readonly string[], limit: number, pinned: ReadonlySet<string>) => {
			let kept: Remembered<string>[] = [];
			for (const id of ids) {
				kept = remember(kept, entry(id, 1), limit, pinned);
			}
			return kept.map(one => one.id);
		};

		assert.deepStrictEqual({
			pinnedStays: write(['pinned', 'b', 'c', 'd'], 3, new Set(['pinned'])),
			unpinnedGoes: write(['pinned', 'b', 'c', 'd'], 3, new Set()),
			pinnedInTheMiddle: write(['a', 'b', 'pinned', 'c', 'd'], 3, new Set(['pinned'])),
			allPastTheCapPinned: write(['p1', 'p2', 'p3', 'new'], 2, new Set(['p1', 'p2', 'p3'])),
			// The one being written is never dropped, even where every other entry is pinned and
			// the cap is one - the newest is what the reader is looking at.
			newestNeverGoes: write(['p1', 'p2', 'new'], 1, new Set(['p1', 'p2'])),
			nothingPinnedIsAsBefore: write(['a', 'b', 'c', 'd'], 3, new Set()),
		}, {
			pinnedStays: ['d', 'c', 'pinned'],
			unpinnedGoes: ['d', 'c', 'b'],
			pinnedInTheMiddle: ['d', 'c', 'pinned'],
			allPastTheCapPinned: ['new', 'p3', 'p2', 'p1'],
			newestNeverGoes: ['new', 'p2', 'p1'],
			nothingPinnedIsAsBefore: ['d', 'c', 'b'],
		});
	});

	test('forgetting one leaves the rest, and forgetting nothing leaves everything', () => {
		const kept = [entry('a', 1), entry('b', 2)];

		assert.deepStrictEqual(
			[forget(kept, 'a').map(one => one.id), forget(kept, 'zzz').map(one => one.id)],
			[['b'], ['a', 'b']]);
	});
});
