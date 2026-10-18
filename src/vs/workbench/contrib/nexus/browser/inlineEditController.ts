/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, append, clearNode } from '../../../../base/browser/dom.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable, DisposableStore, IDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { leaveWithExit, menuExit } from '../../../../base/browser/ui/nexusMotion/nexusMotion.js';
import { Range } from '../../../../editor/common/core/range.js';
import { ICodeEditor, IOverlayWidget, IViewZone } from '../../../../editor/browser/editorBrowser.js';
import { IEditorContribution } from '../../../../editor/common/editorCommon.js';
import { EditorOption } from '../../../../editor/common/config/editorOptions.js';
import { ITextModel, TrackedRangeStickiness } from '../../../../editor/common/model.js';
import { ModelDecorationOptions } from '../../../../editor/common/model/textModel.js';
import { IContextKey, IContextKeyService, RawContextKey } from '../../../../platform/contextkey/common/contextkey.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { localize } from '../../../../nls.js';

// NEXUS PATCH

export const NEXUS_INLINE_EDIT_VISIBLE = new RawContextKey<boolean>('nexusInlineEditVisible', false);

/** A blank line still takes a line's height, and an empty element does not. */
const NOTHING = String.fromCharCode(160);

let zoneCounter = 0;

const ADDED = ModelDecorationOptions.register({
	description: 'nexus-inline-edit-added',
	className: 'nexus-inline-added',
	isWholeLine: true,
	marginClassName: 'nexus-inline-added-margin',
});

/**
 * NEXUS PATCH: where the change actually is, tracked by the document rather than remembered.
 *
 * A plain `Range` is a pair of numbers and stops being true the moment anybody types above it -
 * and there is a path that leaves a proposal on screen while the bar stops watching, which is
 * exactly when that happens. Reject would then write the original band a line too high, taking a
 * line of real code with it. A decoration is moved by the model itself on every edit, ours or
 * anybody's, so it is what the change *is* rather than where it started.
 */
const SPAN = ModelDecorationOptions.register({
	description: 'nexus-inline-edit-span',
	stickiness: TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
});

interface Pending {
	/** NEXUS PATCH: whoever asked for this proposal, so it can be told which one settled. */
	readonly id: string | undefined;
	readonly original: string;
	readonly originalLines: readonly string[];
	readonly store: DisposableStore;
	/**
	 * NEXUS PATCH: whether this proposal draws its own Accept and Reject.
	 *
	 * There are two places to answer for a change and no third. A proposal that arrived from the
	 * panel has no other place, so it draws the floating pair on the change. One the prompt bar
	 * asked for does: the bar is already sitting on the change with the question in it, and a
	 * second pair a few pixels away is the duplicate the panel's own header had to have taken back
	 * out.
	 */
	readonly toolbar: boolean;
	/** Whether it is on screen, so it is neither drawn twice nor left undrawn. */
	drawn: boolean;
	/**
	 * NEXUS PATCH: the document this is a change to.
	 *
	 * One editor shows many files over its life, and the range here is a range in *this* one. Left
	 * unchecked, Reject pressed after a tab switch writes the lines of one file over whatever
	 * happens to be at those line numbers in another.
	 */
	readonly model: ITextModel;
	/**
	 * NEXUS PATCH: watches for that document going away.
	 *
	 * Kept apart from `store`, which holds what is drawn and is emptied every time the reader looks
	 * at another file. A closed tab whose changes were discarded disposes the model, and without
	 * this the entry stayed in the map for the life of the editor with a card in the panel still
	 * offering a change to a file that no longer exists.
	 */
	readonly watch: IDisposable;
	/** NEXUS PATCH: the decoration on the document that says where the change is now. */
	spanId: string;
	/**
	 * NEXUS PATCH: where the change was when it was last written, as a fallback only.
	 *
	 * The truth is the tracked decoration; this is what is used before one exists and if the model
	 * ever loses it. Never trusted while there is a decoration to read.
	 */
	range: Range;
}

/** NEXUS PATCH: how a proposal is asked for, so a caller that draws its own chrome can say so. */
export interface ProposeOptions {
	readonly id?: string;
	readonly toolbar?: boolean;
}

/** NEXUS PATCH: what became of a proposal, for whoever is drawing something about it. */
export interface Settled {
	readonly id: string | undefined;
	readonly accepted: boolean;
}

export class NexusInlineEditController extends Disposable implements IEditorContribution {

