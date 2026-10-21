/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { NOT_TAUGHT_IN_BACKGROUND, BACKGROUND_TOOL_NAMES } from '../pure/tasks/taskTools';
import { WORKTREE_TOOL_NAMES } from '../tasks/worktreeTools';
import { TOOLS } from '../pure/tools';
import { WIRE_STATES } from '../pure/tasks/words';

// The joins a background task rests on that no type checker sees.
//
// Three of them would each be a silent failure rather than a loud one. A file that imports `vscode`
// on the way into a task's loop cannot be loaded outside a workbench, so the test that drives a
// real worktree stops existing rather than starts failing. A tool taught but not dispatched is one
// the model calls and is told does not exist, after which it tries again. And a promise made in the
// prompt that nothing keeps - errors arriving after a change, when no language server is looking at
// a folder nobody has open - is read by the model as silence meaning success.
//
// Read out of the source rather than exercised, for the reason the other wiring tests here are:
// these files import `vscode` at load, and standing up a workbench to check that a switch has a
// case in it is a great deal of machinery for a fact that is plainly in the text.

const ROOT = path.join(__dirname, '..', '..');

function read(...parts: string[]): string {
	return fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
}

function found(source: string, pattern: RegExp): string[] {
	return [...new Set([...source.matchAll(pattern)].map(one => one[1]))].sort();
}

