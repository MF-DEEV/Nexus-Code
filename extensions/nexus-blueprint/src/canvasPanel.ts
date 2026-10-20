/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The canvas beside the code.
//
// A webview panel rather than a custom editor, deliberately: a custom editor replaces the text editor
// for that tab, and the whole point here is that both views are open and live at once. Edits from the
// canvas go through applyEdit, so they land in the same undo stack as typing does.

import * as vscode from 'vscode';
import { BlueprintChangeDto, ChangeVerdictDto } from './api/nexusBlueprint';
import { ArrangeMode, arrangeNodes } from './pure/arrange';
import { findInBlueprint } from './pure/find';
import { BlueprintDiff, slideMsFor } from './pure/diff';
import { DiffSide } from './pure/diffModel';
import { describeDiffRefusal, diffTexts } from './pure/diffTexts';
import { reroutesFor, reroutesFrom, withRoute } from './pure/reroutes';
import { variablesOf } from './pure/variables';
import { simulateChanges } from './pure/simulate';
import { sourceNameOf } from './sourceName';
import { keysOf, lookUp, rebind, refuse } from './pure/changes';
import { blueprintsFromSource } from './pure/fromSource';
import { GROUPS_VERSION, Group, groupsFrom, prune } from './pure/groups';
import { blueprintKey, nodeKey, PLACES_VERSION, placesFrom } from './pure/identity';
import { HEADER_HEIGHT, layoutBlueprint, PIN_PADDING, PIN_ROW_HEIGHT } from './pure/layout';
import { Blueprint, checksumOf, isValueNode, SourceSpan } from './pure/model';
import { connectedIn, HEADER_FAMILIES, pinTypesOf } from './pure/palette';
import { DiffDrawing, DrawingContext, FromCanvas, FunctionEntry, parseFromCanvas, ReviewItem, ToCanvas } from './pure/protocol';
import { AvailableName, enclosingStatement, namesInScopeAt } from './pure/scope';
import { EXPRESSION_TEMPLATES, expand, expandReading, READING_TEMPLATES, STATEMENT_TEMPLATES, templateById, wrapById, WRAP_TEMPLATES } from './pure/templates';
import { applyEdits, planEdit, planRemovals, standingAlone, statementRun, TextEdit, whatBreaks } from './pure/toEdits';

/**
 * How many names the palette will offer at once. The editor's own completions run to hundreds at a
 * value position - every global there is - and a list nobody can read is a list nobody uses. The
 * ones this function made come first, so what is cut is always the least likely.
 */
const NAMES_OFFERED = 60;

/** The kinds worth offering as something to read. A keyword or a snippet is not a value. */
const WORTH_OFFERING: ReadonlySet<vscode.CompletionItemKind> = new Set([
	vscode.CompletionItemKind.Variable,
	vscode.CompletionItemKind.Constant,
	vscode.CompletionItemKind.Function,
	vscode.CompletionItemKind.Field,
	vscode.CompletionItemKind.Property,
	vscode.CompletionItemKind.Method,
	vscode.CompletionItemKind.Class,
	vscode.CompletionItemKind.Enum,
	vscode.CompletionItemKind.EnumMember,
]);

/** Once anyone has been shown the walkthrough, it stops opening itself. */
const TOUR_SEEN = 'nexusBlueprint.walkthroughSeen';

/** How long typing has to stop before the canvas reads the file again. */
const RENDER_DELAY_MS = 100;

/** Carries out whichever of a reviewed set the reader accepted, and says how each one went. */
export type ApplyChanges = (changes: readonly BlueprintChangeDto[]) => Promise<readonly ChangeVerdictDto[]>;

/** What a change is asking for, in a few words, for the list a person reads before saying yes. */
function summarise(change: BlueprintChangeDto): string {
	switch (change.op) {
		case 'setValue':
			return `set a value to ${change.text}`;
		case 'insertAfter':
			return `add ${change.text}`;
		case 'remove':
			return 'remove this statement';
		case 'replace':
			return `write it as ${change.text}`;
		case 'move':
			return 'move this statement';
		case 'setNote':
			return change.text.trim() === '' ? 'clear the comment' : `comment: ${change.text}`;
		case 'addElse':
			return 'give this branch an else';
		case 'wrap':
			return `put ${change.nodes.length === 1 ? 'this statement' : `these ${change.nodes.length} statements`} inside a ${change.kind === 'forEach' ? 'for each' : change.kind}`;
	}
}

export class CanvasPanel {
	private static open = new Map<string, CanvasPanel>();

	/**
	 * Puts a set of proposed changes on the canvas for the file, opening it if it is not up.
	 * Deliberately does not go looking for a function to draw: the canvas is already showing one,
	 * often somewhere the reader panned to, and moving it out from under them to say "here is a
	 * suggestion" throws away the thing they were looking at.
	 */
	static review(context: vscode.ExtensionContext, document: vscode.TextDocument, fn: string, verdicts: readonly ChangeVerdictDto[], label: string, apply: ApplyChanges): void {
		const existing = CanvasPanel.open.get(document.uri.toString());
		if (existing) {
			existing.bringForward();
			existing.showReview(fn, verdicts, label, apply);
			return;
		}
		CanvasPanel.show(context, document, document.positionAt(0));
		CanvasPanel.open.get(document.uri.toString())?.showReview(fn, verdicts, label, apply);
	}

	/**
	 * Puts a change to one function on the canvas as a difference between two drawings of it. Opens
	 * the canvas beside the code if it is not up, exactly as a review does.
	 */
	static showDiff(context: vscode.ExtensionContext, document: vscode.TextDocument, diff: BlueprintDiff,
		fn: string, label: string, id: string, settled: (accepted: boolean) => void): void {
		const existing = CanvasPanel.open.get(document.uri.toString());
		if (existing) {
			existing.bringForward();
			existing.showDifference(diff, fn, label, id, settled);
			return;
		}
		CanvasPanel.show(context, document, document.positionAt(0));
		CanvasPanel.open.get(document.uri.toString())?.showDifference(diff, fn, label, id, settled);
	}

	/**
	 * Takes down a difference somebody else has already answered for, and nothing else. Silent for an
	 * id no canvas is showing, which is what lets a caller call it without first finding out whether
	 * anything is up.
	 */
	static closeDiff(id: string, reason: string): void {
		for (const panel of CanvasPanel.open.values()) {
			if (panel.diff?.id === id) {
				panel.endDiff(reason);
			}
		}
	}

