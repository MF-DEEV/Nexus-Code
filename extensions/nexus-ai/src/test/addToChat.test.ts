/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';

// Pointing at something, and the three compilations that have to agree about it.
//
// The manifest declares the commands and where they are drawn, the extension registers them, and
// the webview draws the pill and sends it back - and none of the three type-checks either of the
// others. A menu entry naming a command nobody registered is a row that does nothing; a pill read
// in the wrong order is a message saying the word "undefined"; a keybinding whose `when` names a
// setting nobody declared is a key that never fires. All three have happened in this extension.

const ROOT = join(__dirname, '../../../..');
const PANEL = 'extensions/nexus-ai/media/main.js';
const PROVIDER = 'extensions/nexus-ai/src/chatViewProvider.ts';
const CORE_CONTRIBUTION = 'src/vs/workbench/contrib/nexus/browser/nexus.contribution.ts';

function read(...parts: string[]): string {
	return readFileSync(join(ROOT, ...parts), 'utf8');
}

function manifest(): {
	contributes: {
		commands: { command: string; title: string; category?: string }[];
		keybindings: { command: string; key?: string; mac?: string; when?: string }[];
		menus: Record<string, { command: string; when?: string; group?: string }[]>;
		configuration: { properties: Record<string, { type?: string; default?: unknown; scope?: string }> };
	};
} {
	return JSON.parse(read('extensions/nexus-ai/package.json'));
}

const ADDED = ['nexusAi.addFileToChat', 'nexusAi.addFolderToChat', 'nexusAi.addSelectionToChat', 'nexusAi.addToChat', 'nexusAi.explainSelection'];