suite('Nexus AI - what a background task is wired to', () => {

	// The loop, the tools and the gate all run in the node test lane and in the eval, where there is
	// no `vscode` module at all. An import added for one convenience takes all three with it.
	test('nothing on a task\'s own path reaches for the workbench', () => {
		const files = ['taskRun.ts', 'claudeTaskRun.ts', 'codexTaskRun.ts', 'turnCommit.ts', 'worktreeTools.ts', 'worktreeGit.ts', 'gatedProvider.ts'];
		assert.deepStrictEqual(
			files.map(one => `${one}: ${/from 'vscode'/.test(read('src', 'tasks', one)) ? 'imports vscode' : 'clean'}`),
			files.map(one => `${one}: clean`));
	});

	// A task on Claude Code asks through the approval server for everything its rules do not allow,
	// and Claude Code's own switches that pre-approve or skip asking would take that away unseen.
	test('a task on Claude Code never starts it with leave to act unasked', () => {
		const run = read('src', 'tasks', 'claudeTaskRun.ts');
		const source = read('src', 'pure', 'claudeAgent.ts');
		const start = source.indexOf('export function claudeAgentArgs');
		const args = source.slice(start, source.indexOf('\n}\n', start));
		assert.deepStrictEqual({
			throughTheSharedRun: run.includes('runClaudeAgent(this.deps.server'),
			preApproves: /--allowedTools|--dangerously|bypassPermissions|acceptEdits/.test(run + args),
			askedByDefault: args.includes(`'--permission-mode', 'default'`),
			rowsNotModals: !/showWarningMessage|showInformationMessage|modal: true/.test(run),
		}, {
			throughTheSharedRun: true,
			preApproves: false,
			askedByDefault: true,
			rowsNotModals: true,
		});
	});

	// Codex cannot ask, so what holds it is the sandbox it is started in. The switch that skips the
	// sandbox, or a way off the machine left on, would take that away unseen.
	test('a task on Codex is chosen for a Codex model and always started inside its sandbox', () => {
		const manager = read('src', 'tasks', 'taskManager.ts');
		const run = read('src', 'tasks', 'codexTaskRun.ts') + read('src', 'agent', 'codexAgentRun.ts');
		const source = read('src', 'pure', 'codexAgent.ts');
		const start = source.indexOf('export function codexAgentArgs');
		const args = source.slice(source.indexOf('const OFF'), source.indexOf('\n}\n', start));
		assert.deepStrictEqual({
			chosen: /service === 'codex-cli'\) \{\s*run = new CodexTaskRun\(/.test(manager),
			bypasses: /dangerously|danger-full-access|--full-auto|approve-for-me|network_access=true/.test(run + source),
			fenced: ['sandbox_mode=', 'network_access=false', 'web_search=disabled', 'approval_policy=never', '--ignore-user-config', '\'apps\'', '\'plugins\'', '\'browser_use\''].every(word => args.includes(word)),
			rowsNotModals: !/showWarningMessage|showInformationMessage|modal: true/.test(run),
		}, { chosen: true, bypasses: false, fenced: true, rowsNotModals: true });
	});

	// Writing through the editor is what the panel does so that one Ctrl+Z takes a change back. A
	// task has no editor and no tab; a write that went through `applyEdit` would land in the
	// reader's own window, in the file of the same name, which is the whole thing this avoids.
	test('a task writes to its folder and never through the editor', () => {
		const tools = read('src', 'tasks', 'worktreeTools.ts');
		assert.deepStrictEqual({
			applies: tools.includes('applyEdit('),
			shows: tools.includes('showTextDocument('),
		}, { applies: false, shows: false });
	});

	// Every name the prompt teaches has somewhere to land, and the two lists are the same list.
	test('every tool a task is taught is a tool it can run', () => {
		const runner = read('src', 'tasks', 'worktreeTools.ts');
		const dispatched = new Set([...runner.matchAll(/case '([a-z_]+)':/g)].map(one => one[1]));
		assert.deepStrictEqual({
			taught: [...BACKGROUND_TOOL_NAMES].map(String).sort(),
			dispatched: [...WORKTREE_TOOL_NAMES].filter(one => !dispatched.has(one)),
			catalogue: [...BACKGROUND_TOOL_NAMES].map(String).sort(),
		}, {
			taught: [...WORKTREE_TOOL_NAMES].map(String).sort(),
			dispatched: [],
			catalogue: TOOLS.map(one => String(one.name)).filter(one => !NOT_TAUGHT_IN_BACKGROUND.some(each => each === one)).sort(),
		});
	});

	// `toolProtocol`'s second argument is a promise about what will happen after a change. In a
	// worktree nothing is in a tab, so no language server looks at it and no errors arrive; told
	// otherwise, the model reads the silence that follows its own edit as the edit having been clean.
	test('a task is not promised the errors it will never be sent', () => {
		const run = read('src', 'tasks', 'taskRun.ts');
		assert.deepStrictEqual({
			protocol: /toolProtocol\([^)]*,\s*false\)/.test(run),
			browser: /browserSpecs|browserToolsFor/.test(run),
		}, { protocol: true, browser: false });
	});

	// Every git call is an argument array. A command line assembled as a string is a command line a
	// branch name with a space in it can add an argument to.
	test('git is spawned with arguments, never with a shell', () => {
		const git = read('src', 'tasks', 'worktreeGit.ts');
		assert.deepStrictEqual({
			shell: /shell:\s*true/.test(git),
			exec: /\bexecSync\(|\bexec\(/.test(git),
			spawns: git.includes('this.spawn('),
		}, { shell: false, exec: false, spawns: true });
	});

	// The number is a proposed API this extension does not enable, so it is written out - and a
	// renumbering upstream would otherwise mean tasks that quietly stop running a project's setup.
	test('the worktree-created task number is the one the editor declares', () => {
		// Read out of the source rather than imported: `taskSetup.ts` reaches for `vscode`, and this
		// lane has no workbench to give it one.
		const declared = /WorktreeCreated\s*=\s*(\d+)/.exec(read('..', '..', 'src', 'vscode-dts', 'vscode.proposed.taskRunOptions.d.ts'));
		const written = /WORKTREE_CREATED = (\d+)/.exec(read('src', 'tasks', 'taskSetup.ts'));
		assert.deepStrictEqual([written?.[1], declared?.[1]], ['3', '3']);
	});

	// A setting read with a fallback that is not the manifest's default is a setting whose value
	// changes the day somebody opens the settings editor and presses nothing.
	test('every task setting is declared where it is read, with the same default', () => {
		const manifest = JSON.parse(read('package.json')) as { contributes: { configuration: { properties: Record<string, { default?: unknown }> } } };
		const sources = ['src/tasks/taskManager.ts', 'src/tasks/taskSetup.ts', 'src/extension.ts', 'src/routines.ts']
			.map(one => read(...one.split('/'))).join('\n');
		const read_ = [...sources.matchAll(/get<[^>]+>\('tasks\.([\w.]+)',\s*([^)]+)\)/g)].map(one => ({ key: `nexusAi.tasks.${one[1]}`, fallback: one[2].trim() }));
		// `setting()` in the manager reads them by name, so the names it is called with count too.
		const byHelper = found(read('src', 'tasks', 'taskManager.ts'), /this\.setting[<(][^(]*\('([\w.]+)'/g).map(one => `nexusAi.tasks.${one}`);
		const declared = Object.keys(manifest.contributes.configuration.properties).filter(one => one.startsWith('nexusAi.tasks.'));
		assert.deepStrictEqual({
			undeclared: [...new Set([...read_.map(one => one.key), ...byHelper])].filter(one => !declared.includes(one)).sort(),
			wrongDefault: read_.filter(one => {
				const expected = manifest.contributes.configuration.properties[one.key]?.default;
				return String(expected) !== one.fallback.replace(/^'(.*)'$/, '$1');
			}).map(one => one.key),
		}, { undeclared: [], wrongDefault: [] });
	});

	// Every command the manifest contributes is registered, or it is a row in the palette that does
	// nothing when it is pressed.
	test('every task command the manifest offers is registered', () => {
		const manifest = JSON.parse(read('package.json')) as { contributes: { commands: { command: string }[] } };
		const registered = ['extension.ts', 'tasksWindow.ts', 'tasksIndicator.ts']
			.map(one => { try { return read('src', one); } catch { return ''; } }).join('\n');
		const offered = manifest.contributes.commands.map(one => one.command).filter(one => one.startsWith('nexusAi.tasks.'));
		assert.deepStrictEqual(offered.filter(one => !registered.includes(`registerCommand('${one}'`)), []);
	});

	// The multi-diff is an unsanctioned command called in one place, and the panel's own review and
	// a task's review now share it - so a task's Review must not close the panel's tab, and the
	// single call site has to stay single.
	test('the review is opened once, and only closes what its caller recognises', () => {
		const review = read('src', 'changesReview.ts');
		assert.deepStrictEqual({
			// The call site, not the constant beside it: what matters is that one function opens the
			// diff, so a task's review and the panel's cannot drift into two ways of asking for it.
			opens: [...review.matchAll(/executeCommand\(OPEN_MULTI_DIFF/g)].length,
			closesWhat: /closeExisting\(closes\)/.test(review),
			takesA: /private async closeExisting\(closes: \(tab: vscode\.Tab\) => boolean\)/.test(review),
		}, { opens: 1, closesWhat: true, takesA: true });
	});

	// The undo of an Apply is the panel's own restore, which is one `applyEdit` over the copies the
	// checkpoint store took. A second call anywhere in that file is a second undo step.
	test('putting a turn back is still one edit', () => {
		assert.strictEqual([...read('src', 'restoreService.ts').matchAll(/applyEdit\(/g)].length, 1);
	});

	// The panel and its webview are two files that agree only by hand: an id read in one and never
	// written in the other is a control that silently does nothing, which is how a switch on a card
	// once shipped doing nothing at all.
	test('every task control in the markup is reached, and every message has both halves', () => {
		const markup = read('media', 'panel.html');
		const drawn = read('media', 'main.js');
		const provider = read('src', 'chatViewProvider.ts');
		const styles = read('media', 'main.css');
		// Everything the markup declares is either reached by the script or painted by the
		// stylesheet. An id in neither is a control nobody can see and nobody can press.
		const ids = [...markup.matchAll(/id="(task-strip[\w-]*|background)"/g)].map(one => one[1]);
		// The five buttons are reached through one loop over their names, so the names are what to
		// look for rather than the ids they are built into.
		const actions = ['allow', 'always', 'deny', 'review', 'apply'];
		assert.deepStrictEqual({
			// The five action buttons are built by name in one loop, so they are covered by `unbound`
			// rather than by their own ids; everything else has to be named somewhere.
			dead: ids
				.filter(one => !actions.some(each => one === `task-strip-${each}`))
				.filter(one => !drawn.includes(`'${one}'`) && !styles.includes(`#${one}`)),
			unbound: actions.filter(one => !drawn.includes(`'${one}'`)),
			fromThePanel: ['background', 'taskAction', 'openTasks'].filter(one => !provider.includes(`case '${one}'`) || !drawn.includes(`type: '${one}'`)),
			toThePanel: ['backgroundStarted', 'task', 'taskDone'].filter(one => !provider.includes(`type: '${one}'`) || !drawn.includes(`case '${one}'`)),
		}, { dead: [], unbound: [], fromThePanel: [], toThePanel: [] });
	});

	// Every state a row, a strip or a history mark can be in has to be painted, or a task in that
	// state is a blank space where the shape that says what it is should be.
	test('every state a task can be in is painted in the panel', () => {
		const styles = read('media', 'main.css');
		const missing = WIRE_STATES.filter(one => !styles.includes(`#task-strip.is-${one}`) || !styles.includes(`.history-mark.is-${one}`));
		assert.deepStrictEqual(missing, []);
	});

	// One owner for the conversation key, and one shape for a turn. The manager writes conversations
	// the panel then draws; two writers with two ideas of the cap is a transcript that loses turns.
	test('the conversation store is the only writer, and the turn is declared once', () => {
		const sources = ['src/chatViewProvider.ts', 'src/tasks/taskManager.ts', 'src/conversationStore.ts']
			.map(one => ({ name: one, text: read(...one.split('/')) }));
		assert.deepStrictEqual({
			writers: sources.filter(one => one.text.includes('\'nexusAi.conversations\'')).map(one => one.name),
			declaresTurn: read('src', 'chatViewProvider.ts').includes('interface Turn {'),
		}, { writers: ['src/conversationStore.ts'], declaresTurn: false });
	});
});
