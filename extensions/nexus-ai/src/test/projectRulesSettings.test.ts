/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { DEFAULT_RULE_CHARS, LEAST_USEFUL, RULE_FILES, ROOT_RULE_FILES } from '../pure/projectRules';

const ROOT = join(__dirname, '../../../..');

function read(...parts: string[]): string {
	return readFileSync(join(ROOT, ...parts), 'utf8');
}

const PROVIDER = 'extensions/nexus-ai/src/chatViewProvider.ts';

interface Property {
	readonly type?: string;
	readonly default?: unknown;
	readonly minimum?: number;
	readonly description?: string;
}

function properties(): Record<string, Property> {
	const manifest = JSON.parse(read('extensions/nexus-ai/package.json')) as {
		contributes: { configuration: { properties: Record<string, Property> } };
	};
	return manifest.contributes.configuration.properties;
}

/**
 * A setting exists twice - in the code that reads it and in the manifest that shows it - and there
 * is no way to have one, since a default has to be JSON and the code cannot read the manifest at
 * run time in every build layout. Whichever copy goes stale, the reader is looking at a number in
 * Settings that is not the number in use, which for this setting means a prompt they cannot account
 * for. So the two are held against each other here.
 */
suite('Nexus AI - the AGENTS.md settings say what the code does', () => {

	test('both settings are declared, explained, and defaulted to what the code defaults to', () => {
		const declared = properties();
		const of = (name: string) => {
			const one = declared[name] ?? {};
			return { type: one.type, default: one.default, explained: (one.description ?? '').length > 40 };
		};
		assert.deepStrictEqual({
			enabled: of('nexusAi.projectRules.enabled'),
			budget: of('nexusAi.projectRules.maxChars'),
			readByTheExtension: read(PROVIDER).includes(`get<boolean>('projectRules.enabled', true)`),
			budgetReadByTheExtension: read(PROVIDER).includes(`get<number>('projectRules.maxChars', DEFAULT_RULE_CHARS)`),
		}, {
			enabled: { type: 'boolean', default: true, explained: true },
			budget: { type: 'number', default: DEFAULT_RULE_CHARS, explained: true },
			readByTheExtension: true,
			budgetReadByTheExtension: true,
		});
	});

	// Every file name the code will look for is one the description names, or a reader finds a file
	// of theirs being read that nothing told them about.
	test('the description names every file the reader\'s project might be read from', () => {
		const said = properties()['nexusAi.projectRules.enabled'].description ?? '';
		assert.deepStrictEqual([...RULE_FILES, ...ROOT_RULE_FILES].filter(one => !said.includes(one)), []);
	});

	// A file from a workspace nobody has trusted must not reach the system prompt: opening a
	// repository to look at it is not agreeing to what is written in it.
	test('nothing is read in a workspace the reader has not trusted', () => {
		assert.deepStrictEqual({
			askedAtTheReader: read(PROVIDER).includes('vscode.workspace.isTrusted)'),
			honouredByTheReader: read('extensions/nexus-ai/src/projectRules.ts').includes('if (!trusted) {'),
			saidOnTheTrail: read('extensions/nexus-ai/src/pure/reasoning.ts').includes('this workspace is not trusted'),
		}, { askedAtTheReader: true, honouredByTheReader: true, saidOnTheTrail: true });
	});

	// Below the useful floor nothing is sent, so a budget the schema allows but the code refuses
	// to spend has to be a budget the reader is told about rather than one that quietly does nothing.
	test('a budget the schema allows is either spent or reported, never silently dropped', () => {
		const budget = properties()['nexusAi.projectRules.maxChars'];
		const reported = read('extensions/nexus-ai/src/pure/reasoning.ts').includes('No room for');
		assert.deepStrictEqual({
			floor: budget.minimum,
			offIsAllowed: (budget.minimum ?? 1) === 0,
			belowTheFloorIsReported: reported && LEAST_USEFUL > 0,
		}, { floor: 0, offIsAllowed: true, belowTheFloorIsReported: true });
	});
});