	static readonly ID = 'nexus.inlineEdit';

	static get(editor: ICodeEditor): NexusInlineEditController | null {
		return editor.getContribution<NexusInlineEditController>(NexusInlineEditController.ID);
	}

	/**
	 * NEXUS PATCH: one proposal per document, not one per editor.
	 *
	 * An answer that changes two files opens two of these, and the panel shows each file in turn to
	 * put its proposal in - through the *same* editor, because a group has one. Held as a single
	 * field, the second one overwrote the first: its lines stayed taken out of a file nobody was
	 * looking at, its card waited for an answer that could no longer be given, and Accept pressed
	 * on it later reached whichever proposal happened to be in the field. Keyed by the document, it
	 * is drawn while that document is on screen and waits quietly while it is not.
	 */
	private readonly pending = new Map<ITextModel, Pending>();
	/** Which document the visuals currently belong to, since a model change does not say. */
	private showing: ITextModel | undefined;
	private readonly decorations;
	private readonly visible: IContextKey<boolean>;

	/** NEXUS PATCH: told what became of a proposal, for anything drawing chrome about it. */
	private readonly _onDidSettle = this._register(new Emitter<Settled>());
	readonly onDidSettle: Event<Settled> = this._onDidSettle.event;

	constructor(
		private readonly editor: ICodeEditor,
		@IContextKeyService contextKeyService: IContextKeyService,
		@ICommandService private readonly commandService: ICommandService,
	) {
		super();
		this.decorations = this.editor.createDecorationsCollection();
		this.showing = this.editor.getModel() ?? undefined;
		this.visible = NEXUS_INLINE_EDIT_VISIBLE.bindTo(contextKeyService);
		// NEXUS PATCH: the visuals follow the document, and only the visuals. What is drawn belongs
		// to the editor - decorations, a view zone, a toolbar placed by line number - so leaving them
		// up over another file offers Accept and Reject over somebody else's code at the same line
		// numbers. The proposal itself is untouched and is drawn again on the way back.
		this._register(this.editor.onDidChangeModel(() => {
			this.detach();
			this.showing = this.editor.getModel() ?? undefined;
			this.attach();
		}));
	}

	/** Whether the file on screen has a change waiting to be answered. */
	/**
	 * NEXUS PATCH: put back, never merely forgotten. Closing an editor group disposes the widget
	 * without ever changing its model - `_detachModel` fires no `onDidChangeModel` - so a proposal
	 * nobody answered would be left in a document that outlives this, with the reader's own lines
	 * gone from it and hot exit ready to write that to disk.
	 *
	 * Here rather than as a registered disposable, and before `super.dispose()`, because the store
	 * disposes in the order things were added and the settled emitter is a field initializer - so
	 * registered, this would fire into an emitter already dead.
	 */
	override dispose(): void {
		this.abandonEverything();
		super.dispose();
	}

	get hasPending(): boolean {
		return this.current() !== undefined;
	}

	/** NEXUS PATCH: where that change is now, for anything that has to read or point at it. */
	get pendingRange(): Range | undefined {
		const pending = this.current();
		return pending ? this.rangeOf(pending) : undefined;
	}

	/** The proposal in the file this editor is showing, where there is one. */
	private current(): Pending | undefined {
		const model = this.editor.getModel();
		return model ? this.pending.get(model) : undefined;
	}

	/**
	 * NEXUS PATCH: the change's span as the document has it.
	 *
	 * Read back rather than remembered, so an edit somebody else made in the meantime has already
	 * moved it. A remembered pair of line numbers stops being true the moment anybody types above
	 * the change, and Reject would then write the original band a line too high - taking a line of
	 * real code with it. The remembered range is the fallback for the one case a decoration cannot
	 * cover: the document itself has gone.
	 */
	private rangeOf(pending: Pending): Range {
		if (pending.model.isDisposed()) {
			return pending.range;
		}
		return pending.model.getDecorationRange(pending.spanId) ?? pending.range;
	}

	/** Where the change now ends, given where it starts and what was written into it. */
	private static spanOf(start: Range, text: string): Range {
		const lines = text.split('\n');
		const endLine = start.startLineNumber + lines.length - 1;
		const endColumn = lines.length === 1
			? start.startColumn + text.length
			: lines[lines.length - 1].length + 1;
		return new Range(start.startLineNumber, start.startColumn, endLine, endColumn);
	}

