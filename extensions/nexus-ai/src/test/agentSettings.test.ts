/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { DEFAULT_ALLOWED, judgeCommand } from '../pure/commandSafety';

/**
 * The allow list exists twice - in `commandSafety.ts`, where the code reads it, and in
 * `package.json`, where the settings editor shows it and where the reader's own list starts from.
 * There is no way to have one: a setting's default has to be JSON, and the code cannot read the
 * manifest at run time in every build layout. So the two are held against each other here.
 *
 * A drift is not cosmetic. Whichever copy is stale, the outcome is a reader looking at a list in
 * Settings that is not the list the agent is actually using.
 */
function manifest(): { contributes: { configuration: { properties: Record<string, { default?: unknown }> } } } {
	return JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
}

suite('Nexus AI - the agent settings say what the code does', () => {

	test('the allow list in package.json is the allow list in the code', () => {
		const declared = manifest().contributes.configuration.properties['nexusAi.agent.allowedCommands'].default;
		assert.deepStrictEqual(declared, [...DEFAULT_ALLOWED]);
	});

	test('nothing on the shipped list is something the agent would then refuse to run', () => {
		// A default that is refused whatever the list says would be a promise the product breaks
		// the first time a model takes it up.
		const contradictory = DEFAULT_ALLOWED.filter(one => judgeCommand(one).verdict !== 'run');
		assert.deepStrictEqual(contradictory, []);
	});

	test('every agent setting the code reads is one a reader can find in Settings', () => {
		const declared = Object.keys(manifest().contributes.configuration.properties);
		const read = ['nexusAi.agent.maxSteps', 'nexusAi.agent.allowedCommands', 'nexusAi.agent.commandTimeoutMs', 'nexusAi.agent.searchLimit'];
		assert.deepStrictEqual(read.filter(one => !declared.includes(one)), []);
	});
});
