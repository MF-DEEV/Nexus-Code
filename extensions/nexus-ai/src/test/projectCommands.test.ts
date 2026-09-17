/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '../../../..');

function read(...parts: string[]): string {
	return readFileSync(join(ROOT, ...parts), 'utf8');
}

const PANEL = 'extensions/nexus-ai/media/main.js';
const PROVIDER = 'extensions/nexus-ai/src/chatViewProvider.ts';
const READER = 'extensions/nexus-ai/src/projectCommands.ts';

// Every literal here has an opposite number on the other side of a wire that neither side
// type-checks, and every way these drift is silent: a list that is never answered, a pill sent as
// the word "undefined", a command run in Edit whose edits are then judged by the panel's Chat.
suite('Nexus AI - a command runs one way, from the list, from the keyboard and from a retry', () => {

	test('the list asks for commands and draws them, and the pill is sent as the words it stands for', () => {
		const panel = read(PANEL);
		const provider = read(PROVIDER);
		const commandBranch = panel.indexOf('child.dataset.command');
		assert.deepStrictEqual({
			asked: panel.includes('vscode.postMessage({ type: \'findCommands\' })'),
			declared: provider.includes('| { type: \'findCommands\' }') && provider.includes('| { type: \'newCommand\'; name?: string }'),
			answered: provider.includes('case \'findCommands\':') && provider.includes('type: \'commands\','),
			drawn: panel.includes('case \'commands\':'),
			// Typing `/test` by hand and choosing it from the list must send the same thing, or there
			// are two ways a command runs and one of them is untested.
			sentAsTyped: panel.includes('return `/${one.name}`;'),
			// With words typed in front of it, the pill still goes first, or the message is sent as a
			// sentence with a slash in it while the composer shows a command.
			sentFirst: panel.includes('? [command, { kind: \'text\', text: \' \' }, ...parts.filter(one => one !== command)]'),
			// Ctrl+Shift+Enter is a background task and Shift+Tab the next mode, list or no list; but
			// Ctrl/Cmd+Enter still chooses, or it falls through to the send and posts a half-typed `@src/ca`.
			plainKeysOnly: panel.includes('const plain = !event.shiftKey && !event.altKey && !event.isComposing && event.keyCode !== 229;'),
			// A command pill is a `.mention` with no path: read by the file branch it would reach the
			// model as the word "undefined".
			beforeTheFileBranch: commandBranch >= 0 && commandBranch < panel.indexOf('child.classList.contains(\'mention\')'),
			survivesTheDraft: panel.includes('prompt.append(commandElement(one))'),
			// In an empty message Chromium leaves the caret in front of the pill it just inserted, and
			// `/test src/cart.js` went out as `src/cart.js/test` until the caret was placed by hand.
			caretAfterThePill: panel.includes('caretAfter(placed);') && panel.indexOf('caretAfter(placed);') < panel.indexOf('insertAtCaret(\' \');\n\t\tif (one.command)'),
			onTheBubble: provider.includes('command: question.command') && panel.includes('command: message.command') && panel.includes('command: turn.command,'),
		}, {
			asked: true, declared: true, answered: true, drawn: true, sentAsTyped: true, sentFirst: true, plainKeysOnly: true,
			beforeTheFileBranch: true, survivesTheDraft: true, caretAfterThePill: true, onTheBubble: true,
		});
	});

	test('the mode a command runs in is the turn\'s, everywhere the turn reads one', () => {
		const provider = read(PROVIDER);
		const chat = provider.slice(provider.indexOf('private async chat('), provider.indexOf('private async offerTools('));
		assert.deepStrictEqual({
			resolvedFirst: provider.includes('const invoked = await this.projectCommands.resolve(text, this.mode, model, () => this.listedModels());'),
			working: chat.includes('const working = modeOf(mode).tools === true;'),
			offered: chat.includes('await this.offerTools(model, mode)'),
			prompted: chat.includes('this.systemPrompt(offered, where, mode)') && chat.includes('? promptFor(mode, where, toolProtocol('),
			conversed: chat.includes('this.chatAbort.signal, mode)'),
			// An agent run calls a server's tool minutes in, and whether it needs asking about is
			// judged then - by the mode the run started in, not whatever the panel is in by then.
			agentCarriesIt: chat.includes('this.offeredForAgent = working ? { ...offered, mode } : undefined;') && provider.includes('mode: offered.mode,'),
			kept: chat.includes('this.turns.push({ role: \'assistant\', text: \'\', model, of: question.id, mode });'),
			settled: provider.includes('const mode = modeOf(turn?.mode ?? this.mode);'),
			retried: provider.includes('this.oneMoreGo(proposal, turn.model, mode.id)'),
			noPanelModeLeft: !chat.includes('modeOf(this.mode)') && !chat.includes('promptFor(this.mode'),
		}, {
			resolvedFirst: true, working: true, offered: true, prompted: true, conversed: true,
			agentCarriesIt: true, kept: true, settled: true, retried: true, noPanelModeLeft: true,
		});
	});

	test('what the model was sent is what a conversation is rebuilt from, in the panel and in a task', () => {
		const provider = read(PROVIDER);
		const task = read('extensions/nexus-ai/src/tasks/taskRun.ts');
		const manager = read('extensions/nexus-ai/src/tasks/taskManager.ts');
		assert.deepStrictEqual({
			live: provider.includes('remembered(expanded,'),
			// `context?.text` and not `context`: a message that read nothing and has only something to
			// say about what it could not read is still an object, and prefixing the question with its
			// empty text put two blank lines above it.
			sentToTheModel: provider.includes('const asked = context?.text ? `${context.text}\\n\\n${expanded}` : expanded;'),
			taskHistory: task.includes('content: turn.said ?? turn.text'),
			taskQuestion: task.includes('question.said ?? question.text'),
			background: provider.includes('const ran = await this.forTask(message.text);') && provider.includes('const ran = await this.forTask(text);'),
			keptOnTheTask: manager.includes('...(request.said ? { said: request.said } : {})') && manager.includes('...(request.command ? { command: request.command } : {})'),
			// Not anchored on the closing bracket: `chat()` has grown a tail since, and what this is
			// checking is that the retry hands the turn back, not how many arguments follow it.
			// The trailing comma matters: without it this also matches `question.images, question.pinned`,
			// which is the very shape - the turn dropped from the retry - that it exists to catch.
			retriedWhenGone: provider.includes('question.images, question,') && provider.includes('goneNote(gone.name, gone.from)'),
		}, { live: true, sentToTheModel: true, taskHistory: true, taskQuestion: true, background: true, keptOnTheTask: true, retriedWhenGone: true });
	});

	// The four things `AGENTS.md` is held to, held here too: nothing read in a workspace nobody has
	// trusted, nothing followed out of it through a link, nothing oversized, and nothing read
	// around the editor's own file system.
	test('nothing from the project is read in an untrusted workspace, through a link, or past the size cap', () => {
		const reader = read(READER);
		assert.deepStrictEqual({
			trust: reader.includes('async catalog(trusted = vscode.workspace.isTrusted)') && reader.includes('if (!trusted) {'),
			links: reader.includes('(stat.type & vscode.FileType.SymbolicLink) !== 0'),
			sized: reader.includes('stat.size > MOST_COMMAND_BYTES'),
			throughTheEditor: reader.includes('vscode.workspace.fs.readDirectory') && !reader.includes('from \'fs\''),
			neverOverwrites: reader.includes('if (!await statOf(uri)) {'),
		}, { trust: true, links: true, sized: true, throughTheEditor: true, neverOverwrites: true });
	});
});