	/**
	 * Puts the change in the file and shows what it replaced. The new lines are the document's own
	 * text, so they are syntax-coloured, selectable and searchable; the lines they replaced sit in a
	 * zone above, which is how the editor shows a deletion everywhere else.
	 */
	propose(range: Range, replacement: string, id?: string, options?: ProposeOptions): void {
		if (!this.begin(range, { id, ...options })) {
			return;
		}
		this.write(replacement);
		this.settle();
	}

	/**
	 * NEXUS PATCH: the same proposal, made a piece at a time.
	 *
	 * The useful half of an answer is its first lines, and on a model running on this machine those
	 * arrive seconds before the last ones do. So the change is put in the file as it is written
	 * rather than after: `begin` takes what was there and empties the region, `write` replaces it
	 * with everything received so far, and `settle` draws the answer for it.
	 *
	 * Every one of those writes is an edit on the document, and they are deliberately not separated
	 * by an undo stop - the editor's own edit stack appends to the element it already has while one
	 * is open, so the whole of a streamed change is a single Ctrl+Z, exactly as one that arrived
	 * whole is. The stop is pushed once here, before the first of them, so that what the reader was
	 * typing beforehand stays a change of their own.
	 */
	begin(range: Range, options?: ProposeOptions): boolean {
		const model = this.editor.getModel();
		if (!model) {
			return false;
		}
		// A proposal already in *this* file that nobody answered is the reader's code taken out of
		// it, and starting another over the top would leave them no way back but a blind Ctrl+Z.
		// Only this file: one in another is somebody else's proposal, waiting its turn.
		const existing = this.pending.get(model);
		if (existing) {
			this.abandon(existing);
		}

		const original = model.getValueInRange(range);
		this.editor.pushUndoStop();
		this.editor.executeEdits('nexus.inlineEdit', [{ range, text: '' }]);

		// Exactly where the region was, collapsed - not the whole of its first line. A proposal from
		// the panel is a span `placeEdit` found, and for a deletion that span both starts and ends
		// mid-line; writing over the whole line instead took the line below it with it.
		const emptied = Range.fromPositions(range.getStartPosition());
		this.pending.set(model, {
			id: options?.id,
			watch: model.onWillDispose(() => this.dropped(model)),
			original,
			originalLines: original.split('\n'),
			store: new DisposableStore(),
			toolbar: options?.toolbar !== false,
			drawn: false,
			model,
			spanId: model.deltaDecorations([], [{ range: emptied, options: SPAN }])[0],
			range: emptied,
		});
		this.showing = model;
		// The lines that went, shown straight away: the region has already emptied, and a reader
		// watching an answer arrive where their code used to be needs to see where their code went.
		this.attach();
		this.editor.revealRangeInCenterIfOutsideViewport(emptied);
		return true;
	}

	/** Everything of the change received so far, in place of everything written before it. */
	write(replacement: string): void {
		const pending = this.current();
		if (!pending) {
			return;
		}
		const at = this.rangeOf(pending);
		this.editor.executeEdits('nexus.inlineEdit', [{ range: at, text: replacement }]);
		// Re-marked rather than left: replacing everything a decoration covers collapses it, so the
		// span has to be told where the change now reaches.
		pending.range = NexusInlineEditController.spanOf(at, replacement);
		pending.spanId = pending.model.deltaDecorations(
			[pending.spanId], [{ range: pending.range, options: SPAN }])[0];
		this.paint(pending.range);
		this.editor.revealRangeInCenterIfOutsideViewport(
			new Range(pending.range.endLineNumber, 1, pending.range.endLineNumber, 1));
	}

	/** Nothing more is coming. Draws the answer for it, where this proposal draws its own. */
	settle(): void {
		if (this.current()?.toolbar) {
			this.showToolbar();
		}
	}

	/**
	 * Draws Accept and Reject on the change whether or not it asked for them.
	 *
	 * For whoever was drawing its own and has stopped. A change left in somebody's buffer with
	 * nothing anywhere offering to accept or reject it is one they can only get rid of by undoing,
	 * and they have to work out that that is what they are looking at first.
	 */
	showToolbar(model?: ITextModel): void {
		const target = model ?? this.editor.getModel();
		const pending = target ? this.pending.get(target) : undefined;
		if (!pending || pending.drawn) {
			return;
		}
		pending.drawn = true;
		// Remembered on the proposal rather than drawn on the spot, because the file it is in may not
		// be the file on screen: the bar lets go of it as the reader navigates away, and what has to
		// survive that is the fact that nothing else is offering to answer it. `attach` draws it
		// again on the way back.
		if (this.editor.getModel() === target) {
			pending.store.add(this.addToolbar(pending));
		}
	}

