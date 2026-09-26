/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';

// The orderings and the contracts the type checker cannot see.
//
// Three separate things are held here, and each of them has already been got wrong somewhere in
// this codebase's history. The *order* of two calls inside one function, which is the whole of the
// feature and looks like nothing at a glance. The *wire* between two compilations - the workbench
// and the extension - where a renamed field is not a type error but a button that quietly stops
// appearing. And the *upstream commands* this leans on, which are a fork's standing debt: they can
// disappear in a rebase, and the failure mode is a click that does nothing at all.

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

const CORE_WINDOW = 'src/vs/workbench/contrib/nexus/browser/sessionChanges.ts';
const CORE_CONTRIBUTION = 'src/vs/workbench/contrib/nexus/browser/nexus.contribution.ts';
const CORE_INLINE = 'src/vs/workbench/contrib/nexus/browser/inlineEditController.ts';
const WINDOW = 'extensions/nexus-ai/src/sessionWindow.ts';
const PROVIDER = 'extensions/nexus-ai/src/chatViewProvider.ts';
const PANEL = 'extensions/nexus-ai/media/main.js';

suite('Nexus AI - a copy is kept before the change, not after it', () => {

	// The single most important line ordering in the feature, and it looks like nothing: a copy
	// taken after the WorkspaceEdit is built is a copy of a decision already made, and a copy taken
	// after `applyEdit` is a copy of the change itself. Either way there is nothing to go back to,
	// and nothing anywhere says so.
	test('the file is copied before the change is built', () => {
		const source = read('extensions/nexus-ai/src/editService.ts');
		const apply = source.slice(source.indexOf('async apply('));
		assert.ok(
			apply.indexOf('checkpoints?.touch(') < apply.indexOf('new vscode.WorkspaceEdit()'),
			'the copy is taken after the change is built, so there is nothing to go back to');
	});

	// The other of the two places text reaches a file. `nexus.inlineEdit.propose` writes the
	// replacement straight into the buffer, so a copy taken after it is a copy of the proposal.
	test('the file is copied before a proposal is put in the buffer', () => {
		const source = read('extensions/nexus-ai/src/inlineReview.ts');
		const show = source.slice(source.indexOf('async show('));
		assert.ok(
			show.indexOf('checkpoints?.touch(') < show.indexOf(`'nexus.inlineEdit.propose'`),
			'the copy is taken after the proposal is in the buffer, so it is a copy of the change');
	});

	// One apply is one undo group is one Ctrl+Z for the whole turn - the workbench makes a fresh
	// UndoRedoGroup for every apply that names none, and cascades a single undo across every file in
	// it. Two applies are two groups, and the second undo then lands on files the first already put
	// back. Nothing in the type system can hold this.
	test('putting a turn back is exactly one call to applyEdit', () => {
		const source = read('extensions/nexus-ai/src/restoreService.ts');
		assert.strictEqual((source.match(/vscode\.workspace\.applyEdit\(/g) ?? []).length, 1);
	});

	// A proposal is settled by its own id, not by the file it is in: an answer that changes two
	// functions in one file opens two, and matching on the file settles whichever was held first.
	test('the editor reports which proposal settled, not which file', () => {
		assert.ok(read(CORE_INLINE).includes(`executeCommand('nexusAi.inlineEditSettled', id,`));
		assert.ok(read('extensions/nexus-ai/src/extension.ts').includes(`inline.settledInEditor(id, applied)`));
	});
});

suite('Nexus AI - the window that lists a conversation speaks to the editor', () => {

	// Drawn in the workbench, filled from the extension, and they are separate compilations.
	test('the state the extension sends is the state the workbench declares', () => {
		const core = read(CORE_WINDOW);
		const mine = read(WINDOW);
		assert.deepStrictEqual({
			file: fieldsOf(core, 'INexusSessionFile'),
			turn: fieldsOf(core, 'INexusSessionTurn'),
			state: fieldsOf(core, 'INexusSessionState'),
		}, {
			file: fieldsOf(mine, 'SessionFile'),
			turn: fieldsOf(mine, 'SessionTurn'),
			state: fieldsOf(mine, 'SessionState'),
		});
	});

	// Every button in the window is a command in the extension, and every command the window opens
	// with is one the workbench registers. Neither compilation checks the other.
	test('every command one side calls, the other side registers', () => {
		const calledByTheEditor = found(read(CORE_WINDOW), /'(nexusAi\.session\.[\w.]+)'/g);
		const registeredHere = found(read(WINDOW), /registerCommand\('(nexusAi\.session\.[\w.]+)'/g);
		const calledByTheExtension = found(read(WINDOW), /const \w+ = '(nexus\.sessionChanges\.[\w.]+)'/g);
		const registeredByTheEditor = found(read(CORE_CONTRIBUTION), /registerCommand\('(nexus\.sessionChanges\.[\w.]+)'/g);

		assert.deepStrictEqual([calledByTheEditor, calledByTheExtension], [registeredHere, registeredByTheEditor]);
	});

	// Every state the window can be drawn in has a rule saying what it looks like. A class with no
	// rule behind it is a state that exists and cannot be seen.
	test('every state the window draws is painted', () => {
		const style = read('src/vs/workbench/contrib/nexus/browser/media/sessionChanges.css');
		for (const state of ['partial', 'undone', 'stale']) {
			assert.ok(style.includes(`.nexus-session-turn.is-${state}`), `no rule for is-${state}`);
		}
	});
});

suite('Nexus AI - the change drawn in the file', () => {

	const CONTROLLER = 'src/vs/workbench/contrib/nexus/browser/inlineEditController.ts';

	// The lines that were replaced belong in the space the editor reserved for them, and the only
	// way to be sure of that is to let the editor place them: they are the view zone's own dom node.
	//
	// They were an overlay widget told where to go by onDomNodeTop, which is a report and can be
	// missed - and when it was, the deleted lines were printed over unrelated code several rows
	// down, or on top of the line that replaced them. Nothing in that band is clickable, so the one
	// thing an overlay buys - view-zone dom never receives clicks - was worth nothing there.
	test('the lines that were replaced are the zone, not an overlay over it', () => {
		const source = read(CONTROLLER);
		const zone = source.slice(source.indexOf('private addRemovedZone('), source.indexOf('private addToolbar('));
		assert.deepStrictEqual({
			placedByTheEditor: /domNode: node/.test(zone),
			noOverlay: !zone.includes('addOverlayWidget'),
			noReportedTop: !zone.includes('onDomNodeTop'),
		}, { placedByTheEditor: true, noOverlay: true, noReportedTop: true });
	});

	// Accept and Reject sit on the change or are not drawn. Clamping the top to zero left them at
	// the top edge of a viewport with nothing under them, offering to accept something out of sight.
	test('the toolbar is not pinned to an edge when its change is out of sight', () => {
		const source = read(CONTROLLER);
		const toolbar = source.slice(source.indexOf('private addToolbar('));
		assert.deepStrictEqual({
			clamped: /Math\.max\(0, top\)/.test(toolbar),
			hidden: /display = showing \? 'flex' : 'none'/.test(toolbar),
		}, { clamped: false, hidden: true });
	});
});

suite('Nexus AI - what the panel says about changes, and what it is told', () => {

	test('every message the panel sends is one the extension answers', () => {
		const panel = read(PANEL);
		const provider = read(PROVIDER);
		const sent = found(panel, /postMessage\(\{ type: '(acceptAll|rejectAll|openPending|undoPreview|undoDiff|restoreCheckpoint|openSessionWindow)'/g);
		// The bar's own two buttons go through one function, so the name is a variable at the call.
		const other = found(panel, /answerAll\('(acceptAll|rejectAll)'\)/g);
		for (const name of [...sent, ...other]) {
			assert.ok(provider.includes(`| { type: '${name}'`), `${name} is not in the FromPanel union`);
			assert.ok(provider.includes(`case '${name}':`), `${name} has no case in receive`);
		}
	});

	test('every message the extension sends about changes is one the panel draws', () => {
		const panel = read(PANEL);
		for (const name of ['checkpoint', 'pending', 'undoPreview', 'restored']) {
			assert.ok(read(PROVIDER).includes(`type: '${name}'`), `the extension never sends ${name}`);
			assert.ok(panel.includes(`case '${name}':`), `the panel never draws ${name}`);
		}
	});

	// `restore` copies the conversation field by field. A field left out of that list is one that
	// disappears every time the sidebar is hidden, with nothing on screen to say it ever existed.
	test('a rebuilt panel is given the checkpoints back', () => {
		const panel = read(PANEL);
		const restore = panel.slice(panel.indexOf(`case 'restore':`), panel.indexOf(`modes = message.modes`));
		// Every field on the list, not one of them. The comment above states an invariant and the
		// assertion used to check a single field, so the next field added to that copy - `images`
		// was - could have been left out with this test still green and every question's pictures
		// vanishing the moment the sidebar was hidden.
		for (const field of ['checkpoint', 'calls', 'edits', 'steps', 'attached', 'left', 'images', 'tests']) {
			assert.ok(restore.includes(`${field}: turn.${field}`), `restore does not copy ${field}`);
		}
	});

	// A class the panel puts on a row with no rule behind it is a state that cannot be seen.
	test('every state a row can be in is painted, and the git colours have a fallback', () => {
		const style = read('extensions/nexus-ai/media/main.css');
		for (const rule of ['.pending-file-mark.is-new', '.undo-file.is-held', '.question-foot .ghost[disabled]']) {
			assert.ok(style.includes(rule), `no rule for ${rule}`);
		}
		// Git's colours are contributed by the git extension, not registered in core: without a
		// fallback they paint nothing at all wherever git is turned off.
		for (const rule of [...style.matchAll(/var\(--vscode-gitDecoration-[\w-]+([^)]*)\)/g)]) {
			assert.ok(rule[1].includes(','), `a git colour with no fallback: ${rule[0]}`);
		}
	});

	// The panel's floor is 170px, and at that width the row under the composer is wider than the
	// panel. A flex item does not go below its own content unless it is told it may, so without
	// these three rules the choosers do not shrink - they overlap each other and the send button.
	test('the row under the composer can be made narrower than what is written on it', () => {
		const style = read('extensions/nexus-ai/media/main.css');
		const chooser = style.slice(style.indexOf('.chooser {'), style.indexOf('}', style.indexOf('.chooser {')));
		assert.deepStrictEqual({
			shrinkable: /#composer-row > \*\s*\{[^}]*min-width:\s*0/.test(style),
			clipped: chooser.includes('overflow: hidden'),
			// Every word on a chooser has somewhere to be cut.
			names: /\.chooser \.model-name,\s*\n\.chooser \.mode-name \{[^}]*text-overflow: ellipsis/.test(style),
		}, { shrinkable: true, clipped: true, names: true });
	});

	// A pill is an element and the composer's text inserter takes a string, so handing one to the
	// other writes `[object HTMLSpanElement]` into the sentence. That shipped; this is the guard.
	test('a pill is inserted as something drawn, never as text', () => {
		const panel = read(PANEL);
		const choose = panel.slice(panel.indexOf('function chooseFile('), panel.indexOf('function closeFiles('));
		// Both kinds of pill go in through the drawn path: a file, and the `@codebase` scope that
		// stands for the whole workspace. One line inserts whichever it is, so the check is on that
		// line rather than on a call spelled a particular way.
		const inserted = /insertDrawnAtCaret\(.*\);/.exec(choose)?.[0] ?? '';
		assert.deepStrictEqual({
			drawn: inserted.includes('mentionElement(') && inserted.includes('scopeElement('),
			// Nothing in there may hand a node to the text path.
			noNodes: !/insertAtCaret\((?!'|`|"| ')/.test(choose),
			twin: panel.includes('function insertDrawnAtCaret('),
		}, { drawn: true, noNodes: true, twin: true });
	});

	// Both buttons are switched off the moment either is pressed, because answering re-reads every
	// file named and two clicks in one round trip would run it twice. A bar drawn with them still
	// off is a bar that cannot be used again - which is what the second answer of a conversation
	// found, every time.
	test('the bar comes back live after it has been used', () => {
		const panel = read(PANEL);
		const draw = panel.slice(panel.indexOf('function drawPending('), panel.indexOf('function fileRow('));
		assert.ok(/disabled = false/.test(draw), 'drawPending never switches its buttons back on');
	});

	// Every button that carries a glyph reports an SVGElement as the target of a real click, and an
	// SVGElement is an Element and is not an HTMLElement. A delegated handler that narrows on
	// HTMLElement before calling closest() therefore throws away every click anybody would make -
	// and passes a programmatic click on the button itself, which is how it got past an end-to-end
	// run and shipped a dead undo.
	test('a delegated click is looked up from an Element, so a click on a glyph counts', () => {
		const panel = read(PANEL);
		assert.deepStrictEqual({
			narrowed: /instanceof HTMLElement \? \w+\.closest/.test(panel),
			delegated: (panel.match(/instanceof Element \? \w+\.closest/g) ?? []).length,
		}, { narrowed: false, delegated: 6 });
	});

	// The one thing the design harness cannot catch, because the CSP is not part of it.
	test('the bar and the dialog are declared in the markup, hidden, and carry no inline style', () => {
		const markup = read('extensions/nexus-ai/media/panel.html');
		assert.ok(/<div id="pending"[^>]*hidden/.test(markup));
		assert.ok(/<div id="undo-ask"[^>]*hidden/.test(markup));
		assert.ok(!markup.slice(markup.indexOf('id="pending"'), markup.indexOf('id="composer"')).includes('style="'));
	});

	// Every element the panel reaches for by id has to be in the markup it was loaded with. The
	// markup is written once by the extension and the script is read off disk every time a panel
	// opens, so a script that has moved on finds nothing and throws partway through drawing.
	test('every id the bar and the dialog reach for is in the markup', () => {
		const markup = read('extensions/nexus-ai/media/panel.html');
		// The picture ids are on this list for a sharper reason than the rest: `main.js` resolves
		// them at module scope and calls `attachButton.append(...)` at top level, so a missing one
		// is a TypeError as the script loads - not a panel that draws most of itself, but a blank one.
		// So are the plus and the send caret's menu, for the same reason: they are wired at top level.
		for (const id of ['pending', 'pending-files', 'pending-row', 'pending-mark', 'pending-said', 'pending-reject', 'pending-accept', 'pending-more', 'undo-ask', 'undo-card', 'undo-title', 'undo-said', 'undo-files', 'undo-cancel', 'undo-confirm', 'images', 'images-blind', 'attach', 'attach-input', 'add', 'add-menu', 'add-mention', 'add-scopes', 'add-tools-sep', 'send-menu', 'send-now', 'send-background']) {
			assert.ok(markup.includes(`id="${id}"`), `the panel reaches for #${id}, which is not in the markup`);
			assert.ok(read(PANEL).includes(`'${id}'`), `#${id} is in the markup and nothing reads it`);
		}
	});
});

suite('Nexus AI - what the review leans on upstream', () => {

	// This is the price of using the editor's own multi-file diff instead of drawing a fourth diff
	// renderer: four things upstream that a rebase could take away. Each of them fails silently -
	// a click that opens nothing, a toolbar with no buttons, a gutter with no Revert Block - so
	// each of them is named here.
	test('the command that opens a multi-file diff is still there', () => {
		assert.ok(read('src/vs/workbench/browser/parts/editor/editorCommands.ts').includes(`_workbench.openMultiDiffEditor`));
	});

	// There is one place to answer for a change and one to answer for an answer, and neither of them
	// is in the review. A tick over a file in the diff shipped and was taken back out: two places to
	// say yes are two places that can disagree, and that one also quietly took the file out of the
	// checkpoints, which is somebody's way back gone with no way to see it went.
	test('the review offers no way to answer for a file', () => {
		const manifest = read('extensions/nexus-ai/package.json');
		assert.deepStrictEqual({
			menus: Object.keys(JSON.parse(manifest).contributes.menus).sort(),
			perFile: /nexusAi\.changes\.(keep|undo)File/.test(manifest),
			// Listed exhaustively on purpose, so that a menu added anywhere has to be looked at here.
			// `terminal/context` is the two questions about a command that failed, which answer in the
			// panel and touch nothing in the review; `editor/context` and `explorer/context` are Add to
			// Chat, which puts a pill in the composer and sends nothing. The three `scm/` ones are the
			// reader's own changes - a commit message written into the box, a review asked in the
			// panel, a branch described - and none of them touches a checkpoint. None offers to keep or
			// undo a file, which is what this test is really about.
		}, { menus: ['commandPalette', 'editor/context', 'explorer/context', 'scm/historyItem/context', 'scm/inputBox', 'scm/title', 'terminal/context', 'view/title'], perFile: false });
	});

	// The headline of the whole review surface, and it is not ours: reverting one hunk from the
	// gutter works because the left-hand side is read-only and the right-hand side is the real file.
	test('the diff editor still offers to revert one block', () => {
		const source = read('src/vs/editor/browser/widget/diffEditor/diffEditor.contribution.ts');
		assert.ok(source.includes('RevertHunkOrSelection'));
		assert.ok(source.includes('DiffEditorHunkToolbar'));
	});

	test('every proposed API this leans on is one this build declares', () => {
		const manifest = JSON.parse(read('extensions/nexus-ai/package.json')) as { enabledApiProposals: string[] };
		for (const proposal of ['tabInputMultiDiff']) {
			assert.ok(manifest.enabledApiProposals.includes(proposal), `${proposal} is used but not enabled`);
			read(`src/vscode-dts/vscode.proposed.${proposal}.d.ts`);
		}
	});
});

suite('Nexus AI - every command about changes is declared and answered', () => {

	test('what the manifest contributes, the extension registers', () => {
		const manifest = read('extensions/nexus-ai/package.json');
		const entry = read('extensions/nexus-ai/src/extension.ts');
		for (const id of found(manifest, /"command": "(nexusAi\.changes\.[\w.]+)"/g)) {
			assert.ok(entry.includes(`registerCommand('${id}'`), `${id} is contributed but never registered`);
		}
	});

	test('the settings this reads are settings this declares', () => {
		const manifest = read('extensions/nexus-ai/package.json');
		const store = read('extensions/nexus-ai/src/checkpointStore.ts');
		for (const setting of found(store, /get<\w+>\('(checkpoints\.[\w.]+)'/g)) {
			assert.ok(manifest.includes(`"nexusAi.${setting}"`), `nexusAi.${setting} is read but not declared`);
		}
	});
});
