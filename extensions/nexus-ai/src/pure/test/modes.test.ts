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
			// Agent writes to files and is deliberately never told the fence protocol: it changes
			// files through `edit_file`, and a model taught two ways to write an edit uses both.
			{ id: 'agent', edits: false, applies: true, told: false },
		]);
	});

	test('agent mode is told about its tools, and no other mode is', () => {
		const protocol = 'THE-TOOL-PROTOCOL';
		assert.deepStrictEqual(MODES.map(mode => promptFor(mode.id, { shell: 'sh', root: 'proj' }, protocol).includes(protocol)), [
			false, false, false, false, true,
		]);
	});

	test('agent mode is told where it is standing, because it cannot see', () => {
		const said = promptFor('agent', { shell: 'cmd.exe on Windows', root: 'Nexus-Code' }, 'tools');
		assert.deepStrictEqual([said.includes('Nexus-Code'), said.includes('cmd.exe on Windows')], [true, true]);
		assert.ok(promptFor('agent', undefined, 'tools').includes('No folder is open'));
	});

	// Measured: shown no real path, qwen2.5-coder:1.5b searched for `createCheckout` and tried to
	// edit `src/checkout.ts` - both lifted out of the worked examples in the tool protocol.
	// The cheapest line in this whole prompt, and the only part of it that is in every mode: what
	// this project does differently, in the project's own words. Above the protocol, because the
	// shape of an edit block is what this extension's parser can read and no file in a workspace
	// gets to change that.
	test('the project\'s own instructions reach every mode, and sit above the protocol', () => {
		const where = { shell: 'sh', root: 'proj', rules: 'THE-PROJECT-RULES' };
		assert.deepStrictEqual(MODES.map(mode => promptFor(mode.id, where, 'THE-PROTOCOL').includes('THE-PROJECT-RULES')), [
			true, true, true, true, true,
		]);
		const edit = promptFor('edit', where);
		assert.ok(edit.indexOf('THE-PROJECT-RULES') < edit.indexOf('nexus-edit'), 'the edit protocol is the last thing said before the answer is asked for');
		const agent = promptFor('agent', { ...where, listing: 'src/cart.js' }, 'THE-PROTOCOL');
		assert.ok(agent.indexOf('src/cart.js') < agent.indexOf('THE-PROJECT-RULES'), 'the listing keeps the place it was measured in');
		assert.ok(agent.indexOf('THE-PROJECT-RULES') < agent.indexOf('THE-PROTOCOL'));
	});

	test('a project that has written nothing down adds nothing to the prompt', () => {
		const bare = promptFor('chat');
		assert.deepStrictEqual([
			promptFor('chat', { shell: 'sh', root: 'proj' }),
			promptFor('chat', { shell: 'sh', root: 'proj', rules: '' }),
		], [bare, bare]);
	});

	test('agent mode is shown what is really in the project', () => {
		const said = promptFor('agent', { shell: 'sh', root: 'cartlab', listing: 'src/\nsrc/cart.js\ntest.js' }, 'THE-TOOLS');
		assert.deepStrictEqual([said.includes('src/cart.js'), said.includes('really in this project')], [true, true]);
		assert.ok(said.indexOf('src/cart.js') < said.indexOf('THE-TOOLS'), 'the listing is measured to work better above the examples, not below them');
		assert.ok(!promptFor('agent', { shell: 'sh', root: 'cartlab' }, 'tools').includes('really in this project'));
	});

	// A task in a worktree is told so once, in the sentence after the one that names the folder,
	// and before the listing: what the folder is has to be read before what is in it, or the
	// model reads a fresh checkout's files as the reader's own. Nowhere else, because the other
	// modes have no folder to be standing in.
	test('a background task is told about its checkout after the place and before the listing, in agent mode alone', () => {
		const where = { shell: 'sh', root: 'nexus-fix-the-tests-a1b2c3', listing: 'src/cart.js', rules: 'THE-PROJECT-RULES', checkout: 'THE-CHECKOUT' };
		const agent = promptFor('agent', where, 'THE-PROTOCOL');
		const at = (text: string) => agent.indexOf(text);
		assert.deepStrictEqual({
			toldIn: MODES.map(mode => promptFor(mode.id, where, 'THE-PROTOCOL').includes('THE-CHECKOUT')),
			afterThePlace: at('You are working in nexus-fix-the-tests-a1b2c3') < at('THE-CHECKOUT'),
			beforeTheListing: at('THE-CHECKOUT') < at('src/cart.js'),
			onItsOwnLine: agent.includes('\n\nTHE-CHECKOUT\n\n'),
			absentWhenNotGiven: promptFor('agent', { shell: 'sh', root: 'proj', listing: 'src/cart.js' }, 'THE-PROTOCOL').includes('CHECKOUT'),
			emptyIsAbsent: promptFor('agent', { shell: 'sh', root: 'proj', checkout: '' }, 'x') === promptFor('agent', { shell: 'sh', root: 'proj' }, 'x'),
		}, {
			toldIn: [false, false, false, false, true],
			afterThePlace: true,
			beforeTheListing: true,
			onItsOwnLine: true,
			absentWhenNotGiven: false,
			emptyIsAbsent: true,
		});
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

		assert.deepStrictEqual(walked, ['edit', 'auto', 'plan', 'agent', 'chat']);
	});
});