	static show(context: vscode.ExtensionContext, document: vscode.TextDocument, selection: vscode.Position): void {
		const key = document.uri.toString();
		const existing = CanvasPanel.open.get(key);
		if (existing) {
			existing.bringForward();
			existing.focusFunctionAt(selection);
			return;
		}

		const panel = vscode.window.createWebviewPanel(
			'nexusBlueprint.canvas',
			vscode.l10n.t('Blueprint: {0}', document.uri.path.split('/').pop() ?? ''),
			{ viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
			{
				enableScripts: true,
				retainContextWhenHidden: true,
				localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
			},
		);
		CanvasPanel.open.set(key, new CanvasPanel(context, panel, document, selection));
	}

	private readonly disposables: vscode.Disposable[] = [];
	private active = 0;
	private blueprints: Blueprint[] = [];
	/** A set of proposals waiting on the reader, and what to do with the ones they accept. */
	private pending?: {
		verdicts: readonly ChangeVerdictDto[]; apply: ApplyChanges; fn: string; label: string;
		/**
		 * The reading the proposals were written against. Their node ids are ordinals of that reading,
		 * so once anything has been applied - or the file typed in - the same id names another node.
		 */
		base?: Blueprint;
	};
	/**
	 * A difference on screen, and the way back to whoever proposed the change it shows.
	 *
	 * `settled` is called only when somebody answers in the drawing. Closing the canvas, or the file
	 * moving under it, takes the drawing down and says nothing: this is a way of looking at a change,
	 * and looking away from one is not an answer to it. The proposal is still waiting wherever it was
	 * waiting before, which is the one place it was ever answerable.
	 */
	private diff?: { id: string; settled: (accepted: boolean) => void };
	/**
	 * The drawing that difference is made of, kept rather than posted and forgotten.
	 *
	 * A comparison asked for on a file whose canvas is not open opens one - and a webview that has
	 * only just been created is not listening yet, so the message went out before anything could
	 * hear it and the first drawing of the file landed on top of it. It has to be sent again once
	 * the canvas says it is ready, which is the same reason the AI panel replays its transcript: a
	 * webview is built and rebuilt underneath whatever is being shown in it.
	 */
	private drawn?: DiffDrawing;
	private diffCount = 0;

	private constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly panel: vscode.WebviewPanel,
		private known: vscode.TextDocument,
		selection: vscode.Position,
	) {
		this.panel.webview.html = this.html(context.extensionUri);

		this.disposables.push(this.panel.webview.onDidReceiveMessage(raw => this.receive(raw)));

		// The file is the only source of truth, so any change to it redraws the canvas - including
		// changes the canvas itself asked for, which is how it learns whether they landed.
		this.disposables.push(vscode.workspace.onDidChangeTextDocument(event => {
			if (event.document.uri.toString() !== this.document.uri.toString()) {
				return;
			}
			// A save reports itself as a change with nothing in it - the dirty flag flipped, and so does
			// the encoding being set. Neither is a reading that stopped being true, and taking a
			// comparison down for one means Ctrl+S throws away the drawing somebody was reading.
			if (event.contentChanges.length === 0) {
				return;
			}
			// A comparison is of two readings, and one of them has just stopped being true. Redrawing
			// underneath it would leave a bar offering to accept a change against a file that is no
			// longer the file it was worked out against.
			if (this.diff) {
				this.endDiff(vscode.l10n.t('The file changed, so this comparison is out of date.'));
				return;
			}
			this.renderSoon();
		}));

		this.disposables.push(vscode.window.onDidChangeTextEditorSelection(event => {
			if (event.textEditor.document.uri.toString() === this.document.uri.toString()) {
				this.followCursor(event.selections[0].active);
			}
		}));

		// Closing the file's tab and opening it again makes a new document; the old one stays readable
		// but frozen. Read off the new one at once, or the canvas would stop following the file.
		this.disposables.push(vscode.workspace.onDidOpenTextDocument(opened => {
			if (opened.uri.toString() === this.known.uri.toString() && opened !== this.known && !this.diff) {
				this.render();
			}
		}));

		// Errors and breakpoints are drawn on the nodes, and both change without the text changing.
		this.disposables.push(vscode.languages.onDidChangeDiagnostics(event => {
			if (event.uris.some(uri => uri.toString() === this.known.uri.toString()) && !this.diff) {
				this.renderSoon();
			}
		}));
		this.disposables.push(vscode.debug.onDidChangeBreakpoints(() => {
			if (!this.diff) {
				this.renderSoon();
			}
		}));

		this.disposables.push(this.panel.onDidDispose(() => this.dispose()));

		this.read();
		this.focusFunctionAt(selection);
	}

	/**
	 * Brings the canvas to the front of wherever it already lives. Never says which column: giving
	 * reveal() one moves the panel there, and "beside" is worked out from whatever is active - so
	 * revealing a canvas that is itself active walks it into the editor's own group and the split
	 * the reader arranged disappears.
	 */
	private bringForward(): void {
		this.panel.reveal(undefined, true);
	}

	/**
	 * The file as the editor holds it now. Looked up every time rather than kept: a document closed
	 * and opened again is a different object, and the one kept from before is frozen at whatever it
	 * said when it was closed - offsets worked out against it land on bytes that have since moved.
	 */
	private get document(): vscode.TextDocument {
		const uri = this.known.uri.toString();
		const live = vscode.workspace.textDocuments.find(candidate => candidate.uri.toString() === uri);
		if (live) {
			this.known = live;
		}
		return this.known;
	}

	private dispose(): void {
		clearTimeout(this.renderTimer);
		CanvasPanel.open.delete(this.document.uri.toString());
		for (const disposable of this.disposables.splice(0)) {
			disposable.dispose();
		}
	}

	private read(): void {
		this.blueprints = blueprintsFromSource(sourceNameOf(this.document), this.document.getText());
		this.active = Math.min(this.active, Math.max(0, this.blueprints.length - 1));
	}

	/**
	 * A redraw for a change to the file, put off until the typing stops. Reading the whole file again
	 * costs 300-400ms on the largest ones here, on the extension host every other extension shares,
	 * and doing it on every keystroke is what made typing beside an open canvas stutter.
	 */
	private renderSoon(): void {
		clearTimeout(this.renderTimer);
		this.renderTimer = setTimeout(() => {
			this.renderTimer = undefined;
			this.render();
		}, RENDER_DELAY_MS);
	}

	private renderTimer: ReturnType<typeof setTimeout> | undefined;

	private post(message: ToCanvas): void {
		void this.panel.webview.postMessage(message);
	}

	/**
	 * Draws the function the canvas is on.
	 *
	 * Refused outright while a comparison is up, and that guard is here rather than at the callers
	 * because there turned out to be five of them - picking another function, climbing out of a
	 * callback, drawing a ring, a review arriving for some other function, and the open command being
	 * run again on a canvas that is already up. Each one replaced the comparison with the ordinary
	 * drawing while this side went on holding it: the bar and the answer went off the screen, every
	 * gesture was refused for the sake of a comparison that was no longer visible, and the proposal
	 * waited for an answer that could no longer be given. An invariant that has to be remembered at
	 * five call sites is one that will be forgotten at the sixth.
	 */
	/**
	 * Draws a different function of this file, where there is one to draw and nothing in the way.
	 *
	 * Refusing only the drawing is not enough: the choice outlives the refusal, so a message asking
	 * for another function while a comparison was up left the canvas showing the comparison and then,
	 * the moment it ended, drawing a function nobody had asked for. Which function is on screen is
	 * one decision and this is the one place it is made.
	 */
	private show(index: number): void {
		if (this.diff || index < 0 || index >= this.blueprints.length) {
			return;
		}
		this.active = index;
		this.render();
	}

	private render(): void {
		if (this.diff) {
			return;
		}
		this.read();
		const blueprint = this.blueprints[this.active];
		if (!blueprint) {
			this.post({ type: 'empty', reason: vscode.l10n.t('No function in this file can be drawn yet.') });
			return;
		}
		const functions: FunctionEntry[] = this.blueprints.map(entry => ({
			name: entry.name,
			startLine: entry.span.startLine,
			coverage: entry.coverage,
			anonymous: entry.anonymous,
		}));
		this.post({
			type: 'render',
			blueprint,
			layout: layoutBlueprint(blueprint),
			functions,
			active: this.active,
			trail: this.trail(),
			...this.contextFor(blueprint),
		});
		this.resolveFocus(blueprint);
	}

	/**
	 * The functions the one on screen is written inside, outermost first and ending with it. Read
	 * off the spans: a callback is written within the span of whatever it was handed to. A callback
	 * is nowhere in the picker, so without this there is nothing on screen saying where the reader
	 * ended up and no way back out of it.
	 */
	private trail(): number[] {
		const here = this.blueprints[this.active];
		if (!here) {
			return [];
		}
		return this.blueprints
			.map((entry, index) => ({ entry, index }))
			.filter(({ entry }) => entry.span.start <= here.span.start && here.span.end <= entry.span.end)
			.sort((left, right) => left.entry.span.start - right.entry.span.start
				|| right.entry.span.end - left.entry.span.end)
			.map(({ index }) => index);
	}

	/**
	 * The source of the statements picked out, on the system clipboard rather than in a buffer of
	 * this panel's own. The same statements can then be pasted into the text, and something copied
	 * from the text can be pasted here - which a private buffer would have made two clipboards that
	 * look like one.
	 */
	private async copy(nodes: readonly string[]): Promise<boolean> {
		const written = this.sourceOf(nodes);
		if (!written) {
			this.post({ type: 'refused', reason: vscode.l10n.t('Only statements can be copied; an expression is part of one.') });
			return false;
		}
		await vscode.env.clipboard.writeText(written.text);
		this.post({ type: 'copied', count: written.count });
		return true;
	}

