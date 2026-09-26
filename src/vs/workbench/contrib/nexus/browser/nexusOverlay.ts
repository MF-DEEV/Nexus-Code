/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// NEXUS PATCH

import { $, addDisposableListener, addStandardDisposableListener, EventType, getWindow, isHTMLElement } from '../../../../base/browser/dom.js';
import { IKeyboardEvent } from '../../../../base/browser/keyboardEvent.js';
import { removeWithExit, springAnimate } from '../../../../base/browser/ui/nexusMotion/nexusMotion.js';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { nexusMotion, nexusSprings } from '../../../../base/common/nexusMotion.js';
import { localize } from '../../../../nls.js';
import { ILayoutService } from '../../../../platform/layout/browser/layoutService.js';

/**
 * A window drawn over a dimmed workbench.
 *
 * The shell only: the ground, the box, the head with its title and close button, the focus trap and
 * the teardown. What goes in it is `fill`, and where Tab goes is `focusOrder` - which is a hook
 * rather than a fixed order because it is genuinely a decision each window makes about itself.
 *
 * It is drawn here rather than with `Dialog` because a dialog rebuilds the focus order from its own
 * inputs and buttons, which a grid of cards is not; and it is drawn in the workbench rather than in
 * an extension webview because a webview paints inside its own view and nowhere near the rest of
 * the window, so a window over the workbench is core's to draw or nobody's.
 */
export abstract class NexusOverlay extends Disposable {

	protected block: HTMLElement | undefined;
	protected box: HTMLElement | undefined;
	protected head: HTMLElement | undefined;
	protected body: HTMLElement | undefined;
	protected foot: HTMLElement | undefined;
	/** Everything registered while the window is up, and cleared the moment it goes. */
	protected readonly whileOpen = this._register(new DisposableStore());
	private returnFocusTo: HTMLElement | undefined;
	private closeButton: HTMLElement | undefined;

	constructor(
		private readonly title: string,
		@ILayoutService protected readonly layoutService: ILayoutService,
	) {
		super();
	}

	get isOpen(): boolean {
		return !!this.block;
	}

	/** What goes inside. Called once, with the body element to fill. */
	protected abstract fill(body: HTMLElement): void;

	/** Where Tab goes, in order. The close button is appended by the trap itself. */
	protected abstract focusOrder(): HTMLElement[];

	/** What to focus when the window opens. The box itself where a window says nothing. */
	protected firstFocus(): HTMLElement | undefined {
		return undefined;
	}

	/** Called after the window is torn down, for a subclass to drop what it was holding. */
	protected onHidden(): void { }

	protected open(): void {
		if (this.block) {
			this.firstFocus()?.focus();
			return;
		}
		const container = this.layoutService.activeContainer;
		const active = container.ownerDocument.activeElement;
		this.returnFocusTo = isHTMLElement(active) ? active : undefined;

		const block = this.block = container.appendChild($('.nexus-library-block'));
		const box = this.box = block.appendChild($('.nexus-library'));
		box.setAttribute('role', 'dialog');
		box.setAttribute('aria-modal', 'true');
		box.setAttribute('aria-label', this.title);
		box.tabIndex = -1;

		const head = this.head = box.appendChild($('.nexus-library-head'));
		const title = head.appendChild($('h2.nexus-library-title'));
		title.textContent = this.title;

		const close = this.closeButton = head.appendChild($('button.nexus-library-close.codicon.codicon-close'));
		close.title = localize('nexus.overlay.close', "Close");
		close.setAttribute('aria-label', localize('nexus.overlay.close', "Close"));

		this.body = box.appendChild($('.nexus-library-list'));
		this.foot = box.appendChild($('.nexus-library-foot'));

		this.fill(this.body);

		this.whileOpen.add(addDisposableListener(close, EventType.CLICK, () => this.hide()));
		// A click on the ground closes; a click that started inside and ended out here does not,
		// which is what `event.target === block` is for.
		this.whileOpen.add(addDisposableListener(block, EventType.MOUSE_DOWN, event => {
			if (event.target === block) {
				this.hide();
			}
		}));
		this.whileOpen.add(addStandardDisposableListener(box, EventType.KEY_DOWN, event => this.onKeyDown(event)));

		(this.firstFocus() ?? box).focus();
	}

