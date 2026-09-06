/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

// The refusal that carries a way out, and the wire it is carried on.
//
// Agent mode says no to a signed-in CLI, and that is the right answer: the vendor's tool is an agent
// of its own, so a run through this panel would change files the panel could not then put back - no
// checkpoint, no card, no undo. What was wrong with it was only that `no` was the whole of it, while
// the thing the reader wanted is that same agent, running here, on this folder, which they are
// already paying for. So the refusal draws a button.
//
// Read out of the source: the panel is a webview and the provider imports `vscode`, so the join
// between them is a fact in the text rather than something a plain-node test can execute.

const ROOT = path.join(__dirname, '..', '..');

function read(...parts: string[]): string {
	return fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
}

suite('Nexus AI - a refusal that opens the agent it refused', () => {

	// The generic one, and the reason this is a sweep rather than a check on `openCli`: a message the
	// panel sends and the provider does not answer is a button that does nothing, and it compiles
	// perfectly - the two sides are separate compilations and neither type-checks the other.
	test('every message the panel sends is one the provider answers', () => {
		const panel = read('media', 'main.js');
		const provider = read('src', 'chatViewProvider.ts');
		const sent = [...new Set([...panel.matchAll(/vscode\.postMessage\(\{\s*type:\s*'([a-zA-Z]+)'/g)].map(one => one[1]))];
		const answered = new Set([...provider.matchAll(/case '([a-zA-Z]+)':/g)].map(one => one[1]));
		const declared = /type FromPanel =[\s\S]*?;\n/.exec(provider)?.[0] ?? '';
		assert.deepStrictEqual({
			sentAndNeverAnswered: sent.filter(one => !answered.has(one)).sort(),
			sentAndNeverDeclared: sent.filter(one => !declared.includes(`'${one}'`)).sort(),
			// The one this change adds, named so the sweep cannot pass by being empty.
			carriesTheHandoff: sent.includes('openCli'),
		}, { sentAndNeverAnswered: [], sentAndNeverDeclared: [], carriesTheHandoff: true });
	});

	// The offer is drawn only where there is something to offer, and only under a refusal. A button
	// saying "open Claude Code in a terminal" under an answer that came back fine is a button about
	// nothing, and under a local model it is a button about a tool that is not installed.
	test('the button is drawn only under a refusal that has somewhere to send you', () => {
		const provider = read('src', 'chatViewProvider.ts');
		const panel = read('media', 'main.js');
		const done = /this\.post\(\{\s*type: 'done'[^;]*;/.exec(provider)?.[0] ?? '';
		const error = /function errorLine\([\s\S]*?\n\t\}/.exec(panel)?.[0] ?? '';
		assert.deepStrictEqual({
			// `cliHandoff` returns nothing for a key service and for a local model, so the offer is
			// absent for those by construction rather than by a second condition here.
			setFromTheModelThatWasRefused: provider.includes('this.handoff = cliHandoff(model);'),
			// And gone when the turn did not fail.
			onlyWithAFailure: done.includes('failure ? this.handoff?.title : undefined'),
			drawnOnlyWhenOffered: /if \(handoff\) \{/.test(error),
			asksToOpenIt: error.includes(`type: 'openCli'`),
		}, {
			setFromTheModelThatWasRefused: true,
			onlyWithAFailure: true,
			drawnOnlyWhenOffered: true,
			asksToOpenIt: true,
		});
	});

	// A real terminal, not the `Nexus Agent` pseudoterminal the tool runner mirrors spawned output
	// into: that one takes no input, and this is a thing the reader is about to talk to. On this
	// folder, or the handoff is an agent pointed at somebody's home directory.
	test('it opens a terminal the reader can type in, on this workspace', () => {
		const provider = read('src', 'chatViewProvider.ts');
		const method = /private openCliTerminal\(\): void \{[\s\S]*?\n\t\}/.exec(provider)?.[0] ?? '';
		assert.deepStrictEqual({
			createsOne: method.includes('vscode.window.createTerminal'),
			inTheWorkspace: method.includes('cwd: vscode.workspace.workspaceFolders?.[0]?.uri'),
			shownAndRun: method.includes('terminal.show()') && method.includes('terminal.sendText('),
			// Nothing happens where nothing was offered, rather than a bare shell opening.
			silentWithNothingToOpen: /if \(!handoff\) \{\n\t\t\treturn;/.test(method),
		}, { createsOne: true, inTheWorkspace: true, shownAndRun: true, silentWithNothingToOpen: true });
	});
});
