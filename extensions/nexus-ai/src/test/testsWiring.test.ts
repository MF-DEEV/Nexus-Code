/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The test loop crosses four files that cannot import one another - the loop, the panel, the
// webview and the manifest - and everything it needs from them is a name spelled the same way in
// two places. These read the source and check the spelling, which is the only way a drift between
// a state the extension sends and a colour the panel has is ever noticed before somebody sees a
// verdict drawn as nothing at all.

import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { describeTests, MOST_TEST_ROUNDS, TestsState } from '../pure/testLoop';

const ROOT = join(__dirname, '../../../..');

function read(...parts: string[]): string {
	return readFileSync(join(ROOT, ...parts), 'utf8');
}

const EXTENSION = 'extensions/nexus-ai';
const PANEL = `${EXTENSION}/media/main.js`;
const STYLE = `${EXTENSION}/media/main.css`;
const PROVIDER = `${EXTENSION}/src/chatViewProvider.ts`;
const SESSION = `${EXTENSION}/src/agent/agentSession.ts`;
const LOOP = `${EXTENSION}/src/pure/testLoop.ts`;
const MANIFEST = `${EXTENSION}/package.json`;

/** Every state a verdict can carry, read off the declaration rather than typed out again here. */
function statesOf(): readonly string[] {
	const source = read(LOOP);
	const line = /export type TestsState = ([^;]+);/.exec(source);
	assert.ok(line, 'TestsState is not declared where this test looks for it');
	return line[1].split('|').map(one => one.trim().replace(/'/g, ''));
}

suite('Nexus AI - the tests that close the loop are wired end to end', () => {

	test('every tone the extension can send has a colour in the panel, and every state has a tone', () => {
		const style = read(STYLE);
		const missing = ['good', 'bad', 'unproven'].filter(tone => !style.includes(`.tests-note.is-${tone} .tests-said`));
		assert.deepStrictEqual(missing, [], 'a tone with no rule is drawn in the colour of the last one');
		// Every state reaches a tone, so a state added later cannot arrive with nothing to draw.
		const drawn = statesOf().map(state => describeTests({ state: state as TestsState, runs: 1, changedTests: [] }).tone);
		assert.deepStrictEqual(drawn, ['good', 'bad', 'bad', 'unproven', 'unproven', 'unproven']);
	});

	test('the state, the words and the warning all reach the panel, and the panel reads nothing else', () => {
		const panel = read(PANEL);
		assert.ok(panel.includes('function testsLine(tests)'), 'the panel draws the line');
		const fields = [...panel.matchAll(/\btests\.(\w+)/g)].map(one => one[1]);
		assert.deepStrictEqual([...new Set(fields)].sort(), ['text', 'tone', 'warning']);
		// `describeTests` is the only thing that writes those three, so this is the whole contract.
		assert.ok(read(LOOP).includes('export function describeTests(verdict: TestsVerdict): TestsLine {'));
	});

	test('the line survives the sidebar being hidden, which means it is on the turn and in the restore', () => {
		assert.ok(read(`${EXTENSION}/src/turn.ts`).includes('tests?: TestsVerdict;'), 'the verdict is kept on the turn');
		const panel = read(PANEL);
		const restore = panel.slice(panel.indexOf('case \'restore\''), panel.indexOf('modes = message.modes'));
		assert.ok(restore.includes('tests: turn.tests,'), 'a field left out of the restore list vanishes with the view');
		assert.ok(read(PROVIDER).includes('tests: turn.tests ? describeTests(turn.tests) : undefined,'), 'and is worded extension-side on the way back');
	});

	test('the words are the extension\'s, in both places the panel is told them', () => {
		const provider = read(PROVIDER);
		assert.ok(provider.includes('tests: verdict ? describeTests(verdict) : undefined,'), 'the answer that has just finished');
		const panel = read(PANEL);
		assert.ok(panel.includes('testsLine(message.tests)') && panel.includes('testsLine(entry.tests)'), 'live and rebuilt draw the same line');
		// Nothing about the verdict is decided in the webview: it is handed a tone, and what a state
		// means - whether "not run" is a failure - is settled where the words are.
		const invented = statesOf().filter(state => new RegExp(`tests\\.\\w+ === '${state}'`).test(panel));
		assert.deepStrictEqual(invented, [], 'the panel must not decide what a state means');
	});

	test('the loop is given the hook by both things that run one', () => {
		assert.ok(read(SESSION).includes('tests?: TestsHook,'), 'the loop takes it');
		assert.ok(read(PROVIDER).includes('}, this.chatAbort.signal, testing);'), 'the panel hands it over');
		assert.ok(read(`${EXTENSION}/src/tasks/taskRun.ts`).includes('}, aborter.signal, tests);'), 'and so does a background task');
	});

	test('the loop\'s own test run goes through the executor, which is what saves the buffers first', () => {
		const session = read(SESSION);
		const runs = session.slice(session.indexOf('private async runTests('), session.indexOf('private async finalWord('));
		assert.ok(runs.includes('await this.tools.run({'), 'not a second path to spawning things');
		assert.ok(runs.includes('name: \'run_command\''), 'and it is the command tool, safety judge and all');
		// A task reads its own last row by this prefix, so a new label must not start with it.
		assert.ok(!/label: `Used all /.test(runs));
	});

	test('the run happens only where the model was taught the tool it goes through', () => {
		const provider = read(PROVIDER);
		const hook = provider.slice(provider.indexOf('private testsHook('), provider.indexOf('/** The command as far as'));
		assert.ok(hook.includes('agentTools.some(one => one.name === \'run_command\')'));
		assert.ok(hook.includes('!settings.runTests'), 'and only where the reader left it on');
	});

	test('a background task never asks anybody, and says so instead', () => {
		const manager = read(`${EXTENSION}/src/tasks/taskManager.ts`);
		const built = manager.slice(manager.indexOf('private async testsFor('), manager.indexOf('async function dependenciesMissing'));
		assert.ok(!built.includes('showQuickPick') && !built.includes('createQuickPick') && !built.includes('showInputBox'));
		assert.ok(/resolve: async \(\) => \(/.test(built), 'its resolve answers without a question');
		assert.ok(built.includes('dependenciesMissing'), 'and a worktree with no dependencies is not run');
	});

	test('a folder to run the tests in is checked in both executors, wherever it came from', () => {
		for (const path of [`${EXTENSION}/src/agent/toolRunner.ts`, `${EXTENSION}/src/tasks/worktreeTools.ts`]) {
			const source = read(path);
			const guard = source.slice(source.indexOf('function folderIn('));
			assert.ok(guard.includes('insideWorkspace(path)'), `${path} lets a folder through unchecked`);
			assert.ok(source.includes('folderIn(call.args[\'cwd\'])'), `${path} does not read the folder where the command is run`);
		}
	});

	test('each setting is declared where the reader can find it, and the command is registered', () => {
		const manifest = read(MANIFEST);
		for (const setting of ['nexusAi.agent.runTests', 'nexusAi.agent.writeTests', 'nexusAi.agent.testCommand']) {
			assert.ok(manifest.includes(`"${setting}"`), `${setting} is declared`);
		}
		// The command line somebody typed is a line a cloned repository could carry.
		const declared = JSON.parse(manifest) as { contributes: { configuration: { properties: Record<string, { restricted?: boolean }> }; commands: { command: string }[] } };
		assert.strictEqual(declared.contributes.configuration.properties['nexusAi.agent.testCommand'].restricted, true);
		assert.ok(declared.contributes.commands.some(one => one.command === 'nexusAi.tests.setCommand'));
		assert.ok(read(`${EXTENSION}/src/extension.ts`).includes('vscode.commands.registerCommand(\'nexusAi.tests.setCommand\''));
	});

	test('the number of rounds the loop allows is the number its note talks about', () => {
		const note = read(LOOP);
		assert.ok(note.includes('That is ${round} rounds of changes'), 'the note counts rounds');
		assert.strictEqual(MOST_TEST_ROUNDS, 3);
		// The same number as the errors-after-a-change loop, and for the same measured reason.
		assert.ok(read(`${EXTENSION}/src/pure/diagnostics.ts`).includes('export const MOST_PROBLEM_ROUNDS = 3;'));
	});

	test('the command is read out of the whole of AGENTS.md, not the part that fitted the prompt', () => {
		const rules = read(`${EXTENSION}/src/projectRules.ts`);
		assert.ok(rules.includes('const tests = nearestTestCommands(found);'), 'parsed from `found`, which is uncut');
		assert.ok(rules.indexOf('nearestTestCommands(found)') < rules.indexOf('const files = fitRules(found, budget);'), 'before the budget is spent');
		// An untrusted workspace returns before any of this, so there is nothing to parse there.
		assert.ok(rules.indexOf('if (!trusted) {') < rules.indexOf('nearestTestCommands(found)'));
	});

	test('what the model is told about the tests is a line in the prompt, not a rule in the protocol', () => {
		const modes = read(`${EXTENSION}/src/pure/modes.ts`);
		assert.ok(modes.includes('const tested = where?.tests ? [\'\', where.tests] : [];'));
		assert.ok(modes.includes('...listing, ...app, ...tested, ...said,'), 'with the facts, above the protocol');
	});
});

// A compile-time reminder rather than a test: adding a state means adding a colour, and the test
// above is what says so out loud.
const _everyState: Record<TestsState, true> = {
	passed: true, failed: true, gaveUp: true, unverified: true, notRun: true, timedOut: true,
};
void _everyState;