	/**
	 * Escape closes, and Tab wraps rather than leaving.
	 *
	 * A window over a dimmed workbench that Tab can walk out of is a window the reader can act
	 * behind without seeing what they are acting on, so the ring closes here rather than trusting
	 * the browser's own order.
	 */
	private onKeyDown(event: IKeyboardEvent): void {
		if (event.equals(KeyCode.Escape)) {
			event.preventDefault();
			this.hide();
			return;
		}
		const forwards = event.equals(KeyCode.Tab);
		if (!forwards && !event.equals(KeyMod.Shift | KeyCode.Tab)) {
			return;
		}
		const box = this.box;
		if (!box) {
			return;
		}
		const focusable = [...this.focusOrder(), ...(this.closeButton ? [this.closeButton] : [])]
			.filter(one => one.isConnected && !one.hasAttribute('disabled'));
		if (focusable.length === 0) {
			return;
		}
		const active = box.ownerDocument.activeElement;
		const at = isHTMLElement(active) ? focusable.indexOf(active) : -1;
		const next = forwards
			? (at === focusable.length - 1 ? 0 : at + 1)
			: (at <= 0 ? focusable.length - 1 : at - 1);
		event.preventDefault();
		focusable[next].focus();
	}

	hide(): void {
		if (!this.block) {
			return;
		}
		// The copy first: what is torn down with the window, an indicator among it, goes too.
		removeOverlay(this.block);
		this.whileOpen.clear();
		this.block = undefined;
		this.box = undefined;
		this.head = undefined;
		this.body = undefined;
		this.foot = undefined;
		this.closeButton = undefined;
		this.onHidden();
		this.returnFocusTo?.focus();
		this.returnFocusTo = undefined;
	}

	/**
	 * Redraws, and does not let the focus fall out of the window.
	 *
	 * A redraw replaces the element the reader was on, and a removed element takes the focus with
	 * it - back to the document body, which is outside this window. From there Escape no longer
	 * closes it and Tab starts from nowhere, which is exactly what happened the first time a tool
	 * was switched off in the MCP window: the list redrew and the window stopped answering keys.
	 *
	 * The box carries tabindex="-1" so it can hold the focus itself; the ring that would otherwise
	 * draw around the whole window is turned off in the stylesheet.
	 */
	protected redraw(draw: () => void): void {
		const box = this.box;
		const active = box?.ownerDocument.activeElement;
		const wasInside = isHTMLElement(active) && !!box?.contains(active);
		draw();
		if (wasInside && isHTMLElement(active) && !active.isConnected) {
			box?.focus();
		}
	}

	/** The window this overlay is in, for a timer that must not outlive it. */
	protected ownWindow(): Window & typeof globalThis {
		return getWindow(this.box);
	}

	override dispose(): void {
		this.hide();
		super.dispose();
	}
}

/**
 * Takes a window over the workbench away the way Animate UI's dialog leaves: the ground clears as the
 * box tips back, shrinks and blurs out. The window is gone at once, for focus and for anything that
 * asks; what the reader sees go is an inert copy of it. Every window drawn over the workbench leaves
 * through here, whichever shell drew it: the box is the ground's first child in all of them.
 */
export function removeOverlay(block: HTMLElement): void {
	// Where the window is drawn right now, which is not where it rests if it is closed while it is
	// still arriving: the exit starts from there rather than jumping to the rest first.
	const window = getWindow(block);
	const ground = window.getComputedStyle(block).backgroundColor;
	const original = block.firstElementChild;
	const drawn = isHTMLElement(original) && block.isConnected ? window.getComputedStyle(original) : undefined;
	removeWithExit(block, copy => {
		const box = copy.firstElementChild;
		const { blur, perspective, dialogRotate, scale } = nexusMotion;
		return [
			copy.animate([{ backgroundColor: ground }, { backgroundColor: 'transparent' }], {
				duration: nexusMotion.durationMs.menu,
				easing: nexusMotion.easing.easeInOut,
				fill: 'forwards',
			}),
			isHTMLElement(box) ? springAnimate(box, [
				{
					opacity: drawn?.opacity ?? 1,
					filter: drawn && drawn.filter !== 'none' ? drawn.filter : 'blur(0px)',
					transform: drawn && drawn.transform !== 'none' ? drawn.transform : `perspective(${perspective}px) rotateX(0deg) scale(1)`,
				},
				{ opacity: 0, filter: `blur(${blur}px)`, transform: `perspective(${perspective}px) rotateX(${dialogRotate}deg) scale(${scale.dialog})` },
			], nexusSprings.dialog, { fill: 'forwards' }) : undefined,
		];
	});
}
