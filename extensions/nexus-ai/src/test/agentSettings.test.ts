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

/**
 * Where the agent's settings are read. Two files, not one: the reads themselves live in
 * `agentSettings.ts`, which is shared by the panel and by a task running in the background, and
 * the panel still reads a couple of them in place. A scan of either alone would miss the other.
 */
const READERS = ['agentSettings.ts', 'chatViewProvider.ts'];

function source(file: string): string {
	return fs.readFileSync(path.join(__dirname, '..', '..', 'src', file), 'utf8');
}

/** Everything a fallback written beside a read could be, as the manifest would spell it. */
function valueOf(literal: string): unknown {
	const trimmed = literal.trim();
	if (trimmed === 'true' || trimmed === 'false') {
		return trimmed === 'true';
	}
	if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
		return Number(trimmed);
	}
	if (/^'[^']*'$/.test(trimmed)) {
		return trimmed.slice(1, -1);
	}
	return undefined;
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
		const found = READERS.flatMap(file => [...source(file).matchAll(/\bget<[^>]*>\('(agent\.[A-Za-z.]+)'/g)].map(one => `nexusAi.${one[1]}`));
		return [...new Set(found)].sort();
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
		const disagreeing = READERS.flatMap(file => [...source(file).matchAll(/\bget<([^>]*)>\('(agent\.[A-Za-z.]+)'/g)]
			.map(one => ({ file, setting: `nexusAi.${one[2]}`, reads: kinds[one[1]] ?? one[1] }))
			.filter(one => properties[one.setting]?.type !== one.reads));
		assert.deepStrictEqual(disagreeing, []);
	});

	/**
	 * The shared reader is the one place the fallbacks are written in the closure form
	 * (`settings.get(…)`), which `settings.test.ts` does not scan - its regex reads the direct
	 * `getConfiguration('nexusAi').get(…)` chain. So the same check is made here, for every key the
	 * reader spends and not only the `agent.*` ones: a fallback that disagrees with the manifest
	 * is dead code that lies to the next person who reads it.
	 */
	test('every fallback the shared reader writes is the default the manifest declares', () => {
		const properties = manifest().contributes.configuration.properties;
		const reads = [...source('agentSettings.ts').matchAll(/\bget<[^>]*>\('([\w.]+)',\s*([^)]+?)\)/g)]
			.map(one => ({ key: `nexusAi.${one[1]}`, written: valueOf(one[2]) }));
		assert.deepStrictEqual({
			atLeastTheEight: reads.length >= 8,
			undeclared: reads.filter(one => !properties[one.key]).map(one => one.key),
			disagreeing: reads
				.filter(one => one.written !== undefined && one.written !== properties[one.key]?.default)
				.map(one => ({ key: one.key, written: one.written, declared: properties[one.key]?.default })),
		}, { atLeastTheEight: true, undeclared: [], disagreeing: [] });
	});

	/**
	 * The panel spends the shared reader rather than a copy of it. A second closure in the panel
	 * would pass every test above on its own and still be the drift they exist to catch, because
	 * the two would be compared to the manifest and never to each other.
	 */
	test('the panel reads the agent settings through the shared reader and writes prefixes through it', () => {
		const panel = source('chatViewProvider.ts');
		assert.deepStrictEqual({
			readsThroughIt: /\breadAgentSettings\b/.test(panel),
			allowsThroughIt: /\ballowCommandPrefix\b/.test(panel),
			noSecondClosure: !/commandTimeoutMs:\s*settings\.get</.test(panel),
			noSecondWriter: !panel.includes(`update('agent.allowedCommands'`),
		}, { readsThroughIt: true, allowsThroughIt: true, noSecondClosure: true, noSecondWriter: true });
	});
});