suite('Nexus AI - pointing at something and saying this', () => {

	test('every command the manifest declares is one the extension registers, and the other way round', () => {
		const declared = manifest().contributes.commands.map(one => one.command).filter(one => ADDED.includes(one)).sort();
		const source = read('extensions/nexus-ai/src/addToChat.ts');
		const registered = [...source.matchAll(/registerCommand\('(nexusAi\.[\w.]+)'/g)].map(one => one[1]).sort();
		assert.deepStrictEqual({ declared, registered, handedThePanel: read('extensions/nexus-ai/src/extension.ts').includes('...registerAddToChat(chatView),') },
			{ declared: ADDED, registered: ADDED, handedThePanel: true });
	});

	// Every title in this extension is English title case, and says `…` where it asks something.
	// These four ask nothing: they put a pill in the box and stop.
	test('the titles say what happens and promise no dialog', () => {
		const titles = manifest().contributes.commands
			.filter(one => ADDED.includes(one.command))
			.map(one => `${one.category}: ${one.title}`).sort();
		assert.deepStrictEqual(titles, [
			'Nexus AI: Add File to Chat',
			'Nexus AI: Add Folder to Chat',
			'Nexus AI: Add Selection to Chat',
			'Nexus AI: Add to Chat',
			'Nexus AI: Explain This',
		]);
	});

	// A menu entry that shows where it cannot work is worse than none: `addFolderToChat` invoked
	// from the palette has no folder and would pin the active file as one, so it is hidden there.
	test('where each entry is drawn, and where it is deliberately not', () => {
		const menus = manifest().contributes.menus;
		const where = (menu: string) => (menus[menu] ?? []).filter(one => ADDED.includes(one.command))
			.map(one => [one.command, one.group, one.when].filter(Boolean).join(' ')).sort();
		assert.deepStrictEqual({
			editor: where('editor/context'),
			explorer: where('explorer/context'),
			palette: where('commandPalette'),
		}, {
			// 7 and 8 sit directly above the two the core patch puts at 9 and 10, so the four Nexus
			// entries read as one block at the foot of the group rather than as two pairs.
			editor: [
				'nexusAi.addFileToChat 1_modification@7 !editorHasSelection',
				'nexusAi.addSelectionToChat 1_modification@7 editorHasSelection',
				'nexusAi.explainSelection 1_modification@8 editorHasSelection',
			],
			// No `resourceScheme == file`: that would hide both rows in a remote or virtual workspace,
			// which `openTextDocument` reads perfectly well.
			explorer: [
				'nexusAi.addFileToChat 5_chat@1 !explorerResourceIsFolder',
				'nexusAi.addFolderToChat 5_chat@1 explorerResourceIsFolder',
			],
			palette: [
				'nexusAi.addFileToChat editorIsOpen',
				'nexusAi.addFolderToChat false',
				'nexusAi.addSelectionToChat editorHasSelection',
				'nexusAi.addToChat false',
				'nexusAi.explainSelection editorHasSelection',
			],
		});
	});

	/**
	 * Ctrl+L is a trade, and unlike Ctrl+K it needs no core patch to win.
	 *
	 * `expandLineSelection` is bound at `EditorCore`, and a built-in extension's manifest keybindings
	 * resolve at `BuiltinExtension`, which is higher - so the manifest alone outranks it. The
	 * notebook is carved out because `Center Active Cell` is bound at `WorkbenchContrib`, which is
	 * *lower*, and would be taken silently on Windows and Linux. The switch is read as a context key
	 * with `!= false`, so an unset key still matches, and it is declared here rather than in core
	 * because unlike the two `useCtrlK` settings both halves of this one come from this manifest.
	 */
	test('the key, what it gives up, and the setting that gives it back', () => {
		const binding = manifest().contributes.keybindings.find(one => one.command === 'nexusAi.addToChat');
		const setting = manifest().contributes.configuration.properties['nexusAi.chat.useCtrlL'];
		assert.deepStrictEqual({
			binding,
			setting: { type: setting?.type, default: setting?.default, scope: setting?.scope },
			// Declared twice is what the configuration registry warns about, and is why the two
			// Ctrl+K switches live in core and this one does not.
			notAlsoInCore: !read(CORE_CONTRIBUTION).includes('useCtrlL'),
		}, {
			binding: {
				command: 'nexusAi.addToChat',
				key: 'ctrl+l',
				mac: 'cmd+l',
				when: 'editorTextFocus && !notebookEditorFocused && config.nexusAi.chat.useCtrlL != false',
			},
			setting: { type: 'boolean', default: true, scope: 'application' },
			notAlsoInCore: true,
		});
	});

	/**
	 * The trap this file exists for.
	 *
	 * `promptParts` walks the box in order and the first branch that matches wins, so a pill whose
	 * branch sits below the generic `.mention` one is read as a file: the range is thrown away, the
	 * model is handed the whole file, and the pill on screen goes on claiming otherwise. The command
	 * pill already learned this; the range and the folder were the third and fourth kind to, and a
	 * declaration chosen with `@` the fifth.
	 */
	test('a pinned pill is read before the file branch, and an unknown kind is stepped over', () => {
		const panel = read(PANEL);
		const order = ['child.dataset.command', 'SCOPES[child.dataset.scope]', 'child.dataset.start', 'child.dataset.folder', 'child.dataset.symbol', `child.classList.contains('mention')`]
			.map(one => panel.indexOf(one, panel.indexOf('function promptParts()')));
		assert.deepStrictEqual({
			allFound: order.every(at => at > 0),
			inOrder: order.every((at, i) => i === 0 || at > order[i - 1]),
			// A draft is written down as parts and survives a downgrade, so a kind this build does
			// not know must be skipped rather than read as text - `one.text` of a pill is undefined.
			unknownSkipped: panel.includes(`return one.kind === 'text' ? one.text : '';`) && panel.includes(`} else if (one.kind === 'text') {`),
		}, { allFound: true, inOrder: true, unknownSkipped: true });
	});

	// The pill reads as its bare name and its range, never as a path: it sits in the middle of a
	// sentence. Which file it is travels beside the message, as it always has.
	test('what a pinned pill reads as, and what travels beside it', () => {
		const panel = read(PANEL);
		assert.deepStrictEqual({
			readsAsNameAndRange: panel.includes('return `${one.name || fileName(one.path)}:${lineRange(one.start, one.end)}`;'),
			folderReadsAsAFolder: panel.includes('return `${fileName(one.path)}/`;'),
			// A file pill carrying a resource is not a name to be searched for, so it leaves `named`
			// and travels as something pointed at - which is what makes a file in `dist`, or one with
			// a namesake in another root, work at all.
			searchedOnesOnly: panel.includes('!one.uri && !paths.includes(one.path)'),
			sentBesideTheMessage: panel.includes('named: files, pinned: pointedAt,'),
			backgroundToo: panel.includes('named: promptFiles(), pinned: promptPinned()'),
			drawnBackFromADraft: panel.includes(`} else if (one.kind === 'lines') {`) && panel.includes(`} else if (one.kind === 'folder') {`),
			// Its mark has to stay the first child, or the `icons` message replaces its name instead.
			markStaysFirst: panel.includes(`pill.append(kindMark(pill.dataset.name, one.icon));`),
		}, {
			readsAsNameAndRange: true, folderReadsAsAFolder: true, searchedOnesOnly: true,
			sentBesideTheMessage: true, backgroundToo: true, drawnBackFromADraft: true, markStaysFirst: true,
		});
	});

	/**
	 * `stage` runs the other way down the wire, so the sweep in `cliHandoff.test.ts` - which reads
	 * what the panel posts and checks the provider answers it - cannot see it. Checked here instead,
	 * both ends at once, the way the checkpoint messages are.
	 */
	test('the one message that writes into the composer is answered at the other end', () => {
		const panel = read(PANEL);
		const provider = read(PROVIDER);
		assert.deepStrictEqual({
			sent: provider.includes(`this.post({ type: 'stage', parts: parts.map(`),
			drawn: panel.includes(`case 'stage':`) && panel.includes('stagePinned(message.parts);'),
			// Queued rather than posted: `post` is a no-op with no view, and the panel being shut is
			// the ordinary case for this feature rather than the edge one.
			queued: provider.includes('this.staged.push(one)') && provider.includes(`executeCommand('nexusAi.chat.focus')`),
			// The view that said `ready`, not a flag saying one did - `dispose` runs on every hide.
			readyByIdentity: provider.includes('this.readyView !== this.view') && provider.includes('this.readyView = this.view;'),
			takenOffTheQueue: provider.includes('this.staged = [];'),
			// The same thing pointed at twice is one pill, at both ends.
			deduped: provider.includes('samePinned(already, one)') && panel.includes('samePointed(have, one)'),
			// One input path: the draft, the placeholder and the `@` list all hang off this event.
			throughTheOneInputPath: panel.includes(`prompt.dispatchEvent(new Event('input', { bubbles: true }));`),
			// The icon travels with the pill. `refreshIcons` runs when the icon font arrives and not
			// when a pill does, so a pill staged after that wore the letters of its extension for good.
			carriesItsIcon: provider.includes('icon: one.folder ? undefined : this.icons.of(one.path)')
				&& panel.includes('uri: one.uri, icon: one.icon }'),
		}, {
			sent: true, drawn: true, queued: true, readyByIdentity: true,
			takenOffTheQueue: true, deduped: true, throughTheOneInputPath: true, carriesItsIcon: true,
		});
	});

	// A retry replays the turn, and a retry that forgot these would quietly ask the same question
	// about the whole file, or about nothing at all - the bug `codebase` and `terminal` already had.
	test('what was pointed at is kept on the turn, sent to the gatherer, and replayed on a retry', () => {
		const provider = read(PROVIDER);
		assert.deepStrictEqual({
			taken: provider.includes('message.pinned ?? []'),
			keptOnTheTurn: provider.includes('...(pinned.length ? { pinned } : {}),'),
			gathered: provider.includes('fromTerminal, invoked?.args, pinned, { problems: fromProblems, docs: scopes.docs ? this.docs : undefined, git: fromGit?.text, web: '),
			replayedOnRetry: provider.includes('question.images, question, question.pinned ?? []);'),
			declaredOnTheTurn: read('extensions/nexus-ai/src/turn.ts').includes('pinned?: readonly Pinned[];'),
		}, { taken: true, keptOnTheTurn: true, gathered: true, replayedOnRetry: true, declaredOnTheTurn: true });
	});

	/**
	 * A task works in a worktree of its own, so the resource a pill carries points at a checkout the
	 * agent is not in. It gathers no context either - what the reader named becomes a sentence and
	 * the agent reads the files itself - so a label is the only shape that means anything there.
	 * Before this, everything but `named` was dropped on the way to a task without a word.
	 */
	test('a task is told what was pointed at, as a label rather than as a resource', () => {
		const provider = read(PROVIDER);
		const prompt = read('extensions/nexus-ai/src/pure/tasks/taskPrompt.ts');
		assert.deepStrictEqual({
			folded: provider.includes('ChatViewProvider.namedForTask(message.named ?? [], message.pinned)'),
			bothWays: (provider.match(/namedForTask\(message\.named \?\? \[\], message\.pinned\)/g) ?? []).length,
			explained: prompt.includes('`path:from-to` is those lines of that file') && prompt.includes('a name ending in `/` is a folder'),
		}, { folded: true, bothWays: 2, explained: true });
	});

	/**
	 * The rule the rest of this extension already follows, arriving at the surface that was missing
	 * it: a pill somebody placed on purpose that contributed nothing has to say so. "Did not fit" is
	 * the wrong sentence for a file that is not there any more, and somebody would act on it.
	 */
	test('something pointed at and not read is said out loud, apart from what did not fit', () => {
		const provider = read(PROVIDER);
		assert.deepStrictEqual({
			gathererReports: read('extensions/nexus-ai/src/contextGatherer.ts').includes('unread.push(pinnedLabel(one));'),
			keptOnTheTurn: provider.includes(`question.unread = [...(context?.unread ?? []), ...(fromGit?.why ? ['the changes'] : []), ...(fromWeb?.why ? ['the web'] : [])];`),
			sent: provider.includes('unread: question.unread });'),
			drawn: read(PANEL).includes('nothing was read from'),
			// Named and not spread: a field left out of the restore list is one that vanishes every
			// time the sidebar is hidden, with nothing on screen to say it was ever there.
			survivesAHide: read(PANEL).includes('unread: turn.unread,'),
			itsOwnLine: read('extensions/nexus-ai/media/main.css').includes('.context-unread {'),
		}, { gathererReports: true, keptOnTheTurn: true, sent: true, drawn: true, survivesAHide: true, itsOwnLine: true });
	});

	// The composer has refused to send without a model since it was written; this surface did not,
	// and on a fresh install "Explain This" drew a question and then an error from the backend.
	test('a question fired from a menu refuses without a model, as the composer does', () => {
		const provider = read(PROVIDER);
		const at = provider.indexOf('async ask(question: string');
		const body = provider.slice(at, provider.indexOf('\n\t}', at));
		assert.deepStrictEqual({
			asksTheListFirst: body.includes('await this.sendStatusAndModels();'),
			refuses: body.includes('Choose a model in the Nexus AI panel first.') && body.includes('Install a model first.'),
			stillRefusesWhileStreaming: body.includes('Nexus AI is still answering.'),
		}, { asksTheListFirst: true, refuses: true, stillRefusesWhileStreaming: true });
	});

	/**
	 * The filter that keeps a pinned range from dragging its own file in must not eat a path the
	 * reader picked off the `@` list. Pinning forty lines and then picking the whole file is two
	 * deliberate acts, and dropping the second was silent at both ends: the name never reached the
	 * parts, so it was in neither `included` nor `dropped`, while the pill sat in the box claiming
	 * the file had gone.
	 */
	test('a path picked from the @ list survives a pinned range of the same file', () => {
		const gatherer = read('extensions/nexus-ai/src/contextGatherer.ts');
		assert.deepStrictEqual({
			exempt: gatherer.includes('chosen.has(one) || !coversName(pinned, one)'),
			// One normalisation rule, shared with the function whose output is being filtered, or the
			// two disagree about `./src/a.ts` and the exemption silently stops matching.
			oneRule: gatherer.includes('new Set((picked ?? []).map(normalName))')
				&& read('extensions/nexus-ai/src/pure/mentions.ts').includes('export function normalName('),
			// And the names keep one share between them, as they always had: dividing by them too would
			// have narrowed a path that has nothing to do with this feature.
			namesKeepTheirShare: gatherer.includes('pinned.length + (names.length ? 1 : 0)'),
		}, { exempt: true, oneRule: true, namesKeepTheirShare: true });
	});

	// A folder is one part and the numbers in it are the folder's own; both halves were wrong once.
	// The listing is fitted to the budget rather than allowed to overrun it, because the assembler
	// drops an oversized part whole - so a folder that overran came back as nothing at all.
	test('a folder is counted before it is capped, and fitted before it is sent', () => {
		const gatherer = read('extensions/nexus-ai/src/contextGatherer.ts');
		assert.deepStrictEqual({
			countedFirst: gatherer.includes('chooseFolderFiles([...where.keys()], Number.MAX_SAFE_INTEGER)')
				&& gatherer.includes('describeFolder(label, chosen, read, budget, worth.length)'),
			fitted: read('extensions/nexus-ai/src/pure/context.ts').includes('const room = Math.max(head.length, budget - MOST_FOLDER_NOTE);'),
		}, { countedFirst: true, fitted: true });
	});

	/**
	 * Measured in a running window, not reasoned about: Ctrl+L with nothing selected pins the file
	 * that is open, and the editor went on offering the same file as the part it always offers - so
	 * the commonest press of this key sent the whole file twice and the trail named it twice. Two
	 * flags rather than one, because "a selection means do not send the whole file" has to go on
	 * holding when the selection itself is dropped for being pinned already.
	 */
	test('what the editor offers is not sent twice where somebody pointed at it', () => {
		const gatherer = read('extensions/nexus-ai/src/contextGatherer.ts');
		assert.deepStrictEqual({
			sameFile: gatherer.includes(`pinned?.some(one => !one.folder && !one.symbol && one.start === undefined && one.uri === here)`),
			sameLines: gatherer.includes('one.start === lines.start && one.end === lines.end'),
			selectionStillBlocksTheWholeFile: gatherer.includes(`const sendsFile = editor !== undefined && !hasSelection && asked('file') && !pinnedWhole;`),
			// The same for a sentence naming the open file: with a remote model's budget there was room
			// for both copies, and both went. The name gives way, since the editor's copy gets the room.
			namedOnce: gatherer.includes('seen.has(relative) || uri.toString() === opened')
				&& gatherer.includes('MENTION_SHARE), sendsFile ? here : undefined)'),
			// One answer to what a selection covers, shared with the command that pins it, or the two
			// would disagree on exactly the selections the trim exists for.
			oneTrim: gatherer.includes('linesOfSelection(selection.start.line, selection.end.line, selection.end.character)')
				&& read('extensions/nexus-ai/src/addToChat.ts').includes('...linesOfSelection(selection.start.line, selection.end.line, selection.end.character)'),
		}, { sameFile: true, sameLines: true, selectionStillBlocksTheWholeFile: true, namedOnce: true, oneTrim: true });
	});

	// An editor is not always a file: the commit box, the debug inputs and a provider's side of a
	// diff are all `editorTextFocus`, and none of them can be opened again later.
	test('only what can be read back later is staged, and the rest says why', () => {
		const source = read('extensions/nexus-ai/src/addToChat.ts');
		assert.deepStrictEqual({
			guarded: source.includes(`export const READABLE: ReadonlySet<string> = new Set(['file', 'vscode-remote', 'untitled', 'vscode-userdata', 'vscode-notebook-cell']);`),
			saidOutLoud: source.includes('Nexus AI cannot read this editor back later'),
			// Fifty pills is not a message, and fifty files is several times the budget.
			capped: source.includes('const MOST_AT_ONCE = 10;') && source.includes('wanted.length > taking.length'),
			// The explorer calls a command as `(uri, uris)`, and neither is guaranteed.
			multiSelect: source.includes('export function resourcesFrom(target: unknown, targets: unknown, editor?: vscode.TextEditor)'),
			fallsBackToTheLastEditor: read(PROVIDER).includes('return vscode.window.activeTextEditor ?? this.lastEditor;'),
		}, { guarded: true, saidOutLoud: true, capped: true, multiSelect: true, fallsBackToTheLastEditor: true });
	});
});