	/**
	 * The source of the statements picked out, as one piece of code to write somewhere else. A
	 * statement inside another picked one is already in that one's source, and copied twice it would
	 * paste twice - which select-all, holding every node, always did. Each is written as though it
	 * started in column zero: its own lines keep their depth relative to it, and wherever it lands
	 * gives it that place's indentation instead of this one's on top.
	 */
	private sourceOf(nodes: readonly string[]): { text: string; count: number; last: string } | undefined {
		const blueprint = this.blueprints[this.active];
		if (!blueprint) {
			return undefined;
		}
		const text = this.document.getText();
		// Typed into in the moment before the redraw, the spans would cut the wrong bytes out.
		if (checksumOf(text) !== blueprint.checksum) {
			return undefined;
		}
		const statements = blueprint.nodes
			.filter(node => nodes.includes(node.id) && node.kind !== 'entry' && !isValueNode(node));
		const picked = statements
			.filter(node => !statements.some(other => other !== node && other.span.start <= node.span.start && node.span.end <= other.span.end))
			.sort((left, right) => left.span.start - right.span.start);
		if (!picked.length) {
			return undefined;
		}
		const lines = picked.map(node => {
			const indent = /^[ \t]*/.exec(text.slice(text.lastIndexOf('\n', node.span.start - 1) + 1, node.span.start))![0];
			return standingAlone(text.slice(node.span.start, node.span.end), indent, blueprint.fileName);
		});
		return { text: lines.join('\n'), count: picked.length, last: picked[picked.length - 1].id };
	}

	/** The statements written again after the last of them, as Unreal's Ctrl+D: the clipboard is not touched. */
	private async duplicate(nodes: readonly string[]): Promise<void> {
		const written = this.sourceOf(nodes);
		if (!written) {
			this.post({ type: 'refused', reason: vscode.l10n.t('Only statements can be duplicated; an expression is part of one.') });
			return;
		}
		await this.apply({ op: 'insertAfter', node: written.last, text: written.text });
	}

	/**
	 * The statement an offset in the file belongs to: the innermost one holding it, since an error in
	 * the condition of an `if` is about the `if` and one inside its body is about the line it is on.
	 */
	private statementAt(blueprint: Blueprint, offset: number): Blueprint['nodes'][number] | undefined {
		return blueprint.nodes
			.filter(node => node.kind !== 'entry' && !isValueNode(node) && node.span.start <= offset && offset <= node.span.end)
			.sort((left, right) => (left.span.end - left.span.start) - (right.span.end - right.span.start))[0];
	}

	/** The breakpoints set in this file, by the line they stop on, counted from zero. */
	private breakpointsHere(): vscode.SourceBreakpoint[] {
		const uri = this.document.uri.toString();
		return vscode.debug.breakpoints.filter((breakpoint): breakpoint is vscode.SourceBreakpoint =>
			breakpoint instanceof vscode.SourceBreakpoint && breakpoint.location.uri.toString() === uri);
	}

	private marksFor(blueprint: Blueprint): DrawingContext['marks'] {
		const marks: Record<string, { problem?: string; breakpoint?: boolean }> = {};
		const document = this.document;
		for (const diagnostic of vscode.languages.getDiagnostics(document.uri)) {
			if (diagnostic.severity !== vscode.DiagnosticSeverity.Error) {
				continue;
			}
			const offset = document.offsetAt(diagnostic.range.start);
			if (offset < blueprint.span.start || offset > blueprint.span.end) {
				continue;
			}
			const node = this.statementAt(blueprint, offset) ?? blueprint.nodes.find(candidate => candidate.kind === 'entry');
			if (node && !marks[node.id]?.problem) {
				marks[node.id] = { ...marks[node.id], problem: diagnostic.message };
			}
		}
		for (const breakpoint of this.breakpointsHere()) {
			if (!breakpoint.enabled) {
				continue;
			}
			const line = breakpoint.location.range.start.line + 1;
			// The first statement on that line, which is where a debugger stops on it.
			const node = blueprint.nodes
				.filter(candidate => candidate.kind !== 'entry' && !isValueNode(candidate) && candidate.span.startLine === line)
				.sort((left, right) => left.span.start - right.span.start)[0];
			if (node) {
				marks[node.id] = { ...marks[node.id], breakpoint: true };
			}
		}
		return marks;
	}

	/**
	 * F9, as in Unreal: a breakpoint on the line each statement starts on, or none where there is one.
	 * They are the editor's own breakpoints, so the gutter, the debugger and the canvas agree.
	 */
	private toggleBreakpoints(nodes: readonly string[]): void {
		const blueprint = this.blueprints[this.active];
		if (!blueprint) {
			return;
		}
		if (checksumOf(this.document.getText()) !== blueprint.checksum) {
			this.post({ type: 'refused', reason: vscode.l10n.t('The file changed since this drawing was made.') });
			return;
		}
		const lines = new Set(blueprint.nodes
			.filter(node => nodes.includes(node.id) && node.kind !== 'entry' && !isValueNode(node))
			.map(node => node.span.startLine - 1));
		if (!lines.size) {
			this.post({ type: 'refused', reason: vscode.l10n.t('A breakpoint stops on a statement; pick one out first.') });
			return;
		}
		const existing = this.breakpointsHere();
		const removing = existing.filter(breakpoint => lines.has(breakpoint.location.range.start.line));
		const adding = [...lines]
			.filter(line => !existing.some(breakpoint => breakpoint.location.range.start.line === line))
			.map(line => new vscode.SourceBreakpoint(new vscode.Location(this.document.uri, new vscode.Position(line, 0))));
		if (removing.length) {
			vscode.debug.removeBreakpoints(removing);
		}
		if (adding.length) {
			vscode.debug.addBreakpoints(adding);
		}
	}

