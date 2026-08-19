/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { GROUPS_VERSION, groupsFrom, prune } from '../groups';

suite('Nexus Blueprint - a ring drawn round a few nodes', () => {

	test('what was written in this shape is read back, and anything else is not', () => {
		const groups = [{ title: 'reading', members: ['call:sum:0', 'set:total:0'] }];

		assert.deepStrictEqual({
			ours: groupsFrom({ version: GROUPS_VERSION, groups }),
			older: groupsFrom({ version: GROUPS_VERSION - 1, groups }),
			nonsense: [groupsFrom(undefined), groupsFrom(null), groupsFrom(7), groupsFrom({ version: GROUPS_VERSION })],
			halfWritten: groupsFrom({ version: GROUPS_VERSION, groups: [{ members: ['a', 'b'] }, { title: 'x' }, { title: 'y', members: ['a', 2] }] }),
		}, {
			ours: groups,
			older: [],
			nonsense: [[], [], [], []],
			halfWritten: [{ title: '', members: ['a', 'b'] }, { title: 'y', members: ['a'] }],
		});
	});

	// A ring is its members. One left holding nothing is a ring round nothing, and one left holding
	// a single node is a ring round one thing - neither is what anybody drew, and both would sit
	// there until somebody cleared them by hand.
	test('a ring left holding fewer than two of its nodes is dropped', () => {
		const stored = [
			{ title: 'all here', members: ['a', 'b'] },
			{ title: 'one left', members: ['a', 'gone'] },
			{ title: 'none left', members: ['gone', 'also gone'] },
		];

		assert.deepStrictEqual(prune(stored, new Set(['a', 'b'])), [{ title: 'all here', members: ['a', 'b'] }]);
	});
});
