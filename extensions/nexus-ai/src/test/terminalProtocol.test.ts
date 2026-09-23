/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';

// The wire between the box over a terminal and the model, which no type checker sees.
//
// The box is drawn in the workbench and the model is asked from the extension, and those are two
// compilations that share nothing. A field renamed on one side is not an error on the other; it is
// a request that arrives with `undefined` where the instruction was meant to be. The same goes for
// the command ids: one side calls a string and the other registers a string.

const ROOT = join(__dirname, '../../../..');

function read(...parts: string[]): string {
	return readFileSync(join(ROOT, ...parts), 'utf8');
}

function fieldsOf(source: string, name: string): string[] {
	const start = source.indexOf(`interface ${name} {`);
	assert.ok(start >= 0, `${name} is not declared where this test looks for it`);
	const body = source.slice(start, source.indexOf('\n}', start));
	return [...body.matchAll(/^\t(?:readonly )?(\w+)\??:/gm)].map(one => one[1]).sort();
}

function found(source: string, pattern: RegExp): string[] {
	return [...new Set([...source.matchAll(pattern)].map(one => one[1]))].sort();
}

const CORE_PROMPT = 'src/vs/workbench/contrib/nexus/browser/terminalPrompt.ts';
const CORE_WIDGET = 'src/vs/workbench/contrib/nexus/browser/terminalPromptWidget.ts';
const CORE_ACTIONS = 'src/vs/workbench/contrib/nexus/browser/terminalPromptActions.ts';
const CORE_CONTRIBUTION = 'src/vs/workbench/contrib/nexus/browser/nexus.contribution.ts';
const SERVICE = 'extensions/nexus-ai/src/terminalPrompt.ts';
const WATCHER = 'extensions/nexus-ai/src/terminalContext.ts';
const PANEL = 'extensions/nexus-ai/src/chatViewProvider.ts';
const ENTRY = 'extensions/nexus-ai/src/extension.ts';
const WEBVIEW = 'extensions/nexus-ai/media/main.js';

