/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';

// The lightbulb on a problem, and the pieces of it no type checker joins up.
//
// The rows name commands by string, the manifest declares the switch that turns them off, and the
// explanation is asked of the panel in one mode whatever the panel is in. A row naming a command
// nobody registered is a row that does nothing; a switch read under another name is a switch that
// does nothing; and an explanation asked in whatever mode the panel is in is, in Agent mode, a
// question about a problem that the model answers by changing the file.

const ROOT = join(__dirname, '../../../..');
const ACTIONS = 'extensions/nexus-ai/src/problemActions.ts';
const ENTRY = 'extensions/nexus-ai/src/extension.ts';
const PROVIDER = 'extensions/nexus-ai/src/chatViewProvider.ts';

function read(...parts: string[]): string {
	return readFileSync(join(ROOT, ...parts), 'utf8');
}

function found(source: string, pattern: RegExp): string[] {
	return [...new Set([...source.matchAll(pattern)].map(one => one[1]))].sort();
}

suite('Nexus AI - the lightbulb on a problem is wired to something', () => {

	test('every command a row runs is one this extension registers, and the provider is registered at all', () => {
		const source = read(ACTIONS);
		const run = found(source, /'(nexusAi\.\w+Problem)'/g);
		const registered = found(source, /registerCommand\('(nexusAi\.[\w.]+)'/g);
		assert.deepStrictEqual({ run, missing: run.filter(one => !registered.includes(one)) }, {
			run: ['nexusAi.explainProblem', 'nexusAi.fixProblem'],
			missing: [],
		});
		assert.ok(read(ENTRY).includes('...registerProblemActions(inlinePrompt, chatView)'), 'nothing registers the rows');
	});

	// Declared as quick fixes, so the lightbulb and the Problems panel ask this provider for them -
	// and never preferred, because Auto Fix and fix-on-save take a preferred fix without asking.
	test('the rows are quick fixes that nothing applies on its own', () => {
		const source = read(ACTIONS);
		assert.ok(source.includes('providedCodeActionKinds: [vscode.CodeActionKind.QuickFix]'));
		assert.ok(source.includes('one.isPreferred = false;'));
	});

	// The extension offers a fix only for a region the bar will take on, and the bar's own ceiling is
	// in the other compilation. Let the two drift and a row is offered that the bar then refuses.
	test('the most a fix is handed is the most the bar takes on', () => {
		const core = read('src/vs/workbench/contrib/nexus/common/promptRegion.ts');
		const pure = read('extensions/nexus-ai/src/pure/problemActions.ts');
		assert.strictEqual(/export const BAR_MOST_CHARS = (\d+);/.exec(pure)?.[1], /export const MOST_CHARS = (\d+);/.exec(core)?.[1]);
	});

	test('the switch the provider reads is the one the manifest declares, with the same default', () => {
		const manifest = JSON.parse(read('extensions/nexus-ai/package.json')) as {
			contributes: { configuration: { properties: Record<string, { default?: unknown }> } };
		};
		assert.ok(read(ACTIONS).includes(`get<boolean>('problemActions.enabled', true)`));
		assert.strictEqual(manifest.contributes.configuration.properties['nexusAi.problemActions.enabled']?.default, true);
	});

	// Explaining is not permission to change anything, whatever mode the panel was left in - and
	// asking again has to ask in the same mode, which is why it is kept on the question.
	test('an explanation is asked in Chat, and asking it again asks in Chat again', () => {
		assert.ok(read(ACTIONS).includes(`mode: 'chat',`), 'the explanation is asked in whatever mode the panel is in');
		const provider = read(PROVIDER);
		assert.ok(provider.includes('const answerIn = askedIn ?? again?.askedIn;'), 'a retry forgets the mode it was asked in');
		assert.ok(provider.includes('...(answerIn ? { askedIn: answerIn } : {}),'), 'the question does not keep the mode it was asked in');
	});
});
