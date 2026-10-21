/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

// Agent mode with a signed-in CLI, and the wire that says so before anything is sent.
//
// The vendor's tool is an agent of its own, so it cannot drive the panel's loop, and a run through
// the panel would change files the panel could not then put back - no checkpoint, no card, no undo.
// It used to say exactly that, in red, under every such question, with a button to open the agent.
// What the reader wanted was that agent working on this folder, so now the question goes straight to
// it in a terminal, and the mode menu marks Agent as leading out of the panel before anyone asks.
//
// Read out of the source: the panel is a webview and the provider imports `vscode`, so the join
// between them is a fact in the text rather than something a plain-node test can execute.

const ROOT = path.join(__dirname, '..', '..');

function read(...parts: string[]): string {
	return fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
}

suite('Nexus AI - Agent mode handing the question to a CLI', () => {

	// The generic one: a message the panel sends and the provider does not answer is a button that
	// does nothing, and it compiles perfectly - the two sides are separate compilations and neither
	// type-checks the other.
	test('every message the panel sends is one the provider answers', () => {
		const panel = read('media', 'main.js');
		const provider = read('src', 'chatViewProvider.ts');
		const sent = [...new Set([...panel.matchAll(/vscode\.postMessage\(\{\s*type:\s*'([a-zA-Z]+)'/g)].map(one => one[1]))];
		const answered = new Set([...provider.matchAll(/case '([a-zA-Z]+)':/g)].map(one => one[1]));
		const declared = /type FromPanel =[\s\S]*?;\n/.exec(provider)?.[0] ?? '';
		assert.deepStrictEqual({
			sentAndNeverAnswered: sent.filter(one => !answered.has(one)).sort(),
			sentAndNeverDeclared: sent.filter(one => !declared.includes(`'${one}'`)).sort(),
			// Named so the sweep cannot pass by being empty.
			sendsSomething: sent.includes('stop'),
		}, { sentAndNeverAnswered: [], sentAndNeverDeclared: [], sendsSomething: true });
	});

	// Not a refusal any more: the question goes to the agent, with what was actually asked (a project
	// command already expanded) and spelled for the shell the terminal will run. Where that shell
	// cannot carry it, the agent still opens and the question waits on the clipboard.
	test('the question is handed to the agent instead of coming back refused', () => {
		const provider = read('src', 'chatViewProvider.ts');
		const branch = /\} else if \(working && isAgentItself\(model\)\) \{[\s\S]*?\} else if \(working\) \{/.exec(provider)?.[0] ?? '';
		assert.deepStrictEqual({
			handedTheQuestion: branch.includes('cliHandoff(model, expanded, vscode.env.shell)'),
			opened: branch.includes('this.openCliTerminal(handoff);'),
			clipboardWhereNotAsked: /if \(!handoff\.asked\) \{\s*await vscode\.env\.clipboard\.writeText\(expanded\);/.test(branch),
			// Said as an answer, not as a failure: the red line was what this change is for.
			answeredNotFailed: branch.includes('this.stream.raw = handoff.asked') && !/failure = [^;]*handoff/.test(branch),
			// No button left to press, so no message for it either.
			noButton: !provider.includes(`'openCli'`) && !read('media', 'main.js').includes(`'openCli'`),
		}, { handedTheQuestion: true, opened: true, clipboardWhereNotAsked: true, answeredNotFailed: true, noButton: true });
	});

	// A real terminal, not the `Nexus Agent` pseudoterminal the tool runner mirrors spawned output
	// into: that one takes no input, and this is a thing the reader is about to talk to. On this
	// folder, or the handoff is an agent pointed at somebody's home directory.
	test('it opens a terminal the reader can type in, on this workspace', () => {
		const provider = read('src', 'chatViewProvider.ts');
		const method = /private openCliTerminal\(handoff: CliHandoff\): void \{[\s\S]*?\n\t\}/.exec(provider)?.[0] ?? '';
		assert.deepStrictEqual({
			createsOne: method.includes('vscode.window.createTerminal'),
			inTheWorkspace: method.includes('cwd: vscode.workspace.workspaceFolders?.[0]?.uri'),
			shownAndRun: method.includes('terminal.show()') && method.includes('terminal.sendText(handoff.command)'),
			// Not at once: a line written before the shell's editor runs is cut at 1024 bytes on macOS.
			// Once the shell integration reports in, or after a few seconds where it never does.
			waitsForTheShell: method.includes('onDidChangeTerminalShellIntegration') && method.includes('setTimeout(send, SHELL_READY_MS)'),
			sentOnce: /if \(!sent\) \{\s*sent = true;/.test(method),
		}, { createsOne: true, inTheWorkspace: true, shownAndRun: true, waitsForTheShell: true, sentOnce: true });
	});

	// Said before anyone asks: Agent wears the outward mark, in the menu and on the mode button,
	// exactly while the chosen model is a CLI - and is redrawn when the model changes, or the mark
	// stays on after switching to a model that drives Agent mode itself. Every way of choosing one
	// (the picker's rows, a suggestion, the list arriving, a pick made elsewhere) redraws the model
	// button, so that is where the mode button is redrawn too.
	test('Agent is marked as leading out of the panel while a CLI is chosen', () => {
		const panel = read('media', 'main.js');
		const away = /function awayTo\(\) \{[\s\S]*?\n\t\}/.exec(panel)?.[0] ?? '';
		const chooser = /function drawChooser\(\) \{[\s\S]*?\n\t\}/.exec(panel)?.[0] ?? '';
		const background = /function runInBackground\(\) \{[\s\S]*?\n\t\}/.exec(panel)?.[0] ?? '';
		assert.deepStrictEqual({
			onlyForACli: away.includes(`face.kind === 'cli'`),
			onTheButton: /const away = here\.tools \? awayTo\(\) : '';/.test(panel) && panel.includes(`glyph('away', 'mode-away')] : []`),
			inTheMenu: /const away = one\.tools \? awayTo\(\) : '';\s*if \(away\) \{\s*title\.append\(glyph\('away', 'mode-away'\)\);/.test(panel),
			// The mark has no words beside it, so a screen reader is told what it means.
			said: panel.includes('opens ${away}'),
			redrawnWithTheModel: chooser.includes('drawMode();'),
			// A background task is the panel's own loop, which a CLI cannot drive: the caret is not
			// offered, and its shortcut sends as Send does rather than coming back refused.
			noBackgroundCaret: panel.includes('backgroundButton.hidden = !here.tools || !!away;'),
			shortcutSends: /if \(awayTo\(\)\) \{\s*ask\(promptText\(\)\);\s*return;/.test(background),
		}, { onlyForACli: true, onTheButton: true, inTheMenu: true, said: true, redrawnWithTheModel: true, noBackgroundCaret: true, shortcutSends: true });
	});
});
