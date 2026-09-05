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
function manifest(): { contributes: { configuration: { properties: Record<string, { default?: unknown; type?: string }> } } } {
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

	/**
	 * Read out of the source rather than listed here, because a list written by hand is one that
	 * is right on the day it is written. A setting the code reads and the manifest does not declare
	 * is invisible: it has no default the settings editor knows about and no way for anybody to
	 * find it, so the feature behind it is off and nothing says why.
	 */
	function settingsRead(): string[] {
		const source = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'chatViewProvider.ts'), 'utf8');
		return [...new Set([...source.matchAll(/\bget<[^>]*>\('(agent\.[A-Za-z.]+)'/g)].map(one => `nexusAi.${one[1]}`))].sort();
	}

	test('every agent setting the code reads is one a reader can find in Settings', () => {
		const declared = Object.keys(manifest().contributes.configuration.properties);
		const read = settingsRead();
		assert.ok(read.length >= 6, `expected to find the agent settings in the source, found ${read.join(', ')}`);
		assert.deepStrictEqual(read.filter(one => !declared.includes(one)), []);
	});

	/**
	 * A setting read as one kind and declared as another is a setting whose default the reader can
	 * see and cannot get: the settings editor offers the declared kind, and the code that reads it
	 * has been told to expect something else. Nothing in the type checker crosses that gap - one
	 * side is TypeScript and the other is JSON.
	 */
	test('the kind the code reads a setting as is the kind the manifest declares', () => {
		const kinds: Record<string, string> = { boolean: 'boolean', number: 'number', string: 'string', 'string[]': 'array' };
		const properties = manifest().contributes.configuration.properties;
		const source = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'chatViewProvider.ts'), 'utf8');
		const disagreeing = [...source.matchAll(/\bget<([^>]*)>\('(agent\.[A-Za-z.]+)'/g)]
			.map(one => ({ setting: `nexusAi.${one[2]}`, reads: kinds[one[1]] ?? one[1] }))
			.filter(one => properties[one.setting]?.type !== one.reads);
		assert.deepStrictEqual(disagreeing, []);
	});
});
