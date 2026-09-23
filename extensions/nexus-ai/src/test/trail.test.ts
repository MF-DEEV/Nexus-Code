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

function fieldsOf(source: string, name: string): string[] {
	const start = source.indexOf(`interface ${name} {`);
	assert.ok(start >= 0, `${name} is not declared where this test looks for it`);
	const body = source.slice(start, source.indexOf('\n}', start));
	return [...body.matchAll(/^\t(?:readonly )?(\w+)\??:/gm)].map(one => one[1]).sort();
}

const PANEL = 'extensions/nexus-ai/media/main.js';
const STYLE = 'extensions/nexus-ai/media/main.css';
const REASONING = 'extensions/nexus-ai/src/pure/reasoning.ts';
const PROVIDER = 'extensions/nexus-ai/src/chatViewProvider.ts';

suite('Nexus AI - the trail the extension sends is the trail the panel draws', () => {

	test('every part of a step the panel reads is a part the extension declares', () => {
		const panel = read(PANEL);
		const declared = fieldsOf(read(REASONING), 'Step');
		const read_ = [...panel.matchAll(/\bstep\.(\w+)/g)].map(one => one[1]);
		assert.deepStrictEqual({
			declared,
			unknown: [...new Set(read_)].filter(one => !declared.includes(one)).sort(),
		}, {
			declared: ['detail', 'image', 'items', 'kind', 'label', 'ms', 'rows', 'state'],
			unknown: [],
		});
	});

	test('both ways of sending a change to the trail are handled where they arrive', () => {
		const panel = read(PANEL);
		const handler = panel.slice(panel.indexOf(`case 'steps'`), panel.indexOf(`case 'restore'`));
		assert.deepStrictEqual({
			posted: read(PROVIDER).includes(`this.post({ type: 'steps', index, ...delta })`),
			grow: handler.includes(`message.kind === 'grow'`) && handler.includes('message.at') && handler.includes('message.text'),
			replace: handler.includes('message.from') && handler.includes('message.steps'),
		}, { posted: true, grow: true, replace: true });
	});

	test('every state a step can be in is drawn as something a reader can see', () => {
		const states = [...read(REASONING).matchAll(/export type StepState = (.*);/g)][0][1]
			.split('|').map(one => one.trim().replace(/'/g, '')).sort();
		const style = read(STYLE);
		assert.deepStrictEqual({
			states,
			undrawn: states.filter(one => one !== 'done' && !style.includes(`.step.is-${one} .step-dot`)),
		}, { states: ['done', 'failed', 'running'], undrawn: [] });
	});

	test('a file chosen with @ is drawn in the sentence and sent as a file, never as a path', () => {
		const panel = read(PANEL);
		const provider = read(PROVIDER);
		const markup = read('extensions/nexus-ai/media/panel.html');
		assert.deepStrictEqual({
			editable: markup.includes('id="prompt" contenteditable="true"'),
			noTextarea: !markup.includes('<textarea id="prompt"'),
			pillDrawn: panel.includes(`pill.className = 'mention'`),
			pillIsOneCharacter: panel.includes(`pill.contentEditable = 'false'`),
			pathNotTyped: !panel.includes('${before}${one.path} ${after}'),
			sent: panel.includes('named: files'),
			taken: provider.includes('message.named ?? []'),
			replayedOnRetry: provider.includes('question.named ?? []'),
			resolved: read('extensions/nexus-ai/src/contextGatherer.ts').includes('namesToRead(question, picked)'),
			styled: read(STYLE).includes('.mention {'),
			kindShown: panel.includes('pill.append(kindMark(one.name, one.icon))'),
			kindInTheList: panel.includes(`one.scope ? glyph((SCOPES[one.scope] || SCOPES.codebase).icon, 'file-mark') : kindMark(one.name, one.icon)`),
		}, {
			editable: true, noTextarea: true, pillDrawn: true, pillIsOneCharacter: true,
			pathNotTyped: true, sent: true, taken: true, replayedOnRetry: true, resolved: true, styled: true,
			kindShown: true, kindInTheList: true,
		});
	});

	test('a scope pill is drawn as a pill, sent as a flag, and replayed on a retry', () => {
		const panel = read(PANEL);
		const provider = read(PROVIDER);
		// Every one of these is a literal that has to match its opposite number on the other side of
		// the wire. Neither side type-checks the other, and every way this can drift is silent: a
		// pill drawn but never sent searches nothing, and a flag sent but not replayed makes a retry
		// quietly answer without the one source the reader went out of their way to add.
		assert.deepStrictEqual({
			// There are several of these now - the workspace, the terminal, the problems - and they
			// are one table and one code path, so what is pinned is the table and the path rather
			// than a literal per scope. The table is held against the extension's own list below.
			offered: /const SCOPES = \{[\s\S]*?\bcodebase: \{[\s\S]*?\bterminal: \{[\s\S]*?\bproblems: \{[\s\S]*?\bdocs: \{/.test(panel)
				&& panel.includes('.map(scope => ({ scope, name: scope, path: SCOPES[scope].detail }))'),
			drawn: panel.includes('pill.dataset.scope = scope;'),
			chosen: panel.includes('one.scope ? scopeElement(one.scope) : one.folder ? folderElement(one) : one.symbol ? symbolElement(one) : mentionElement(one)'),
			readsAsASentence: panel.includes(`return (SCOPES[one.scope] || SCOPES.codebase).reads;`),
			survivesTheDraft: panel.includes('prompt.append(scopeElement(one.scope))'),
			// It carries no path, so nothing on the file-icon path is ever asked about it.
			noPath: !panel.includes(`scope: 'codebase', path: one`),
			// One flag per key of the table, spread flat onto the message.
			sent: panel.includes('for (const scope of Object.keys(SCOPES)) {') && panel.includes('...scopes });'),
			taken: provider.includes('scopesOf(message)'),
			replayedOnRetry: provider.includes('scopesOf(question)'),
			keptOnTheTurn: provider.includes('codebase?: boolean;') && provider.includes('...scopes, id: newId(),'),
			gathered: provider.includes('scopes.codebase ? this.index : undefined'),
			// The panel holds the index still while an answer streams, or the embedder evicts the
			// chat model from memory and every later answer pays a cold load.
			heldWhileStreaming: provider.includes('const hold = this.index?.hold();') && provider.includes('hold?.dispose();'),
			styled: read(STYLE).includes('.mention-scope {'),
		}, {
			offered: true, drawn: true, chosen: true, readsAsASentence: true, survivesTheDraft: true,
			noPath: true, sent: true, taken: true, replayedOnRetry: true, keptOnTheTurn: true,
			gathered: true, heldWhileStreaming: true, styled: true,
		});
	});

	// The composer sends a flag per key of its table and the extension reads the flags it has a name
	// for. A scope in one list and not the other is a pill that is drawn and never read, or a flag
	// the extension waits for and never gets.
	test('the scopes the composer offers are the scopes the extension reads', () => {
		const panel = read(PANEL);
		const table = panel.slice(panel.indexOf('const SCOPES = {'), panel.indexOf('\n\t};', panel.indexOf('const SCOPES = {')));
		const offered = [...table.matchAll(/^\t\t(\w+): \{/gm)].map(one => one[1]);
		const known = /export const SCOPE_IDS = \[(?<ids>[^\]]*)\]/.exec(read('extensions/nexus-ai/src/pure/scopes.ts'))?.groups?.ids;
		assert.deepStrictEqual(offered, [...(known ?? '').matchAll(/'(\w+)'/g)].map(one => one[1]));
	});

	// A draft is saved as parts and outlives the build that wrote it. `scopeElement` draws any id it
	// does not know as `@codebase`, so a scope from a newer build would come back as a search of the
	// whole workspace nobody asked for - unless it is stepped over, as every other unknown kind is.
	test('a scope this build does not know is stepped over on restore, not drawn as another', () => {
		assert.ok(read(PANEL).includes(`} else if (one.kind === 'scope' && SCOPES[one.scope]) {`));
	});

	test('a file is drawn with the icon the file tree draws it with, and letters only where it cannot be', () => {
		const panel = read(PANEL);
		const provider = read(PROVIDER);
		assert.deepStrictEqual({
			themeRead: read('extensions/nexus-ai/src/fileIcons.ts').includes(`'vscode.vscode-theme-seti'`),
			fontAllowed: provider.includes('font-src ${webview.cspSource}'),
			fontReachable: provider.includes('setiIcons ? [setiIcons] : []'),
			fontSent: provider.includes(`this.post({ type: 'iconFont'`),
			fontLoaded: panel.includes(`new FontFace('nexus-file-icons'`),
			iconOnEveryFileOffered: provider.includes('icon: this.icons.of(one.path)'),
			drawnInTheThemesOwnColour: panel.includes('mark.style.color = icon.color'),
			letteredFallback: panel.includes(`text('file-kind', kind)`) && read(STYLE).includes('.file-kind {'),
			styled: read(STYLE).includes('.file-icon {'),
		}, {
			themeRead: true, fontAllowed: true, fontReachable: true, fontSent: true, fontLoaded: true,
			iconOnEveryFileOffered: true, drawnInTheThemesOwnColour: true, letteredFallback: true, styled: true,
		});
	});

	test('everything a textarea gave for free is given back by hand', () => {
		const panel = read(PANEL);
		assert.deepStrictEqual({
			placeholder: read(STYLE).includes('#prompt.is-blank::before'),
			plainTextPaste: panel.includes(`prompt.addEventListener('paste'`),
			shiftEnterBreaks: panel.includes(`document.execCommand('insertLineBreak')`),
			draftKeepsItsPills: panel.includes('vscode.setState({ current, draft: promptParts() })'),
			noValueLeft: !/prompt\.value/.test(panel),
		}, {
			placeholder: true, plainTextPaste: true, shiftEnterBreaks: true,
			draftKeepsItsPills: true, noValueLeft: true,
		});
	});

	test('the trail is drawn above the answer, and is restored with the conversation', () => {
		const panel = read(PANEL);
		assert.deepStrictEqual({
			aboveTheAnswer: panel.includes('element.insertBefore(trailElement(entry.steps), body)'),
			restored: panel.includes('steps: turn.steps'),
			sentOnRestore: read(PROVIDER).includes('expandThoughts'),
		}, { aboveTheAnswer: true, restored: true, sentOnRestore: true });
	});

	test('what the reader may switch off is declared as a setting', () => {
		const manifest = JSON.parse(read('extensions/nexus-ai/package.json')) as {
			contributes: { configuration: { properties: Record<string, { type?: string; default?: unknown; description?: string }> } };
		};
		const properties = manifest.contributes.configuration.properties;
		const declared = (name: string) => {
			const one = properties[name] ?? {};
			return { type: one.type, default: one.default, explained: (one.description ?? '').length > 40 };
		};
		assert.deepStrictEqual({
			show: declared('nexusAi.reasoning.show'),
			expand: declared('nexusAi.reasoning.expandWhileThinking'),
			readByTheExtension: read(PROVIDER).includes(`get<boolean>('reasoning.show', true)`),
		}, {
			show: { type: 'boolean', default: true, explained: true },
			expand: { type: 'boolean', default: true, explained: true },
			readByTheExtension: true,
		});
	});
});

suite('Nexus AI - reasoning that a backend reports on its own channel', () => {

	test('each backend passes what it reports to onThought, and never to onToken', () => {
		const said = (file: string) => read('extensions/nexus-ai/src/providers', file);
		assert.deepStrictEqual({
			ollama: said('ollamaProvider.ts').includes('chunk.message?.thinking'),
			anthropic: said('anthropicProvider.ts').includes(`event.delta?.type === 'thinking_delta'`),
			openAi: said('openAiProvider.ts').includes('reasoning_content'),
			claudeCli: said('cliProvider.ts').includes(`event.event.delta?.type === 'thinking_delta'`),
			codexCli: said('cliProvider.ts').includes(`agent_reasoning_delta`),
			declared: read('extensions/nexus-ai/src/providers/modelProvider.ts').includes('readonly onThought?: (text: string) => void;'),
		}, {
			ollama: true, anthropic: true, openAi: true, claudeCli: true, codexCli: true, declared: true,
		});
	});
});
