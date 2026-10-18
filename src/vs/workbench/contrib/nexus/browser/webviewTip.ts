/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// NEXUS PATCH

import { $, addDisposableListener, EventType, getWindow, isHTMLElement } from '../../../../base/browser/dom.js';
import { HoverPosition } from '../../../../base/browser/ui/hover/hoverWidget.js';
import { Disposable, DisposableStore, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { CommandsRegistry } from '../../../../platform/commands/common/commands.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { ILayoutService } from '../../../../platform/layout/browser/layoutService.js';
import { IView } from '../../../common/views.js';
import { IViewsService } from '../../../services/views/common/viewsService.js';

/**
 * A tooltip a webview view asks for, beside the view rather than inside it.
 *
 * `top` and `bottom` are the row's edges in the webview's own coordinates, which start at the top
 * of the view's body: the webview is laid over exactly that element.
 */
export interface INexusWebviewTip {
	readonly view: string;
	readonly top: number;
	readonly bottom: number;
	readonly text: string;
}

/**
 * Draws a webview's tooltip in the workbench, on the far side of the view's edge.
 *
 * A webview paints inside its own frame and nowhere else, so a tooltip for a row of a menu that
 * fills the panel's width has nowhere to go but over the rows beside it - which are the ones the
 * reader is choosing between. The workbench has the whole window: the tip goes to the left of the
 * panel, over the editor, level with the row, as the workbench's own hover.
 */
export class NexusWebviewTip extends Disposable {

	private readonly shown = this._register(new MutableDisposable());

	constructor(
		@IHoverService private readonly hoverService: IHoverService,
		@IViewsService private readonly viewsService: IViewsService,
		@ILayoutService private readonly layoutService: ILayoutService,
	) {
		super();
	}

	/** True where the tip was drawn, false where the view is not on screen to draw it beside. */
	show(tip: INexusWebviewTip): boolean {
		this.shown.clear();
		const view = this.viewsService.getViewWithId<IView & { readonly element?: HTMLElement }>(tip.view);
		// The body the webview is laid over is private to the pane, and the pane's own element also
		// holds its header, so it is found by its class: the one place this reaches into a view.
		// eslint-disable-next-line no-restricted-syntax
		const body = view?.element?.getElementsByClassName('pane-body')[0];
		if (!isHTMLElement(body) || !body.isConnected || !tip.text) {
			return false;
		}
		const frame = body.getBoundingClientRect();
		// What the hover is placed against: the row's height, on the panel's own left edge, so the
		// hover opens out to the left of the panel rather than over the webview it came from.
		const anchor = $('.nexus-webview-tip-anchor');
		anchor.style.position = 'fixed';
		anchor.style.left = `${frame.left}px`;
		anchor.style.top = `${frame.top + tip.top}px`;
		anchor.style.width = '1px';
		anchor.style.height = `${Math.max(1, tip.bottom - tip.top)}px`;
		anchor.style.pointerEvents = 'none';
		anchor.style.visibility = 'hidden';
		this.layoutService.getContainer(getWindow(body)).appendChild(anchor);

		const hover = this.hoverService.showInstantHover({
			content: tip.text,
			target: { targetElements: [anchor] },
			position: { hoverPosition: HoverPosition.LEFT },
			appearance: { showPointer: true, compact: true },
			additionalClasses: ['nexus-webview-tip'],
		}, false);
		const store = new DisposableStore();
		store.add(toDisposable(() => {
			hover?.dispose();
			anchor.remove();
		}));
		// The pointer over the webview sends this document nothing, so a move here means it has left
		// the panel - which the webview does not always hear when the pointer goes out fast.
		store.add(addDisposableListener(getWindow(body).document, EventType.MOUSE_MOVE, () => this.hide()));
		this.shown.value = store;
		return !!hover;
	}

	hide(): void {
		this.shown.clear();
	}
}

let tips: NexusWebviewTip | undefined;

CommandsRegistry.registerCommand('nexus.webviewTip.show', (accessor, tip: INexusWebviewTip) => {
	tips ??= accessor.get(IInstantiationService).createInstance(NexusWebviewTip);
	return tips.show(tip);
});

CommandsRegistry.registerCommand('nexus.webviewTip.hide', () => {
	tips?.hide();
});
