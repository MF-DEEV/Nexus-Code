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
// What the reader wanted was that agent working on this folder: Claude Code now runs as its own agent
// in the panel, asking on its cards, and Codex and Gemini CLI in a terminal, which the mode menu marks
// on Agent before anyone asks.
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
	// command already expanded). Where it cannot be passed safely, the agent still opens and the
	// question waits on the clipboard.
	test('the question is handed to the agent instead of coming back refused', () => {
		const provider = read('src', 'chatViewProvider.ts');
		const branch = /\} else if \(working && isAgentItself\(model\)\) \{[\s\S]*?\} else if \(working\) \{/.exec(provider)?.[0] ?? '';
		assert.deepStrictEqual({
			handedTheQuestion: branch.includes(`cliHandoff(model, expanded, process.platform === 'win32')`),
			opened: branch.includes('this.openCliTerminal(handoff, model);'),
			clipboardWhereNotAsked: /if \(!handoff\.asked\) \{\s*await vscode\.env\.clipboard\.writeText\(expanded\);/.test(branch),
			// Said as an answer, not as a failure: the red line was what this change is for.
			answeredNotFailed: branch.includes('this.stream.raw = handoff.asked') && !/failure = [^;]*handoff/.test(branch),
			// No button left to press, so no message for it either.
			noButton: !provider.includes(`'openCli'`) && !read('media', 'main.js').includes(`'openCli'`),
		}, { handedTheQuestion: true, opened: true, clipboardWhereNotAsked: true, answeredNotFailed: true, noButton: true });
	});

	// One conversation is one session with the agent: every question after the first opened a terminal
	// of its own, so the agent never knew what it had been told a moment before. The next one is typed
	// into the agent already running - the same conversation, the same model, its process not exited.
	test('the next question of a conversation goes to the agent already running', () => {
		const provider = read('src', 'chatViewProvider.ts');
		const branch = /\} else if \(working && isAgentItself\(model\)\) \{[\s\S]*?\} else if \(working\) \{/.exec(provider)?.[0] ?? '';
		assert.deepStrictEqual({
			perConversation: branch.includes('this.cliSessions.get(this.conversation)'),
			onlyWhileItRuns: branch.includes('session.model === model && !session.terminal.exitStatus ? cliFollowUp(expanded)'),
			typedThere: branch.includes('session.terminal.sendText(next, true);'),
		}, { perConversation: true, onlyWhileItRuns: true, typedThere: true });
	});

	// A real terminal, not the `Nexus Agent` pseudoterminal the tool runner mirrors spawned output
	// into: that one takes no input, and this is a thing the reader is about to talk to. On this
	// folder, or the handoff is an agent pointed at somebody's home directory. The agent is the
	// terminal's process, with no shell to type a line into: its exit is the terminal's exit status,
	// and a closed terminal is forgotten.
	test('it runs the agent as the process of a terminal on this workspace', () => {
		const provider = read('src', 'chatViewProvider.ts');
		const method = /private openCliTerminal\(handoff: CliHandoff, model: string\): void \{[\s\S]*?\n\t\}/.exec(provider)?.[0] ?? '';
		assert.deepStrictEqual({
			createsOne: method.includes('vscode.window.createTerminal'),
			inTheWorkspace: method.includes('cwd: vscode.workspace.workspaceFolders?.[0]?.uri'),
			asItsProcess: method.includes('shellPath: handoff.executable') && method.includes('shellArgs: [...handoff.args]'),
			noLineTyped: !method.includes('sendText'),
			forgottenWhenClosed: method.includes('onDidCloseTerminal') && method.includes('this.cliSessions.delete(conversation)'),
		}, { createsOne: true, inTheWorkspace: true, asItsProcess: true, noLineTyped: true, forgottenWhenClosed: true });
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
			// Codex and Gemini CLI: Claude Code is answered in the panel and wears no mark.
			onlyForATerminalCli: away.includes('face.away'),
			onTheButton: /const away = here\.tools \? awayTo\(\) : '';/.test(panel) && panel.includes(`glyph('away', 'mode-away')] : []`),
			inTheMenu: /const away = one\.tools \? awayTo\(\) : '';\s*if \(away\) \{\s*title\.append\(glyph\('away', 'mode-away'\)\);/.test(panel),
			// The mark has no words beside it, so a screen reader is told what it means.
			said: panel.includes('opens ${away}'),
			redrawnWithTheModel: chooser.includes('drawMode();'),
			// A background task is the panel's own loop, which a CLI cannot drive: the caret is not
			// offered, and its shortcut sends as Send does rather than coming back refused.
			noBackgroundCaret: panel.includes('backgroundButton.hidden = !here.tools || cliChosen();'),
			shortcutSends: /if \(cliChosen\(\)\) \{\s*ask\(promptText\(\)\);\s*return;/.test(background),
		}, { onlyForATerminalCli: true, onTheButton: true, inTheMenu: true, said: true, redrawnWithTheModel: true, noBackgroundCaret: true, shortcutSends: true });
	});

	// Claude Code in Agent mode is answered here: before the terminal hand-off, so it never reaches
	// it; every action that needs leave is a card the reader answers; the file is kept before a write
	// is allowed, so it can be gone back on; and the session is kept on the answer for the next one.
	test('Claude Code in Agent mode is answered in the panel, asking on the card', () => {
		const provider = read('src', 'chatViewProvider.ts');
		const method = /private async askClaudeAgent\([\s\S]*?\n\t\}\n/.exec(provider)?.[0] ?? '';
		const keep = /const keep = async \(\) => \{[\s\S]*?\n\t\t\t\};/.exec(method)?.[0] ?? '';
		assert.deepStrictEqual({
			beforeTheTerminal: provider.indexOf('} else if (working && drivesAgentHere(model)) {') < provider.indexOf('} else if (working && isAgentItself(model)) {') && provider.includes('} else if (working && drivesAgentHere(model)) {'),
			onTheCard: method.includes('const decision = await this.askTool(answerIndex, card);'),
			deniedSaysNo: /if \(decision === 'deny'\) \{[\s\S]*?return approvalReply\(false, request\.input\);/.test(method),
			keptBeforeAllowed: keep.includes('this.checkpoints.touch(turn, inside, await this.edits.textOfPath(inside))') && /await keep\(\);\s*const running/.test(method),
			settledAfter: method.includes('this.checkpoints.settle(turn, inside, uri)'),
			sessionKept: method.includes('answer.claudeSession = outcome.session') && method.includes('await attempt(earlier?.claudeSession ?? randomUUID(), earlier !== undefined)'),
			// A session that is gone starts a new one once, rather than failing every question after.
			// The gathered context and the pictures go with the question; a conversation no session holds yet is written out above it.
			askedWithContext: method.includes('const asked = promptFrom(earlier ? said.slice(-1) : said);') && method.includes('prompt: asked.stdin,') && method.includes('images: asked.images,') && provider.includes('this.askClaudeAgent(run, answerIndex, question.id!, model, messages)'),
			goneStartsOver: /if \(earlier && sessionGone\(outcome\.failure\) && !signal\.aborted\) \{\s*outcome = await attempt\(randomUUID\(\), false\);/.test(method),
			// Stop settles a card still waiting as a no, and the run as stopped.
			stopSettles: /if \(signal\.aborted \|\| !live\(\)\) \{[\s\S]*?if \(run === this\.run\) \{\s*this\.recordCall\(answerIndex, \{ \.\.\.card, state: 'cancelled' \}\);/.test(method),
			// Nothing is written into a conversation opened while this one ran.
			onlyItsOwn: method.includes('const answer = run === this.run ? this.turns[answerIndex] : undefined;') && method.includes('if (card && live()) {'),
			// A folder opened through a symlink is compared by its real path too.
			realPath: method.includes('await fs.promises.realpath(opened)'),
		}, { beforeTheTerminal: true, onTheCard: true, deniedSaysNo: true, keptBeforeAllowed: true, settledAfter: true, sessionKept: true, askedWithContext: true, goneStartsOver: true, stopSettles: true, onlyItsOwn: true, realPath: true });
	});
});
