/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { DEFAULT_MODE, MODES, modeOf, nextMode, promptFor } from '../modes';

suite('Nexus AI - what the panel is allowed to do', () => {

	// The one that is not a preference: a panel that can write to the workspace the moment it is
	// opened has taken a decision nobody offered it.
	test('the panel starts unable to write, and anything unrecognised lands there too', () => {
		assert.deepStrictEqual({
			fallsBackTo: [modeOf(undefined).id, modeOf('').id, modeOf('nonsense').id, modeOf('__proto__').id],
			writes: modeOf(DEFAULT_MODE).edits || modeOf(DEFAULT_MODE).applies,
		}, {
			fallsBackTo: ['chat', 'chat', 'chat', 'chat'],
			writes: false,
		});
	});

	test('every mode says what it does, and only the ones that edit are told how', () => {
		assert.deepStrictEqual(MODES.map(mode => ({
			id: mode.id,
			edits: mode.edits,
			applies: mode.applies,
			told: promptFor(mode.id).includes('nexus-edit'),
		})), [
			{ id: 'chat', edits: false, applies: false, told: false },
			{ id: 'edit', edits: true, applies: false, told: true },
			{ id: 'auto', edits: true, applies: true, told: true },
			{ id: 'plan', edits: false, applies: false, told: false },
		]);
	});

	test('a mode that applies by itself says so, and one that does not says that instead', () => {
		assert.deepStrictEqual([
			promptFor('auto').includes('applied to the files as soon as you finish'),
			promptFor('edit').includes('Nothing reaches a file until they say so'),
		], [true, true]);
	});

	test('plan is told to write the plan and not the work', () => {
		assert.deepStrictEqual([
			promptFor('plan').includes('Do not write the edits'),
			promptFor('plan').includes('nexus-edit'),
		], [true, false]);
	});

	test('the ring comes back round to where it started', () => {
		const walked: string[] = [];
		let at: string = DEFAULT_MODE;
		for (let step = 0; step < MODES.length; step++) {
			at = nextMode(at);
			walked.push(at);
		}

		assert.deepStrictEqual(walked, ['edit', 'auto', 'plan', 'chat']);
	});
});
