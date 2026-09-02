/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, append, clearNode } from '../../../../base/browser/dom.js';
import { Disposable, DisposableStore, IDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { Range } from '../../../../editor/common/core/range.js';
import { ICodeEditor, IOverlayWidget, IViewZone } from '../../../../editor/browser/editorBrowser.js';
import { IEditorContribution } from '../../../../editor/common/editorCommon.js';
import { EditorOption } from '../../../../editor/common/config/editorOptions.js';
import { IModelDeltaDecoration } from '../../../../editor/common/model.js';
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

interface Pending {
	/** NEXUS PATCH: whoever asked for this proposal, so it can be told which one settled. */
	readonly id: string | undefined;
	readonly original: string;
	readonly originalLines: readonly string[];
	readonly store: DisposableStore;
	range: Range;
}

export class NexusInlineEditController extends Disposable implements IEditorContribution {

	static readonly ID = 'nexus.inlineEdit';

	static get(editor: ICodeEditor): NexusInlineEditController | null {
		return editor.getContribution<NexusInlineEditController>(NexusInlineEditController.ID);
	}

	private pending: Pending | undefined;
	private readonly decorations;
	private readonly visible: IContextKey<boolean>;

	constructor(
		private readonly editor: ICodeEditor,
		@IContextKeyService contextKeyService: IContextKeyService,
		@ICommandService private readonly commandService: ICommandService,
	) {
		super();
		this.decorations = this.editor.createDecorationsCollection();
		this.visible = NEXUS_INLINE_EDIT_VISIBLE.bindTo(contextKeyService);
		this._register(toDisposable(() => this.clear()));
	}

	get hasPending(): boolean {
		return this.pending !== undefined;
	}

	/**
	 * Puts the change in the file and shows what it replaced. The new lines are the document's own
	 * text, so they are syntax-coloured, selectable and searchable; the lines they replaced sit in a
	 * zone above, which is how the editor shows a deletion everywhere else.
	 */
	propose(range: Range, replacement: string, id?: string): void {
		const model = this.editor.getModel();
		if (!model) {
			return;
		}
		this.clear();

		const original = model.getValueInRange(range);
		this.editor.executeEdits('nexus.inlineEdit', [{ range, text: replacement }]);

		const lines = replacement.split('\n');
		const changed = new Range(
			range.startLineNumber,
			1,
			range.startLineNumber + lines.length - 1,
			Number.MAX_SAFE_INTEGER);

		const store = new DisposableStore();
		this.pending = { id, original, originalLines: original.split('\n'), store, range: changed };
		this.paint();
		this.visible.set(true);
		this.editor.revealRangeInCenterIfOutsideViewport(changed);
	}

	/** Keeps the change. */
	accept(): void {
		const id = this.pending?.id;
		this.clear();
		this.report(id, true);
	}

	/** Puts back what was there. */
	reject(): void {
		const pending = this.pending;
		const model = this.editor.getModel();
		if (!pending || !model) {
			return;
		}
		this.editor.executeEdits('nexus.inlineEdit', [{ range: pending.range, text: pending.original }]);
		this.clear();
		this.report(pending.id, false);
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
		if (!id) {
			return;
		}
		this.commandService.executeCommand('nexusAi.inlineEditSettled', id, accepted).then(undefined, () => { });
	}

	private clear(): void {
		this.pending?.store.dispose();
		this.pending = undefined;
		this.decorations.clear();
		this.visible.set(false);
	}

	private paint(): void {
		const pending = this.pending;
		if (!pending) {
			return;
		}

		const added: IModelDeltaDecoration[] = [{ range: pending.range, options: ADDED }];
		this.decorations.set(added);

		// The lines that went, above the lines that arrived - the way a deletion is shown everywhere
		// else in this editor. Nothing is drawn at all where the change only added lines.
		if (pending.original.length > 0) {
			pending.store.add(this.addRemovedZone(pending));
		}
		pending.store.add(this.addToolbar(pending));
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
	private addRemovedZone(pending: Pending): IDisposable {
		const node = $('.nexus-inline-removed-host');
		const body = append(node, $('.nexus-inline-removed'));
		for (const line of pending.originalLines) {
			// textContent, never markup: this is a line out of somebody's file.
			append(body, $('.nexus-inline-removed-line', undefined, line.length > 0 ? line : NOTHING));
		}

		const store = new DisposableStore();
		const zone: IViewZone = {
			afterLineNumber: pending.range.startLineNumber - 1,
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
		store.add(toDisposable(() => this.editor.removeOverlayWidget(overlay)));

		// Pinned to the first line of the change and moved with it, rather than left where the
		// change happened to start when it arrived.
		const place = () => {
			const top = this.editor.getTopForLineNumber(pending.range.startLineNumber) - this.editor.getScrollTop();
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