	/**
	 * Unreal's Collapse to Function: the statements become a function of their own, called where they
	 * were. Working out what it takes and hands back is TypeScript's own refactoring - the one the
	 * lightbulb offers - asked about exactly the run's bytes, rather than a second guess at it here.
	 * Its edit is still held to the rule every edit from the canvas is: it has to leave the file
	 * loading. A method is preferred, as a Blueprint's function belongs to its class, then a function
	 * beside this one, then one inside it; TypeScript then opens the rename on the name it made up.
	 */
	private async collapse(nodes: readonly string[]): Promise<void> {
		const blueprint = this.blueprints[this.active];
		const document = this.document;
		const text = document.getText();
		if (!blueprint) {
			return;
		}
		const run = statementRun(blueprint, text, nodes);
		if (!run.ok) {
			this.post({ type: 'refused', reason: run.reason });
			return;
		}
		const range = new vscode.Range(document.positionAt(run.start), document.positionAt(run.end));
		let actions: vscode.CodeAction[] | undefined;
		try {
			actions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
				'vscode.executeCodeActionProvider', document.uri, range, vscode.CodeActionKind.RefactorExtract.append('function').value, 8);
		} catch {
			actions = undefined;
		}
		// Only actions that can be taken come back from the provider; a refusal says why where it can.
		const offered = (actions ?? []).filter(action => !action.disabled && action.edit);
		// By what the title starts with: "Extract to inner function in method 'total'" names a method too.
		const rank = (action: vscode.CodeAction) => /^Extract to method\b/i.test(action.title) ? 0
			: /\b(module|global) scope\b/i.test(action.title) ? 1 : 2;
		const chosen = offered.sort((left, right) => rank(left) - rank(right))[0];
		if (!chosen?.edit) {
			const why = (actions ?? []).find(action => action.disabled)?.disabled?.reason;
			this.post({ type: 'refused', reason: why ?? vscode.l10n.t('TypeScript cannot make a function of these statements.') });
			return;
		}
		const changes = chosen.edit.entries();
		if (!changes.length) {
			this.post({ type: 'refused', reason: vscode.l10n.t('TypeScript cannot make a function of these statements.') });
			return;
		}
		if (changes.length !== 1 || changes[0][0].toString() !== document.uri.toString()) {
			this.post({ type: 'refused', reason: vscode.l10n.t('Collapsing these would change other files too.') });
			return;
		}
		const planned = applyEdits(text, changes[0][1].map(change => ({
			start: document.offsetAt(change.range.start), end: document.offsetAt(change.range.end), newText: change.newText,
		})));
		const broken = planned.ok ? whatBreaks(text, planned.text, blueprint.fileName, 'collapsing these') : planned.reason;
		if (broken) {
			this.post({ type: 'refused', reason: broken });
			return;
		}
		if (!await vscode.workspace.applyEdit(chosen.edit)) {
			this.post({ type: 'refused', reason: vscode.l10n.t('The editor would not accept that change.') });
			return;
		}
		// The rename it ends with opens on whatever editor has the focus; the file's own one, not a
		// second copy of it beside the canvas.
		if (chosen.command) {
			const uri = document.uri.toString();
			const shown = vscode.window.visibleTextEditors.find(editor => editor.document.uri.toString() === uri);
			await vscode.window.showTextDocument(document, { viewColumn: shown?.viewColumn ?? vscode.ViewColumn.One, preserveFocus: false });
			await vscode.commands.executeCommand(chosen.command.command, ...(chosen.command.arguments ?? []));
		}
	}

	/**
	 * Takes back the last change to the file, in the editor's own history - where every edit the
	 * canvas made already is, one gesture to one step. Undo is a command of whatever has the focus,
	 * and here that is the canvas, which has no history of its own; so the file's editor is given the
	 * focus for the moment it takes, and the canvas takes it back.
	 */
	private async undo(redo: boolean): Promise<void> {
		const uri = this.document.uri.toString();
		const shown = vscode.window.visibleTextEditors.find(editor => editor.document.uri.toString() === uri);
		await vscode.window.showTextDocument(this.document, { viewColumn: shown?.viewColumn ?? vscode.ViewColumn.One, preserveFocus: false });
		await vscode.commands.executeCommand(redo ? 'redo' : 'undo');
		this.panel.reveal(undefined, false);
	}

	/** Whatever is on the clipboard, put after a statement - and refused if it does not belong there. */
	private async paste(after: string, pin?: string): Promise<void> {
		const written = (await vscode.env.clipboard.readText()).trim();
		if (!written) {
			this.post({ type: 'refused', reason: vscode.l10n.t('There is nothing on the clipboard.') });
			return;
		}
		await this.apply({ op: 'insertAfter', node: after, text: written, pin });
	}

	/** Opens the function a node stands for: the one written exactly where that node was read from. */
	private drill(nodeId: string): void {
		const blueprint = this.blueprints[this.active];
		const node = blueprint?.nodes.find(candidate => candidate.id === nodeId);
		if (!node) {
			return;
		}
		const index = this.blueprints.findIndex(candidate =>
			candidate !== blueprint && candidate.span.start === node.span.start && candidate.span.end === node.span.end);
		if (index < 0) {
			this.post({ type: 'refused', reason: vscode.l10n.t('That node is not a function of its own.') });
			return;
		}
		this.show(index);
	}

	private contextFor(blueprint: Blueprint): DrawingContext {
		const remembered = this.remembered();
		const places: Record<string, { x: number; y: number }> = {};
		for (const node of blueprint.nodes) {
			const at = remembered[nodeKey(blueprint, node)];
			if (at) {
				places[node.id] = at;
			}
		}

		return {
			families: HEADER_FAMILIES,
			metrics: { headerHeight: HEADER_HEIGHT, pinRowHeight: PIN_ROW_HEIGHT, pinPadding: PIN_PADDING },
			types: pinTypesOf(blueprint),
			connected: connectedIn(blueprint),
			keys: Object.fromEntries(blueprint.nodes.map(node => [node.id, nodeKey(blueprint, node)])),
			reroutes: reroutesFor(blueprint, reroutesFrom(this.context.workspaceState.get(this.reroutesKey()))),
			variables: variablesOf(blueprint, this.document.getText()),
			marks: this.marksFor(blueprint),
			places,
			showTour: !this.context.globalState.get(TOUR_SEEN, false),
			groups: this.groupsFor(blueprint),
			templates: { statements: STATEMENT_TEMPLATES, expressions: EXPRESSION_TEMPLATES, wraps: WRAP_TEMPLATES, readings: READING_TEMPLATES },
		};
	}

	/**
	 * Shows a set of proposals against one function. Nothing has touched the file at this point:
	 * each has already been put to the planner, so the list says up front which ones it would
	 * refuse and why, and the reader decides what actually happens.
	 */
	private showReview(fn: string, verdicts: readonly ChangeVerdictDto[], label: string, apply: ApplyChanges): void {
		const index = this.blueprints.findIndex(blueprint => blueprintKey(this.blueprints, blueprint) === fn);
		// Only redraw if the proposals are about some other function than the one on screen.
		if (index !== this.active) {
			this.show(index);
		}
		this.pending = { verdicts, apply, fn, label, base: lookUp(this.blueprints, fn) };
		this.post({ type: 'review', label, items: verdicts.map((verdict, at) => this.toItem(verdict, at)) });
	}

	/**
	 * Draws what the ticked proposals together would do to the function, before any of them is done.
	 *
	 * The list stays the place they are answered - it is the only thing that can say why one of them
	 * would be refused, and the only thing that can take one of them and leave the rest. This is the
	 * same set of changes seen as a picture, and saying yes to the picture says yes to that set.
	 */
	private reviewAsGraph(indexes: readonly number[]): void {
		const pending = this.pending;
		if (!pending) {
			return;
		}
		const wanted = indexes.filter(index => pending.verdicts[index]?.accepted);
		if (!wanted.length) {
			this.post({ type: 'refused', reason: vscode.l10n.t('Nothing is ticked, so there is no difference to draw.') });
			return;
		}
		const text = this.document.getText();
		const changes = this.reboundChanges(pending, wanted);
		if (changes.some(change => !change)) {
			this.post({ type: 'refused', reason: vscode.l10n.t('A statement one of these was written against is no longer there.') });
			return;
		}
		// Worked out through the same loop that would carry them out, so the drawing is of what would
		// really happen rather than of what each change would do on its own.
		const simulated = simulateChanges(sourceNameOf(this.document), text, pending.fn, changes as BlueprintChangeDto[]);
		const answer = diffTexts(sourceNameOf(this.document), text, simulated.text);
		if (!answer.ok) {
			this.post({ type: 'refused', reason: describeDiffRefusal(answer.reason) });
			return;
		}
		this.showDifference(answer.diff, answer.fn, pending.label, `review-${this.diffCount++}`,
			accepted => {
				if (accepted) {
					void this.applyReviewed(wanted);
				}
			});
	}

	private showDifference(diff: BlueprintDiff, fn: string, label: string, id: string, settled: (accepted: boolean) => void): void {
		// A second difference arriving over an unanswered one takes the first one down without
		// answering it, the way a second proposal does in the file. Its card is still waiting where
		// it was, which is the only place either of them was ever answerable.
		this.endDiff(vscode.l10n.t('Replaced by another change.'));
		this.diff = { id, settled };
		this.drawn = this.drawingOf(diff, fn, label);
		this.post({ type: 'diff', diff: this.drawn });
	}

	private drawingOf(diff: BlueprintDiff, fn: string, label: string): DiffDrawing {
		const drawn = (side: DiffSide) => {
			const blueprint = diff.states[side];
			return { blueprint, layout: layoutBlueprint(blueprint), connected: connectedIn(blueprint) };
		};
		const states = { before: drawn('before'), both: drawn('both'), after: drawn('after') };
		return {
			label,
			fn,
			states,
			nodes: diff.nodes,
			wires: diff.wires,
			counts: diff.counts,
			changes: diff.changes,
			families: HEADER_FAMILIES,
			// Worked out on the middle drawing, which holds every node, so one node has one colour in
			// all three states rather than changing colour as the reader switches between them.
			types: pinTypesOf(diff.states.both),
			metrics: { headerHeight: HEADER_HEIGHT, pinRowHeight: PIN_ROW_HEIGHT, pinPadding: PIN_PADDING },
			slideMs: slideMsFor(states.both.layout, states.after.layout),
			coverage: diff.states.after.coverage,
		};
	}

	private settleDiff(accepted: boolean): void {
		const diff = this.diff;
		if (!diff) {
			return;
		}
		// Cleared before the answer goes out. Whoever proposed the change may carry it out at once,
		// and that writes to the file, which brings the drawing down through onDidChangeTextDocument
		// - and finding a diff still here it would report a second answer for the same change.
		this.diff = undefined;
		this.drawn = undefined;
		this.post({ type: 'diffEnded', reason: accepted ? vscode.l10n.t('Accepted.') : vscode.l10n.t('Rejected.') });
		// And the file is drawn again - which is why the comparison is let go of first, since `render`
		// refuses while one is up. Saying no writes nothing, so nothing else would draw it: the
		// comparison would come down, the ordinary chrome would come back, and what it came back over
		// would still be a picture of two readings, offered as the file.
		this.drawPending();
		diff.settled(accepted);
	}

	/** Takes a difference down without answering it, saying why rather than simply vanishing. */
	private endDiff(reason: string): void {
		if (!this.diff) {
			return;
		}
		this.diff = undefined;
		this.drawn = undefined;
		this.post({ type: 'diffEnded', reason });
		this.drawPending();
	}

	/**
	 * Draws the file again, on the function whatever is waiting is about.
	 *
	 * A set of proposals can arrive while a comparison is up - for some other function, since the one
	 * on screen is the one being compared - and drawing that function is refused for as long as the
	 * comparison lasts. Left alone, the comparison ends and the canvas comes back on the function it
	 * was on, under a list describing a different one.
	 */
	private drawPending(): void {
		const waiting = this.pending
			? this.blueprints.findIndex(blueprint => blueprintKey(this.blueprints, blueprint) === this.pending!.fn)
			: -1;
		if (waiting >= 0 && waiting !== this.active) {
			this.show(waiting);
			return;
		}
		this.render();
	}

	private toItem(verdict: ChangeVerdictDto, index: number, done?: 'applied' | 'refused'): ReviewItem {
		return {
			index,
			// A wrap names a set rather than one node, so the canvas is pointed at the first of them -
			// which is where the block it writes begins.
			node: verdict.change.op === 'wrap' ? verdict.change.nodes[0] : verdict.change.node,
			summary: summarise(verdict.change),
			accepted: verdict.accepted,
			reason: verdict.reason,
			before: verdict.before,
			after: verdict.after,
			done,
		};
	}

	/**
	 * Hands the function on screen to whoever can propose changes to it. The canvas does not know
	 * about models; it knows which function is drawn, which is the part the asker needs.
	 */
	private async ask(): Promise<void> {
		const blueprint = this.blueprints[this.active];
		if (!blueprint) {
			return;
		}
		try {
			await vscode.commands.executeCommand('nexusAi.changeFunction', {
				uri: this.document.uri.toString(),
				fn: blueprintKey(this.blueprints, blueprint),
			});
		} catch {
			this.post({ type: 'refused', reason: vscode.l10n.t('Nexus AI is not available.') });
		}
	}

	private async applyReviewed(indexes: readonly number[]): Promise<void> {
		const pending = this.pending;
		if (!pending) {
			return;
		}
		const wanted = indexes.filter(index => pending.verdicts[index]?.accepted);
		const changes = this.reboundChanges(pending, wanted);
		const kept = wanted.filter((_, at) => !!changes[at]);
		const results = await pending.apply(changes.filter((change): change is BlueprintChangeDto => !!change));
		const outcome = new Map<number, ChangeVerdictDto>(kept.map((index, at) => [index, results[at]]));
		wanted.forEach((index, at) => {
			if (!changes[at]) {
				outcome.set(index, refuse(pending.verdicts[index].change, 'the statement it was written against is no longer there'));
			}
		});
		this.post({
			type: 'reviewed',
			items: pending.verdicts.map((verdict, index) => {
				const result = outcome.get(index);
				return this.toItem(result ?? verdict, index, result ? (result.accepted ? 'applied' : 'refused') : undefined);
			}),
		});
	}

	/**
	 * The proposals as ids of the file as it reads now. Written against the reading they were
	 * reviewed on, and found again by structure: the first one applied renumbers every node after
	 * it, and an Apply pressed a second time would otherwise land on whatever now holds the ordinal.
	 */
	private reboundChanges(pending: NonNullable<CanvasPanel['pending']>, indexes: readonly number[]): (BlueprintChangeDto | undefined)[] {
		this.read();
		const now = lookUp(this.blueprints, pending.fn);
		return indexes.map(index => {
			const change = pending.verdicts[index].change;
			if (!pending.base) {
				return change;
			}
			return now ? rebind(now, change, keysOf(pending.base, change)) : undefined;
		});
	}

	/**
	 * The rings drawn round this function's nodes, as ids for the reading on screen. Kept by node
	 * key rather than by id, like the positions, so an edit that renumbers every node leaves them
	 * where they were; and a ring left holding fewer than two nodes is dropped rather than kept as
	 * a ring round nothing.
	 */
	private groupsFor(blueprint: Blueprint): { title: string; members: string[] }[] {
		const byKey = new Map(blueprint.nodes.map(node => [nodeKey(blueprint, node), node.id]));
		return prune(groupsFrom(this.context.workspaceState.get(this.groupsKey())), new Set(byKey.keys()))
			.map(group => ({ title: group.title, members: group.members.map(key => byKey.get(key)!) }));
	}

	/** Writes one ring, or takes it away when it is given no nodes. */
	private keepGroup(at: number, title: string, nodes: readonly string[]): void {
		const blueprint = this.blueprints[this.active];
		if (!blueprint) {
			return;
		}
		const byId = new Map(blueprint.nodes.map(node => [node.id, nodeKey(blueprint, node)]));
		const stored = prune(groupsFrom(this.context.workspaceState.get(this.groupsKey())),
			new Set(blueprint.nodes.map(node => nodeKey(blueprint, node))));
		const written: Group[] = [...stored];
		const members = nodes.map(id => byId.get(id)).filter((key): key is string => !!key);
		if (at >= 0 && at < written.length) {
			if (members.length) {
				written[at] = { title, members };
			} else {
				written.splice(at, 1);
			}
		} else if (members.length > 1) {
			written.push({ title, members });
		}
		void this.context.workspaceState.update(this.groupsKey(), { version: GROUPS_VERSION, groups: written });
		this.render();
	}

	private groupsKey(): string {
		const blueprint = this.blueprints[this.active];
		const key = blueprint ? blueprintKey(this.blueprints, blueprint) : '';
		return `nexusBlueprint.groups:${this.document.uri.toString()}:${key}`;
	}

	private storageKey(): string {
		// Keyed by name and by which of that name it is. A file with five classes holds five
		// functions called `constructor`, and by name alone all five would share one set of
		// remembered positions - so moving a node in one would move it in the others.
		const blueprint = this.blueprints[this.active];
		const key = blueprint ? blueprintKey(this.blueprints, blueprint) : '';
		return `nexusBlueprint.places:${this.document.uri.toString()}:${key}`;
	}

	private reroutesKey(): string {
		return this.storageKey().replace('nexusBlueprint.places:', 'nexusBlueprint.reroutes:');
	}

	/** One wire's knots, kept by what its two ends are so an edit that renumbers the nodes keeps them. */
	private keepRoute(wireIndex: number, points: readonly { x: number; y: number }[]): void {
		const blueprint = this.blueprints[this.active];
		if (!blueprint || wireIndex < 0 || wireIndex >= blueprint.wires.length) {
			return;
		}
		const routes = withRoute(blueprint, reroutesFrom(this.context.workspaceState.get(this.reroutesKey())), wireIndex, points);
		void this.context.workspaceState.update(this.reroutesKey(), Object.keys(routes).length ? { version: PLACES_VERSION, wires: routes } : undefined);
	}

	private remembered(): Record<string, { x: number; y: number }> {
		return placesFrom(this.context.workspaceState.get(this.storageKey()));
	}

	private keepPlaces(places: Record<string, { x: number; y: number }>): void {
		void this.context.workspaceState.update(this.storageKey(), { version: PLACES_VERSION, places });
	}

	private remember(nodeId: string, x: number, y: number): void {
		const blueprint = this.blueprints[this.active];
		const node = blueprint?.nodes.find(candidate => candidate.id === nodeId);
		if (!blueprint || !node) {
			return;
		}
		this.keepPlaces({ ...this.remembered(), [nodeKey(blueprint, node)]: { x, y } });
	}

	/** Draws whichever function the cursor is inside, preferring the innermost. */
	private focusFunctionAt(position: vscode.Position): void {
		const offset = this.document.offsetAt(position);
		const index = this.innermostAt(offset);
		this.show(index >= 0 ? index : this.active);
	}

	private innermostAt(offset: number): number {
		let best = -1;
		for (let index = 0; index < this.blueprints.length; index++) {
			const span = this.blueprints[index].span;
			if (span.start <= offset && offset <= span.end) {
				if (best < 0 || span.end - span.start < this.blueprints[best].span.end - this.blueprints[best].span.start) {
					best = index;
				}
			}
		}
		return best;
	}

	private followCursor(position: vscode.Position): void {
		// A comparison is of two readings and the caret is in neither of them: the ids it would point
		// at belong to the file, and the drawing on screen is named after the union. Following it drew
		// the ordinary function over the comparison while the bar above stayed up, still offering to
		// accept a change nobody could see any more - which is the second place to answer that this
		// whole surface exists to avoid.
		if (this.diff) {
			return;
		}
		const offset = this.document.offsetAt(position);
		const index = this.innermostAt(offset);
		if (index >= 0 && index !== this.active) {
			this.show(index);
			return;
		}
		const blueprint = this.blueprints[this.active];
		const inside = blueprint?.nodes
			.filter(node => node.kind !== 'entry' && node.span.start <= offset && offset <= node.span.end)
			.sort((a, b) => (a.span.end - a.span.start) - (b.span.end - b.span.start))[0];
		this.post({ type: 'highlight', node: inside?.id });
	}

	/**
	 * The gestures that write to the file. While a difference is up they are all refused: the three
	 * drawings it is made of are laid out from spans this code made up, so an edit planned against
	 * one would replace whatever now happens to sit at those bytes. The canvas hides them anyway -
	 * this is the guard behind that, because a webview is a program and its messages are input.
	 *
	 * Asking for something to be *drawn* is not in here and must not be. It is a read, and it is the
	 * one thing a reader can still reach from a list that a comparison is covering.
	 */
	private static readonly WRITES: ReadonlySet<FromCanvas['type']> = new Set<FromCanvas['type']>([
		'edit', 'insertTemplate', 'insertReading', 'wrapPin', 'removeNodes', 'paste', 'applyChanges', 'arrange', 'place', 'rearrange',
		'cut', 'duplicate', 'undo', 'reroute', 'collapse',
		// A ring writes to workspace state and draws again. It is safe today only because a comparison
		// names its nodes `u1..` and a ring is kept under the file's own names, so nothing matches and
		// nothing is written - which is a coincidence of two id schemes rather than a rule.
		'group',
	]);

	private async receive(raw: unknown): Promise<void> {
		const message = parseFromCanvas(raw);
		if (!message) {
			return;
		}
		if (this.diff && CanvasPanel.WRITES.has(message.type)) {
			this.post({ type: 'refused', reason: vscode.l10n.t('Answer the change first - nothing here can be moved or edited while it is on screen.') });
			return;
		}
		switch (message.type) {
			case 'ready':
				this.render();
				// A comparison outlives the canvas being rebuilt under it. Sent after the drawing of
				// the file, because that is what takes the last one down.
				if (this.diff && this.drawn) {
					this.post({ type: 'diff', diff: this.drawn });
				}
				return;
			case 'diffSettle':
				this.settleDiff(message.accepted);
				return;
			case 'reviewAsGraph':
				this.reviewAsGraph(message.indexes);
				return;
			case 'pick':
				this.show(message.index);
				return;
			case 'reveal':
				this.reveal(message.node);
				return;
			case 'place':
				this.remember(message.node, message.x, message.y);
				return;
			case 'rearrange':
				void this.context.workspaceState.update(this.storageKey(), undefined);
				// Knots were placed among the boxes as they stood, and the boxes are about to move.
				void this.context.workspaceState.update(this.reroutesKey(), undefined);
				return;
			case 'reroute':
				this.keepRoute(message.wire, message.points);
				return;
			case 'tourDone':
				void this.context.globalState.update(TOUR_SEEN, true);
				return;
			case 'applyChanges':
				await this.applyReviewed(message.indexes);
				return;
			case 'ask':
				await this.ask();
				return;
			case 'insertTemplate':
				await this.insertTemplate(message.template, message.after, message.pin, message.before);
				return;
			case 'insertReading':
				await this.insertReading(message.template, message.node, message.pin);
				return;
			case 'askReadings':
				this.sendReadings(message.node, message.pin);
				return;
			case 'askPreviews':
				await this.sendPreviews(message.node, message.pin);
				return;
			case 'wrapPin':
				await this.wrapPin(message.template, message.node, message.pin);
				return;
			case 'group':
				this.keepGroup(message.at, message.title, message.nodes);
				return;
			case 'copy':
				await this.copy(message.nodes);
				return;
			case 'removeNodes':
				await this.removeNodes(message.nodes);
				return;
			case 'cut':
				if (await this.copy(message.nodes)) {
					await this.removeNodes(message.nodes);
				}
				return;
			case 'duplicate':
				await this.duplicate(message.nodes);
				return;
			case 'undo':
				await this.undo(message.redo);
				return;
			case 'toggleBreakpoint':
				this.toggleBreakpoints(message.nodes);
				return;
			case 'collapse':
				await this.collapse(message.nodes);
				return;
			case 'reviewDismissed':
				this.pending = undefined;
				return;
			case 'paste':
				await this.paste(message.after, message.pin);
				return;
			case 'drill':
				this.drill(message.node);
				return;
			case 'climb':
				this.show(message.index);
				return;
			case 'find':
				this.find(message.query);
				return;
			case 'arrange':
				this.arrange(message.mode, message.nodes);
				return;
			case 'edit':
				// A wrap writes a header holding a word nobody declared, so it goes the way the palette does
				// and the editor opens on that word the moment the drawing comes back.
				if (message.edit.op === 'wrap') {
					await this.applyTemplate(wrapById(message.edit.kind) ?? {}, message.edit);
					return;
				}
				await this.apply(message.edit);
				return;
		}
	}

	/**
	 * What each expression template would write on a pin. Worked out here because expanding a
	 * template needs the rule about bracketing, and a palette that showed one sum while writing
	 * another would be worse than one that showed nothing.
	 */
	private async sendPreviews(nodeId: string, pinId: string): Promise<void> {
		const blueprint = this.blueprints[this.active];
		const node = blueprint?.nodes.find(candidate => candidate.id === nodeId);
		const pin = node?.inputs.find(candidate => candidate.id === pinId);
		if (!blueprint || !node || !pin || typeof pin.text !== 'string') {
			return;
		}
		// Measured from the start of the statement, not of the value: inside `const size = ...` the
		// name `size` is not yet a thing that can be read, and offering it would offer a value that
		// does not exist until the line it is on has finished running.
		const statement = enclosingStatement(blueprint, node) ?? node;
		const offered = await this.namesAt(pin.span, namesInScopeAt(blueprint, this.document.getText(), statement.span.start));
		this.post({
			type: 'previews',
			node: nodeId,
			pin: pinId,
			names: offered,
			entries: EXPRESSION_TEMPLATES.map(template => ({
				id: template.id,
				label: template.label,
				kind: template.kind,
				preview: expand(template, pin.text),
			})),
		});
	}

	/** Puts a statement from the palette into the file, as its template writes it. */
	private async insertTemplate(id: string, after: string, pin?: string, before?: boolean): Promise<void> {
		const template = templateById(id);
		if (!template) {
			this.post({ type: 'refused', reason: vscode.l10n.t('That is not something the palette can add.') });
			return;
		}
		await this.applyTemplate(template, before
			? { op: 'insertBefore', node: after, text: expand(template) }
			: { op: 'insertAfter', node: after, text: expand(template), pin });
	}

	/**
	 * The rows of the palette for a name, worked out here because what a row writes depends on the
	 * names already taken and on whether this one can be assigned - the same answer insertReading
	 * gives, so a row never says one line and writes another.
	 */
	private sendReadings(nodeId: string, pinId: string): void {
		const reading = this.readingFor(nodeId, pinId);
		if (!reading) {
			return;
		}
		this.post({
			type: 'readings',
			node: nodeId,
			pin: pinId,
			entries: READING_TEMPLATES.filter(template => !template.assigns || reading.settable).map(template => ({
				id: template.id, label: template.label, kind: template.kind, preview: expandReading(template, reading.name, reading.taken),
			})),
		});
	}

	private readingFor(nodeId: string, pinId: string): { name: string; settable: boolean; taken: Set<string> } | undefined {
		const blueprint = this.blueprints[this.active];
		const pin = blueprint?.nodes.find(candidate => candidate.id === nodeId)?.outputs.find(candidate => candidate.id === pinId);
		if (!blueprint || !pin || pin.kind !== 'data' || !pin.name) {
			return undefined;
		}
		const variables = variablesOf(blueprint, this.document.getText());
		const taken = new Set(variables.map(variable => variable.name));
		taken.delete(pin.name);
		const settable = variables.some(variable => variable.node === nodeId && variable.pin === pinId && variable.settable);
		return { name: pin.name, settable, taken };
	}

	/**
	 * Writes something that reads a name, where the name can first be read: after the statement that
	 * introduces it, first in the body for a parameter, and inside the body for a loop's element or a
	 * catch's error, which exist nowhere else.
	 */
	private async insertReading(id: string, nodeId: string, pinId: string): Promise<void> {
		const template = READING_TEMPLATES.find(one => one.id === id);
		const node = this.blueprints[this.active]?.nodes.find(candidate => candidate.id === nodeId);
		const reading = this.readingFor(nodeId, pinId);
		if (!template || !node || !reading) {
			this.post({ type: 'refused', reason: vscode.l10n.t('That pin hands out no name to read.') });
			return;
		}
		if (template.assigns && !reading.settable) {
			this.post({ type: 'refused', reason: vscode.l10n.t('{0} is a const, so it cannot be given a new value.', reading.name) });
			return;
		}
		const inside = node.kind === 'loop' ? 'body' : node.kind === 'try' ? 'catch' : undefined;
		await this.applyTemplate(template, { op: 'insertAfter', node: nodeId, text: expandReading(template, reading.name, reading.taken), pin: inside });
	}

	/**
	 * Builds a template around what a pin already reads. The pin's own text is the starting point
	 * rather than its label, which is only as much of it as fitted in the box - wrapping the label
	 * would replace the expression with a shortened copy of itself.
	 */
	private async wrapPin(id: string, nodeId: string, pinId: string): Promise<void> {
		const template = templateById(id);
		const blueprint = this.blueprints[this.active];
		const node = blueprint?.nodes.find(candidate => candidate.id === nodeId);
		const pin = node?.inputs.find(candidate => candidate.id === pinId);
		if (!template || !pin || typeof pin.text !== 'string') {
			this.post({ type: 'refused', reason: vscode.l10n.t('There is nothing on that pin to build around.') });
			return;
		}
		await this.applyTemplate(template, { op: 'setPin', node: nodeId, pin: pinId, text: expand(template, pin.text) });
	}

	private find(query: string): void {
		const blueprint = this.blueprints[this.active];
		this.post({ type: 'found', query, hits: blueprint ? findInBlueprint(blueprint, query) : [] });
	}

	/**
	 * Tidying is done here rather than on the canvas because the answer has to be remembered, and
	 * what is remembered is keyed by the structure of the node rather than by the id it has today.
	 * The canvas is told where things ended up and moves them; nothing about the file changes.
	 */
	private arrange(mode: ArrangeMode, nodes: readonly string[]): void {
		const blueprint = this.blueprints[this.active];
		if (!blueprint) {
			return;
		}
		const layout = layoutBlueprint(blueprint);
		const remembered = this.remembered();
		const byId = new Map(blueprint.nodes.map(node => [node.id, node]));
		const boxes = layout.boxes.map(box => {
			const node = byId.get(box.id);
			const at = node ? remembered[nodeKey(blueprint, node)] : undefined;
			return { id: box.id, x: at?.x ?? box.x, y: at?.y ?? box.y, width: box.width, height: box.height };
		});

		const places = arrangeNodes({ boxes, pins: layout.pins, wires: blueprint.wires, selection: nodes, mode });
		if (Object.keys(places).length === 0) {
			return;
		}
		const next = { ...remembered };
		for (const [id, point] of Object.entries(places)) {
			const node = byId.get(id);
			if (node) {
				next[nodeKey(blueprint, node)] = point;
			}
		}
		this.keepPlaces(next);
		this.post({ type: 'placed', places });
	}

	private reveal(nodeId: string): void {
		const node = this.blueprints[this.active]?.nodes.find(candidate => candidate.id === nodeId);
		if (!node) {
			return;
		}
		const range = new vscode.Range(this.document.positionAt(node.span.start), this.document.positionAt(node.span.end));
		// Where the file is already open, so it is not opened a second time in another group.
		const uri = this.document.uri.toString();
		const shown = vscode.window.visibleTextEditors.find(editor => editor.document.uri.toString() === uri);
		void vscode.window.showTextDocument(this.document, { viewColumn: shown?.viewColumn ?? vscode.ViewColumn.One, preserveFocus: false, selection: range });
	}

	/**
	 * A placeholder just written into the file, and the bytes it was written among. Held until the
	 * next drawing arrives - the edit goes through applyEdit and the redraw comes back on the
	 * document's own change event, so there is no moment in between to point at anything.
	 */
	private pendingFocus: { readonly placeholder: string; readonly from: number; readonly to: number } | undefined;

	/**
	 * Takes several nodes out at once. Planned all together against one reading of the file rather
	 * than one at a time, so nothing goes stale between them and one undo takes the whole gesture
	 * back - see planRemovals for why the read-between-each version is both slower and wrong.
	 */
	private async removeNodes(nodes: readonly string[]): Promise<void> {
		const blueprint = this.blueprints[this.active];
		if (!blueprint) {
			return;
		}
		const text = this.document.getText();
		const plan = planRemovals(blueprint, text, nodes);
		if (!plan.ok) {
			this.post({ type: 'refused', reason: plan.reason });
			return;
		}
		if (!await this.write(plan.edits, text)) {
			return;
		}
		// A statement inside a branch that is going too was never going to survive, so saying so is
		// the difference between "that worked" and the reader counting what is left and wondering.
		if (plan.nested > 0) {
			this.post({
				type: 'notice',
				text: vscode.l10n.t('Removed {0}; {1} of them went with a branch that already took it.', plan.removed, plan.nested),
			});
		}
	}

	/** One workspace edit, so the whole gesture is a single undo step whatever it took to work out. */
	private async write(edits: readonly TextEdit[], planned: string): Promise<boolean> {
		// Offsets become positions against the document the edits were planned on, and only while it
		// still says what it said then. A file closed in the meantime is opened again to find out.
		let document = this.document;
		if (document.isClosed) {
			document = await vscode.workspace.openTextDocument(document.uri);
		}
		if (document.getText() !== planned) {
			this.post({ type: 'refused', reason: vscode.l10n.t('The file changed since this drawing was made.') });
			this.render();
			return false;
		}
		const workspaceEdit = new vscode.WorkspaceEdit();
		for (const change of edits) {
			workspaceEdit.replace(
				document.uri,
				new vscode.Range(document.positionAt(change.start), document.positionAt(change.end)),
				change.newText,
			);
		}
		if (await vscode.workspace.applyEdit(workspaceEdit)) {
			return true;
		}
		this.post({ type: 'refused', reason: vscode.l10n.t('The editor would not accept that change.') });
		return false;
	}
	private async apply(edit: Parameters<typeof planEdit>[2]): Promise<boolean> {
		const blueprint = this.blueprints[this.active];
		if (!blueprint) {
			return false;
		}
		const text = this.document.getText();
		const plan = planEdit(blueprint, text, edit);
		if (!plan.ok) {
			this.post({ type: 'refused', reason: plan.reason });
			return false;
		}

		// Applied as one workspace edit so the whole gesture is a single undo step, and so it goes
		// through the same path as typing rather than around it.
		if (!await this.write(plan.edits, text)) {
			return false;
		}
		// applyEdits is what the plan was checked against; if the document now disagrees with it the
		// file moved under us, and the redraw on the change event is what puts the canvas right.
		void applyEdits;
		return true;
	}

	/**
	 * What could be read at a pin. The graph's own names come first and always: they are the ones
	 * this function made, they are few, and they are right. Behind them come whatever the editor's
	 * own language features know at that point - imports, fields, anything typed - which is the one
	 * thing the drawing cannot work out for itself. Asked for rather than built here: the editor is
	 * already running a language server over this file and a second answer would only disagree.
	 */
	private async namesAt(span: SourceSpan | undefined, own: readonly AvailableName[]): Promise<AvailableName[]> {
		if (!span) {
			return [...own];
		}
		const seen = new Set(own.map(one => one.name));
		const found = [...own];
		try {
			const list = await vscode.commands.executeCommand<vscode.CompletionList>(
				'vscode.executeCompletionItemProvider', this.document.uri, this.document.positionAt(span.start));
			for (const item of list?.items ?? []) {
				if (found.length >= NAMES_OFFERED) {
					break;
				}
				const label = typeof item.label === 'string' ? item.label : item.label.label;
				if (!WORTH_OFFERING.has(item.kind ?? vscode.CompletionItemKind.Text) || seen.has(label) || !/^[A-Za-z_$][\w$]*$/.test(label)) {
					continue;
				}
				seen.add(label);
				found.push({ name: label, from: typeof item.detail === 'string' && item.detail ? item.detail : 'from the file' });
			}
		} catch {
			// No language features for this file, or none that answer. The graph's own names stand.
		}
		return found;
	}

	/**
	 * Writes a template and, where it left a word for the reader to replace, remembers where that
	 * word landed. Takes only the placeholder rather than a Template: a wrap is written as a header
	 * and a footer round statements that are already there, and has no pattern to speak of.
	 */
	private async applyTemplate(template: { readonly placeholder?: string }, edit: Parameters<typeof planEdit>[2]): Promise<void> {
		const blueprint = this.blueprints[this.active];
		const text = this.document.getText();
		const plan = blueprint ? planEdit(blueprint, text, edit) : undefined;
		if (template.placeholder && plan?.ok) {
			const from = Math.min(...plan.edits.map(one => one.start));
			const to = Math.max(...plan.edits.map(one => one.start + one.newText.length));
			this.pendingFocus = { placeholder: template.placeholder, from, to };
		}
		if (!await this.apply(edit)) {
			this.pendingFocus = undefined;
		}
	}

	/**
	 * Opens the editor on a placeholder the palette has just written. Found in the drawing that came
	 * back rather than remembered from the one that went in, because node ids are counted out as the
	 * function is read and the edit renamed every one of them.
	 */
	private resolveFocus(blueprint: Blueprint): void {
		const waiting = this.pendingFocus;
		if (!waiting) {
			return;
		}
		this.pendingFocus = undefined;
		const within = (span: { start: number; end: number } | undefined) =>
			!!span && span.start >= waiting.from && span.end <= waiting.to;

		for (const node of blueprint.nodes) {
			for (const pin of node.inputs) {
				if (pin.text === waiting.placeholder && within(pin.span)) {
					this.post({ type: 'focus', node: node.id, pin: pin.id });
					return;
				}
			}
			if (node.title === waiting.placeholder && within(node.titleSpan)) {
				this.post({ type: 'focus', node: node.id });
				return;
			}
		}
	}

	private html(extensionUri: vscode.Uri): string {
		const webview = this.panel.webview;
		const script = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'canvas.js'));
		const style = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'canvas.css'));
		// Animate UI's values and helpers, the same files in every webview in the product.
		const motionStyle = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'nexusMotion.css'));
		const motionScript = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'nexusMotion.js'));
		const nonce = nonceOf(this.document.uri.toString(), this.document.version);
		return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${motionStyle}" rel="stylesheet">