	/** Keeps the change. */
	accept(): void {
		const pending = this.current();
		if (!pending) {
			return;
		}
		this.forget(pending);
		// Closes the element the change was written into, so what is typed next is a change of the
		// reader's own rather than more of this one.
		this.editor.pushUndoStop();
		this.report(pending.id, true);
	}

	/** Puts back what was there. */
	reject(): void {
		const pending = this.current();
		if (!pending) {
			return;
		}
		this.editor.executeEdits('nexus.inlineEdit', [{ range: this.rangeOf(pending), text: pending.original }]);
		this.forget(pending);
		this.editor.pushUndoStop();
		this.report(pending.id, false);
	}

	/**
	 * NEXUS PATCH: nobody is going to answer this one, so the file goes back as it was.
	 *
	 * Written through the document rather than the editor, which may be pointed somewhere else by
	 * now, and reported as not taken - so a card in the panel that was offering it stops offering,
	 * and the prompt bar comes down with it.
	 */
	private abandon(pending: Pending): void {
		if (!pending.model.isDisposed()) {
			pending.model.pushEditOperations(null, [{ range: this.rangeOf(pending), text: pending.original }], () => null);
		}
		this.forget(pending);
		this.report(pending.id, false);
	}

	/**
	 * The document holding a proposal has gone - a tab closed, its changes discarded. There is
	 * nothing to put back and nothing to put it back into, but whoever asked for it is still
	 * waiting, so it is reported as not taken.
	 */
	private dropped(model: ITextModel): void {
		const pending = this.pending.get(model);
		if (pending) {
			this.forget(pending);
			this.report(pending.id, false);
		}
	}

	private abandonEverything(): void {
		for (const pending of [...this.pending.values()]) {
			this.abandon(pending);
		}
	}

	/** Lets go of a proposal, whatever became of it, and takes down anything drawn for it. */
	private forget(pending: Pending): void {
		pending.watch.dispose();
		pending.store.dispose();
		if (!pending.model.isDisposed()) {
			pending.model.deltaDecorations([pending.spanId], []);
		}
		this.pending.delete(pending.model);
		if (this.showing === pending.model) {
			this.decorations.clear();
			this.visible.set(false);
		}
	}

	/** Takes down what is drawn for the document being left, and nothing else. */
	private detach(): void {
		if (this.showing) {
			this.pending.get(this.showing)?.store.clear();
		}
		this.decorations.clear();
	}

	/** Draws whatever the document now on screen has waiting, and nothing for any other. */
	private attach(): void {
		const pending = this.current();
		this.visible.set(pending !== undefined);
		if (!pending) {
			this.decorations.clear();
			return;
		}
		pending.store.clear();
		const span = this.rangeOf(pending);
		this.paint(span);
		if (pending.original.length > 0) {
			pending.store.add(this.addRemovedZone(pending, span.startLineNumber));
		}
		if (pending.drawn) {
			pending.store.add(this.addToolbar(pending));
		}
	}

	/** The lines the change now covers, coloured as an insertion. */
	private paint(span: Range): void {
		this.decorations.set([{
			range: new Range(span.startLineNumber, 1, span.endLineNumber, Number.MAX_SAFE_INTEGER),
			options: ADDED,
		}]);
	}

	/**
	 * Says so to whoever proposed it, so a card in the panel does not go on offering something that
	 * has already been decided in the file. Nothing registers this command unless the AI panel is
	 * installed, which is why it is allowed to fail.
	 *
	 * NEXUS PATCH: the proposal's own id rather than the file it is in. An answer that changes two
	 * functions in one file opens two of these, and naming the file settles whichever the other
	 * side happened to hold first.
	 */
	private report(id: string | undefined, accepted: boolean): void {
		// Fired whatever asked for the change, and before the extension is told: the prompt bar is
		// drawn over this editor and has to come down in the same frame the change settles in.
		this._onDidSettle.fire({ id, accepted });
		if (!id) {
			return;
		}
		this.commandService.executeCommand('nexusAi.inlineEditSettled', id, accepted).then(undefined, () => { });
	}