suite('Nexus AI - the box over a terminal and the model agree about what is sent', () => {

	test('the request has the same fields on both sides', () => {
		assert.deepStrictEqual(
			fieldsOf(read(SERVICE), 'TerminalPromptRequest'),
			fieldsOf(read(CORE_PROMPT), 'INexusTerminalPromptRequest'));
	});

	test('the outcome has the same fields on both sides', () => {
		assert.deepStrictEqual(
			fieldsOf(read(SERVICE), 'TerminalPromptOutcome'),
			fieldsOf(read(CORE_PROMPT), 'INexusTerminalPromptOutcome'));
	});

	test('what the box is told about the model has the same fields on both sides', () => {
		assert.deepStrictEqual(
			fieldsOf(read(SERVICE), 'TerminalPromptModel'),
			fieldsOf(read(CORE_PROMPT), 'INexusTerminalPromptModel'));
	});

	test('every command the box calls is one the extension registers', () => {
		const called = found(read(CORE_PROMPT), /executeCommand<?[^>]*>?\(\s*'(nexusAi\.[\w.]+)'/g);
		const registered = found(read(SERVICE), /registerCommand\('(nexusAi\.[\w.]+)'/g)
			.concat(found(read(ENTRY), /registerCommand\('(nexusAi\.[\w.]+)'/g));
		assert.deepStrictEqual(called.filter(one => !registered.includes(one)), []);
	});

	test('every command the extension calls back on is one the workbench registers', () => {
		const called = found(read(SERVICE), /executeCommand\(\s*'(nexus\.[\w.]+)'/g);
		const registered = found(read(CORE_ACTIONS), /registerCommand\('(nexus\.[\w.]+)'/g)
			.concat(found(read(CORE_CONTRIBUTION), /registerCommand\('(nexus\.[\w.]+)'/g));
		assert.deepStrictEqual(called.filter(one => !registered.includes(one)), []);
	});

	// Registered nowhere, the contribution is never built and Ctrl+K over a terminal reaches a
	// controller that does not exist - which fails silently, since `getContribution` answers null.
	test('the controller is registered as a terminal contribution', () => {
		assert.ok(read(CORE_CONTRIBUTION).includes('registerTerminalContribution(NexusTerminalPromptController.ID'));
		assert.ok(read(CORE_CONTRIBUTION).includes(`import './terminalPromptActions.js';`), 'nothing imports the actions, so no key opens the box');
		assert.ok(read(CORE_CONTRIBUTION).includes(`import './media/terminalPrompt.css';`), 'the box is drawn with no styles at all');
	});
});

suite('Nexus AI - nothing runs in a terminal without somebody pressing a key for it', () => {

	// The whole safety argument of this feature, held as a rule about the source: the only place
	// that can execute is `put`, it is reached from exactly two handlers, and neither of them is an
	// answer arriving. A third caller - a convenience, an auto-run setting, a retry - is the change
	// this test exists to make somebody argue for.
	test('the only path that executes is the one a button is wired to', () => {
		const source = read(CORE_PROMPT);
		// Only real calls. The prose above the class names the method too, and a comment explaining
		// that there is one call site must not be what makes this test pass.
		const executes = [...source.matchAll(/\binstance\.sendText\(/g)];
		assert.strictEqual(executes.length, 1, 'more than one place puts text in the shell');
		const at = source.indexOf('private put(execute: boolean): void {');
		assert.ok(at >= 0, 'put() moved and this test is no longer reading it');
		assert.ok(source.slice(at).includes('sendText(command, execute)'));
		// `put(true)` exactly once, from the Run handler and from nowhere else.
		assert.deepStrictEqual(found(source, /(this\.put\(true\))/g), ['this.put(true)']);
		assert.strictEqual((source.match(/this\.put\(true\)/g) ?? []).length, 1);
	});

	// A command the safety list refuses gets no Run button at all rather than a dialog after the
	// click. Both halves have to hold: the extension has to say so, and the widget has to draw the
	// button only when it was said.
	test('Run is withheld by the same list that governs what the agent may run', () => {
		const service = read(SERVICE);
		assert.ok(service.includes('judgeCommand('), 'nothing judges the command');
		assert.ok(service.includes(`runnable: judged.verdict !== 'refuse'`), 'a refused command is offered to be run');
		const widget = read(CORE_WIDGET);
		const draw = widget.slice(widget.indexOf('private draw(): void {'), widget.indexOf('private placeholder()'));
		assert.ok(/if \(this\.runnable\) \{[\s\S]{0,200}terminalPrompt\.run/.test(draw), 'the Run button is drawn without asking whether it may be');
	});

	// While the answer is still arriving it is half an answer: `rm -rf ./build` is `rm -rf ./` for
	// one frame. Nothing part-written is ever marked runnable.
	test('a command still being written is never runnable', () => {
		const service = read(SERVICE);
		const at = service.indexOf('const draw = (final: boolean)');
		assert.ok(at >= 0, 'the draw callback moved and this test is no longer reading it');
		const draw = service.slice(at, service.indexOf('try {', at));
		assert.ok(/terminalPrompt\.progress', request\.id, command, false\)/.test(draw),
			'a partly-written command is handed over as runnable');
	});
});

suite('Nexus AI - the box over a terminal takes the keys it handles', () => {

	// A key the box handles must not also reach the shell behind it. Escape is the one that costs:
	// unstopped it is `^[` on somebody's command line, under a widget they think they just closed.
	// Counted as pairs, because counting the two calls separately passes if both are deleted.
	test('the keys the box handles are taken rather than passed on', () => {
		const source = read(CORE_WIDGET);
		const keys = source.slice(source.indexOf('private onKey('), source.indexOf('private walk('));
		const pairs = keys.match(/event\.preventDefault\(\);\s*\n\s*event\.stopPropagation\(\);/g) ?? [];
		assert.strictEqual((keys.match(/preventDefault\(\)/g) ?? []).length, pairs.length);
		assert.strictEqual((keys.match(/stopPropagation\(\)/g) ?? []).length, pairs.length);
		// Escape and Enter, each taken exactly once.
		assert.strictEqual(pairs.length, 2);
	});

	// Belt and braces, and deliberately. What clears `terminalFocus` today is that the instance
	// tracks xterm's own textarea, which this box's textarea steals the focus from - so the key is
	// not what makes the box safe today. It is what keeps it safe the day upstream tracks the
	// terminal's dom node instead, which is the obvious refactor and would look harmless.
	test('a focused box is not a focused terminal, as far as the keys are concerned', () => {
		const actions = read(CORE_ACTIONS);
		assert.ok(actions.includes('NEXUS_TERMINAL_PROMPT_FOCUS.negate()'));
		const core = read(CORE_PROMPT);
		assert.ok(core.includes('NEXUS_TERMINAL_PROMPT_FOCUS.bindTo('), 'the key is declared and never set');
		assert.ok(core.includes('onDidFocus(') && core.includes('onDidBlur('), 'nothing keeps the key up to date');
	});

	test('the Ctrl+K switch is registered under the same heading as the rest, and matches its when clause', () => {
		const manifest = JSON.parse(read('extensions/nexus-ai/package.json')) as {
			contributes: { configuration: { properties: Record<string, unknown> } };
		};
		assert.ok(read(CORE_CONTRIBUTION).includes(`'nexusAi.terminalPrompt.useCtrlK': {`), 'the setting is not registered');
		assert.ok(read(CORE_ACTIONS).includes(`notEquals('config.nexusAi.terminalPrompt.useCtrlK', false)`), 'the when clause names another key');
		assert.ok(!Object.keys(manifest.contributes.configuration.properties).includes('nexusAi.terminalPrompt.useCtrlK'),
			'declared twice, which the registry warns about');
	});
});

suite('Nexus AI - asking the panel about a terminal', () => {

	function manifest(): {
		contributes: {
			commands: { command: string }[];
			menus: Record<string, { command: string }[]>;
			configuration: { properties: Record<string, unknown> };
		};
	} {
		return JSON.parse(read('extensions/nexus-ai/package.json'));
	}

	test('both commands are registered, declared, and in the terminal\'s own menu', () => {
		const declared = manifest().contributes.commands.map(one => one.command);
		const menu = (manifest().contributes.menus['terminal/context'] ?? []).map(one => one.command);
		const registered = found(read(ENTRY), /registerCommand\('(nexusAi\.\w*[Tt]erminal)'/g);
		assert.deepStrictEqual({ declared: declared.filter(one => /Terminal$/.test(one)).sort(), menu: menu.sort(), registered }, {
			declared: ['nexusAi.explainTerminal', 'nexusAi.fixTerminal'],
			menu: ['nexusAi.explainTerminal', 'nexusAi.fixTerminal'],
			registered: ['nexusAi.explainTerminal', 'nexusAi.fixTerminal'],
		});
	});

	// The transcript goes over as gathered context, on the same flag `@terminal` sets, rather than
	// being pasted into the question. That is what keeps every rule about a message true of this
	// one: it is budgeted, the trail names it, and a retry re-reads rather than replaying a copy.
	test('what a command printed travels as context and not inside the question', () => {
		const panel = read(PANEL);
		const at = panel.indexOf(`async askAboutTerminal(intent: 'explain' | 'fix')`);
		assert.ok(at >= 0, 'askAboutTerminal moved and this test is no longer reading it');
		const body = panel.slice(at, panel.indexOf('\n\t}', at));
		assert.ok(body.includes('{ terminal: true }'), 'the transcript is never asked for');
		assert.ok(!body.includes('describeTerminal('), 'the log is built into the question instead of travelling beside it');
	});

	// Two features that never met until a merge put them in the same function. `chat()` reads "no
	// pictures handed in" as "take the composer's draft and clear it", so a question fired from the
	// palette would swallow a screenshot staged for the half-written question in the box.
	test('a question from the palette leaves the composer\'s picture alone', () => {
		const panel = read(PANEL);
		const at = panel.indexOf('async ask(question: string');
		assert.ok(at >= 0, 'ask() moved and this test is no longer reading it');
		const body = panel.slice(at, panel.indexOf('\n\t}', at));
		assert.ok(/options\.terminal === true \? \{ terminal: true \} : \{\}, \[\]/.test(body),
			'ask() hands in no pictures, so it takes and clears the composer\'s draft');
	});

	// A retry replays the turn. Forgetting this flag asks the same question again with the one
	// thing the reader went out of their way to add silently missing - which is the bug `codebase`
	// already had and the reason it is kept on the turn at all.
	test('a retry asks again with the terminal, as it does with the codebase', () => {
		const panel = read(PANEL);
		// Anchored on the arguments rather than on which model the retry picks, because that choice
		// belongs to another feature and has already moved once underneath this test.
		const at = panel.indexOf('question.text, question.asked');
		assert.ok(at >= 0, 'the retry moved and this test is no longer reading it');
		const call = panel.slice(at, at + 260);
		assert.deepStrictEqual({
			// Every scope the turn kept, the terminal among them, through the one reader of them.
			terminal: call.includes('scopesOf(question)'),
			// `question.asked` and never `question.asked ?? []`: the gatherer reads `undefined` as
			// "everything the editor offers" and `[]` as "none of it", so the `??` silently strips
			// every editor part from a retry of anything asked through `ask()`.
			everythingOffered: !call.includes('question.asked ?? []'),
		}, { terminal: true, everythingOffered: true });
	});

	// Three places have to agree or the pill is drawn and means nothing: the composer reads it out
	// of the message, the panel passes it to the gatherer, and the gatherer makes a part of it.
	test('the pill the composer draws reaches the gatherer', () => {
		assert.ok(/\bterminal: \{/.test(read(WEBVIEW)) && read(WEBVIEW).includes('...scopes });'), 'the composer never sends it');
		assert.ok(read(PANEL).includes('scopes.terminal ? this.terminalBlock(budget) : undefined'), 'the panel never reads it');
		assert.ok(read('extensions/nexus-ai/src/contextGatherer.ts').includes(`title: 'terminal'`), 'nothing becomes a context part');
	});

	// Four failures that look identical from the outside - an empty list - and only some of them are
	// the reader's to fix. Telling somebody whose shell integration never started that "nothing has
	// run" is the single most confusing thing this feature could do; telling somebody whose window
	// was just reloaded, and whose failed build is still on screen in front of them, that nothing
	// has run is the second.
	test('an empty terminal says which kind of empty it is', () => {
		const watcher = read(WATCHER);
		const at = watcher.indexOf('why(terminal = vscode.window.activeTerminal)');
		const body = watcher.slice(at, watcher.indexOf('\n\t}', at));
		assert.deepStrictEqual({
			noTerminal: body.includes('No terminal is open'),
			noShellIntegration: body.includes('!terminal.shellIntegration'),
			// Not "nothing has run", which is a claim about the terminal rather than about what this
			// extension happens to have been watching.
			notWatchingYet: body.includes('since Nexus started watching it'),
		}, { noTerminal: true, noShellIntegration: true, notWatchingYet: true });
	});

	// `why()` had one caller and the paragraph describing it claimed three. A pill the reader placed
	// on purpose that silently contributes nothing is the failure this exists to prevent.
	test('every surface that reads a terminal says why it could not', () => {
		const panel = read(PANEL);
		assert.ok(panel.includes('if (scopes.terminal && !fromTerminal)'), '@terminal fails silently');
		const at = panel.indexOf('if (scopes.terminal && !fromTerminal)');
		assert.ok(panel.slice(at, at + 300).includes('this.terminals?.why()'),
			'@terminal invents its own sentence instead of asking the watcher');
		assert.ok(panel.includes('async askAboutTerminal'), 'the commands moved');
	});

	// A command line the shell never named is dropped where a reader would see it, not where it is
	// recorded - at record time it may only be *not named yet*, and the API says so.
	test('an execution the shell never named never reaches a reader', () => {
		const watcher = read(WATCHER);
		assert.ok(watcher.includes('function worthReading('), 'nothing filters unnamed executions');
		assert.ok(watcher.includes('one.command = one.command || safeCommandLine(one.execution)'),
			'the command line is never read again once the shell has settled on it');
	});

	// Registered before the two awaits above it, or Escape during either finds nothing to abort and
	// the run goes on to ask the model anyway.
	test('Stop reaches a run that has not got to the model yet', () => {
		const service = read(SERVICE);
		const at = service.indexOf('async run(request: TerminalPromptRequest)');
		const body = service.slice(at, service.indexOf('\n\t}', at));
		assert.ok(body.includes('this.running.set(request.id, abort)'), 'the run registers late');
		// `await this.` rather than `await`, because the prose above the line explaining why the
		// ordering matters contains the word "awaits" - and a test that passes on a comment is a
		// test that passes when the comment is the only thing left.
		assert.ok(body.indexOf('this.running.set') < body.indexOf('await this.'),
			'something is awaited before the run can be cancelled');
	});

	// The API is explicit that data written before the first `read()` is lost. One `await` above it
	// is an unbounded amount of a command's output missed, and the shape of that bug is a build log
	// that begins in the middle.
	test('the output stream is opened before anything is awaited', () => {
		const watcher = read(WATCHER);
		const at = watcher.indexOf('private async capture(');
		const body = watcher.slice(at, watcher.indexOf('\n\t}\n', at));
		assert.ok(body.indexOf('execution.read()') < body.indexOf('await'), 'something is awaited before the stream is opened');
	});
});

suite('Nexus AI - every knob the box over a terminal reads is one a reader can find', () => {

	test('the settings the service reads are declared in the manifest', () => {
		const manifest = JSON.parse(read('extensions/nexus-ai/package.json')) as {
			contributes: { configuration: { properties: Record<string, unknown> } };
		};
		const used = found(read(SERVICE), /settings\.get<[^>]+>\('(terminalPrompt\.[\w.]+)'/g).map(one => `nexusAi.${one}`);
		assert.ok(used.length >= 3, 'the settings moved and this test is no longer reading them');
		assert.deepStrictEqual(used.filter(one => !Object.keys(manifest.contributes.configuration.properties).includes(one)), []);
	});
});