<link href="${style}" rel="stylesheet">
<title>Blueprint</title>
</head>
<body>
<header id="bar">
<select id="functions" aria-label="Function"></select>
<nav id="trail" aria-label="Enclosing functions"></nav>
<button id="ask" class="bar-button is-primary" title="Describe a change and see what it would do before it happens">Ask AI...</button>
<button id="rearrange" class="bar-button" title="Lay the function out again">Rearrange</button>
<button id="variables-toggle" class="bar-button" title="The names this function works with (V)">Variables</button>
<button id="help" class="bar-button" title="Show the walkthrough">?</button>
<span id="status"></span>
</header>
<header id="diff-bar">
<div id="diff-states" role="radiogroup" aria-label="Which drawing to show">
<button id="diff-before" class="diff-state" type="button" role="radio" aria-checked="false" title="The function as it is now">Before</button>
<button id="diff-both" class="diff-state" type="button" role="radio" aria-checked="true" title="Both at once, with every change marked">Both</button>
<button id="diff-after" class="diff-state" type="button" role="radio" aria-checked="false" title="The function as it would be">After</button>
</div>
<span id="diff-counts"></span>
<span id="diff-label"></span>
<span class="spacer"></span>
<button id="diff-reject" class="bar-button" type="button">Reject</button>
<button id="diff-accept" class="bar-button is-primary" type="button">Accept</button>
</header>
<div id="surface">
<div id="viewport"><svg id="wires" xmlns="http://www.w3.org/2000/svg"></svg><div id="nodes"></div></div>
<div id="marquee"></div>
</div>
<div id="empty"></div>
<div id="zoom">1:1</div>
<canvas id="minimap" width="380" height="260" title="The whole function. Click or drag to go there."></canvas>
<div id="hint"></div>
<aside id="find">
<header id="find-bar">
<input id="find-input" type="text" placeholder="Find in this function" aria-label="Find in this function" spellcheck="false">
<span id="find-count"></span>
<button id="find-prev" class="find-button" title="Previous match (Shift+Enter)">&#8593;</button>
<button id="find-next" class="find-button" title="Next match (Enter)">&#8595;</button>
<button id="find-close" class="find-button" title="Close (Escape)">&#10005;</button>
</header>
<ol id="find-list"></ol>
</aside>
<aside id="variables" aria-label="Variables">
<header id="variables-head"><span>Variables</span><button id="variables-close" class="find-button" title="Close (V)">&#10005;</button></header>
<ul id="variables-list"></ul>
</aside>
<nav id="menu"></nav>
<div id="palette" role="dialog" aria-label="Add a node">
<input id="palette-search" type="text" autocomplete="off" spellcheck="false" aria-label="Search nodes">
<ul id="palette-list" role="listbox"></ul>
</div>
<aside id="diff-changes">
<header id="diff-changes-head"><span id="diff-changes-title"></span><button id="diff-changes-fold" type="button" title="Hide the changes">-</button></header>
<ol id="diff-list"></ol>
</aside>
<aside id="review">
<header id="review-grip"><span id="review-badge">Proposed</span><span id="review-title"></span><button id="review-fold" title="Collapse">-</button></header>
<div id="review-list"></div>
<footer><button id="review-graph" class="bar-button" type="button" title="See what these would do to the graph, before any of them is done">Show as graph</button><span class="spacer"></span><button id="review-dismiss" class="bar-button">Dismiss</button><button id="review-apply" class="primary">Apply</button></footer>
</aside>
<div id="tour">
<div id="tour-veil"></div>
<div id="tour-spot"></div>
<section id="tour-card">
<div id="tour-step"></div>
<h2 id="tour-title"></h2>
<p id="tour-body"></p>
<div id="tour-dots"></div>
<div id="tour-buttons">
<button id="tour-skip">Skip</button>
<span class="spacer"></span>
<button id="tour-back">Back</button>
<button id="tour-next">Next</button>
</div>
</section>
</div>
<script nonce="${nonce}" src="${motionScript}"></script>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
	}
}

/** A per-panel nonce. Not a secret: it only has to differ from anything else the page might load. */
function nonceOf(uri: string, version: number): string {
	let hash = 5381;
	for (let index = 0; index < uri.length; index++) {
		hash = ((hash << 5) + hash + uri.charCodeAt(index)) >>> 0;
	}
	return `${hash.toString(36)}${version.toString(36)}`;
}