	/**
	 * The lines that went, in the space the editor reserves for them.
	 *
	 * NEXUS PATCH: drawn **in the view zone's own dom node**, not in an overlay positioned from
	 * `onDomNodeTop`. That is not a style preference. An overlay lives outside the scrolled content
	 * and has to be told where the zone is on every render; anything that moves the zone without a
	 * report - and there are such moments - leaves the deleted lines printed over unrelated code
	 * several rows away, which is exactly what shipped. A zone's own node is placed by the editor
	 * itself and cannot come apart from the space it reserved. Nothing in here is clickable, so the
	 * one thing an overlay would buy - view-zone dom never receives clicks - is worth nothing here;
	 * the toolbar below is the part that needs it, and it is still an overlay.
	 */
	private addRemovedZone(pending: Pending, startLine: number): IDisposable {
		const node = $('.nexus-inline-removed-host');
		// NEXUS PATCH: the file's own tab width. These are lines out of a document, written with the
		// tabs that document uses, and a browser's default tab stop is eight columns - so in a file
		// indented four, every removed line sat a level to the right of the line that replaced it,
		// which reads as the change having moved code it never touched.
		node.style.tabSize = String(this.editor.getModel()?.getOptions().tabSize ?? 4);
		const body = append(node, $('.nexus-inline-removed'));
		for (const line of pending.originalLines) {
			// textContent, never markup: this is a line out of somebody's file.
			append(body, $('.nexus-inline-removed-line', undefined, line.length > 0 ? line : NOTHING));
		}

		const store = new DisposableStore();
		const zone: IViewZone = {
			afterLineNumber: startLine - 1,
			heightInLines: pending.originalLines.length,
			domNode: node,
		};

		let zoneId: string | undefined;
		this.editor.changeViewZones(accessor => { zoneId = accessor.addZone(zone); });
		store.add(toDisposable(() => this.editor.changeViewZones(accessor => {
			if (zoneId) {
				accessor.removeZone(zoneId);
			}
		})));
		return store;
	}

	/** Accept and Reject, on the change, where the hand already is. */
	private addToolbar(pending: Pending): IDisposable {
		const store = new DisposableStore();
		const element = $('.nexus-inline-actions');
		element.style.position = 'absolute';

		const draw = () => {
			clearNode(element);
			const accept = append(element, $('button.nexus-inline-accept'));
			accept.textContent = localize('nexus.inlineEdit.accept', "Accept");
			append(accept, $('span.nexus-inline-key', undefined, 'Alt+Enter'));
			accept.onclick = () => this.accept();

			const reject = append(element, $('button.nexus-inline-reject'));
			reject.textContent = localize('nexus.inlineEdit.reject', "Reject");
			append(reject, $('span.nexus-inline-key', undefined, 'Shift+Alt+Backspace'));
			reject.onclick = () => this.reject();
		};
		draw();

		const id = `nexus.inlineEdit.actions.${zoneCounter++}`;
		const overlay: IOverlayWidget = { getId: () => id, getDomNode: () => element, getPosition: () => null };
		this.editor.addOverlayWidget(overlay);
		// Answered or replaced, it leaves as it came, back to 0.95 on a copy, while the bar itself is
		// gone at once.
		store.add(toDisposable(() => leaveWithExit(element, () => this.editor.removeOverlayWidget(overlay), copy => [menuExit(copy)])));

		// Pinned to the first line of the change and moved with it, rather than left where the
		// change happened to start when it arrived.
		const place = () => {
			const top = this.editor.getTopForLineNumber(this.rangeOf(pending).startLineNumber) - this.editor.getScrollTop();
			const info = this.editor.getLayoutInfo();
			const lineHeight = this.editor.getOption(EditorOption.lineHeight);
			// NEXUS PATCH: hidden when the change is off screen, never pinned to the top edge. It
			// used to clamp to zero, which put Accept and Reject at the top of a viewport with
			// nothing under them - a toolbar offering to accept something you cannot see.
			const showing = top > -lineHeight && top < info.height;
			element.style.display = showing ? 'flex' : 'none';
			element.style.top = `${top}px`;
			element.style.right = `${info.verticalScrollbarWidth + 14}px`;
		};
		store.add(this.editor.onDidScrollChange(place));
		store.add(this.editor.onDidLayoutChange(place));
		store.add(this.editor.onDidChangeModelContent(place));
		place();
		return store;
	}
}
