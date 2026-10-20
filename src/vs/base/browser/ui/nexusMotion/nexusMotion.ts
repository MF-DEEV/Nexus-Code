/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// NEXUS PATCH: new file. What moves and when is described in `vs/base/common/nexusMotion.ts`.

import './nexusMotion.css';
import { getWindow, isHTMLElement, isHTMLInputElement, isHTMLTextAreaElement } from '../../dom.js';
import { INexusSpring, nexusMotion, nexusSprings, springEasing } from '../../../common/nexusMotion.js';

/**
 * Whether `element` may move. The workbench puts `monaco-enable-motion` on its container unless
 * the user, or the system, asked for less motion; anything outside a workbench stays still.
 */
export function isMotionEnabled(element: HTMLElement): boolean {
	return element.closest('.monaco-enable-motion') !== null;
}

const easings = new Map<INexusSpring, { readonly easing: string; readonly durationMs: number }>();

/**
 * Plays `keyframes` on `element` along `spring`, or does nothing and returns `undefined` when the
 * element may not move. The element should already carry its final style, so that nothing jumps
 * when the animation ends or is cancelled; an exit, whose element goes when it ends, holds its last
 * frame with `fill: 'forwards'` instead.
 */
export function springAnimate(element: HTMLElement, keyframes: Keyframe[], spring: INexusSpring, options?: { readonly fill?: FillMode; readonly delay?: number }): Animation | undefined {
	if (!isMotionEnabled(element)) {
		return undefined;
	}
	let timing = easings.get(spring);
	if (!timing) {
		timing = springEasing(spring);
		easings.set(spring, timing);
	}
	return element.animate(keyframes, { duration: timing.durationMs, easing: timing.easing, fill: options?.fill ?? 'none', delay: options?.delay ?? 0 });
}

/** Where the mark of each group's last current item was, and when it stopped being current. */
const leftMarks = new WeakMap<Element, { readonly rect: DOMRectReadOnly; readonly at: number }>();

/** A mark that went longer ago than this was put away, not handed on, and nothing slides from it. */
const HANDOVER_MS = 100;

/**
 * Remembers where `mark` is as the item it belongs to stops being current, so that the mark of the
 * item that becomes current next can arrive from here (`markArriving`). For strips whose every
 * item carries its own mark - the activity bar's box, a panel tab's pill - where one shared
 * element cannot be (see `SlidingIndicator`).
 */
export function markLeaving(group: Element, mark: HTMLElement): void {
	const rect = mark.isConnected ? mark.getBoundingClientRect() : undefined;
	// A mark a theme hides (high contrast hides the activity bar's while its item is focused) has
	// no place to leave from, and a slide from nowhere would start in the window's corner.
	if (rect && rect.width > 0 && rect.height > 0) {
		leftMarks.set(group, { rect, at: Date.now() });
	} else {
		leftMarks.delete(group);
	}
}

/**
 * Slides `mark`, now drawn under the item that just became current, in from where the group's last
 * mark was: the tabs indicator of Animate UI's `primitives-animate-tabs`, played on the element that
 * is already in its final place. Only a mark handed over a moment ago moves; one put away earlier,
 * as when a side bar was closed and is opened again, simply appears.
 */
export function markArriving(group: Element, mark: HTMLElement, spring: INexusSpring = nexusSprings.tabs): Animation | undefined {
	const left = leftMarks.get(group);
	leftMarks.delete(group);
	if (!left || Date.now() - left.at > HANDOVER_MS || !mark.isConnected) {
		return undefined;
	}
	const to = mark.getBoundingClientRect();
	if (to.width === 0 || to.height === 0 || (to.left === left.rect.left && to.top === left.rect.top && to.width === left.rect.width && to.height === left.rect.height)) {
		return undefined;
	}
	return springAnimate(mark, [
		{ transform: `translate(${left.rect.left - to.left}px, ${left.rect.top - to.top}px)`, width: `${left.rect.width}px`, height: `${left.rect.height}px` },
		{ transform: 'translate(0px, 0px)', width: `${to.width}px`, height: `${to.height}px` },
	], spring);
}

/**
 * Removes `element` from the document now, and lets a copy of it play its exit.
 *
 * The element itself goes at once, so focus, listeners and anything that asks whether it is still
 * there behave exactly as they did before it had an exit. The copy is inert, hidden from assistive
 * technology, has no ids, and removes itself when every animation `animate` started has finished.
 * When the element may not move there is no copy.
 */
export function removeWithExit(element: HTMLElement, animate: (copy: HTMLElement) => readonly (Animation | undefined)[], options?: IExitOptions): void {
	leaveWithExit(element, () => element.remove(), animate, options);
}

export interface IExitOptions {
	/**
	 * Lays the copy over the workbench where the element was seen, rather than beside it. For an
	 * element whose host empties or hides itself as it goes - a hover inside its context view, the
	 * last toast in a stack that hides once it is empty - which would take a copy beside it along.
	 * The copy is held in a bare copy of that host, so whatever the host's stylesheet says of its
	 * children still holds for it.
	 */
	readonly lift?: boolean;
}

/**
 * `removeWithExit` for an element that is hidden rather than removed: `leave` hides it, at once,
 * and the copy plays the exit where it was.
 */
export function leaveWithExit(element: HTMLElement, leave: () => void, animate: (copy: HTMLElement) => readonly (Animation | undefined)[], options?: IExitOptions): void {
	const parent = element.parentElement;
	if (!parent || !isMotionEnabled(element)) {
		leave();
		return;
	}
	const copy = element.cloneNode(true) as HTMLElement;
	prepareCopy(element, copy);
	copy.inert = true;
	copy.setAttribute('aria-hidden', 'true');
	copy.classList.add('nexus-motion-exiting');
	const workbench = options?.lift ? element.closest<HTMLElement>('.monaco-enable-motion') : null;
	if (workbench) {
		const seen = element.getBoundingClientRect();
		const around = parent.getBoundingClientRect();
		const host = parent.cloneNode(false) as HTMLElement;
		host.removeAttribute('id');
		host.inert = true;
		host.setAttribute('aria-hidden', 'true');
		host.classList.add('nexus-motion-exiting');
		place(host, 'fixed', around.left, around.top, around.width, around.height);
		// One below the host it copies, so the next one of its kind - the tooltip that replaces this
		// one - is drawn over it rather than under it.
		const layer = parseInt(getWindow(parent).getComputedStyle(parent).zIndex, 10);
		host.style.zIndex = String(Number.isNaN(layer) ? 0 : Math.max(0, layer - 1));
		place(copy, 'absolute', seen.left - around.left, seen.top - around.top, seen.width, seen.height);
		// Measured with its padding and border, and given the same box back.
		copy.style.boxSizing = 'border-box';
		host.appendChild(copy);
		workbench.appendChild(host);
		leave();
		const lifted = animate(copy).filter((animation): animation is Animation => animation !== undefined);
		if (lifted.length === 0) {
			host.remove();
		} else {
			removeWhenSettled(host, lifted);
		}
		return;
	}
	parent.insertBefore(copy, element.nextSibling);
	leave();

	const animations = animate(copy).filter((animation): animation is Animation => animation !== undefined);
	if (animations.length === 0) {
		copy.remove();
		return;
	}
	removeWhenSettled(copy, animations);
}

/**
 * How a menu or popover leaves, from `primitives-radix-dropdown-menu`: back to 0.95 as it fades, in
 * 200ms. For the copy `removeWithExit` and `leaveWithExit` hand over.
 */
export function menuExit(copy: HTMLElement): Animation {
	return copy.animate([
		{ opacity: 1, scale: '1' },
		{ opacity: 0, scale: String(nexusMotion.scale.menu) },
	], { duration: nexusMotion.durationMs.menu, easing: nexusMotion.easing.easeInOut, fill: 'forwards' });
}

/**
 * How a tooltip leaves, from `primitives-radix-tooltip`: back to half its size as it fades, on the
 * tooltip spring it arrived on. For the copy `removeWithExit` and `leaveWithExit` hand over.
 */
export function tooltipExit(copy: HTMLElement): Animation | undefined {
	return springAnimate(copy, [
		{ opacity: 1, scale: '1' },
		{ opacity: 0, scale: String(nexusMotion.scale.tooltip) },
	], nexusSprings.tooltip, { fill: 'forwards' });
}

/**
 * A popover arriving, from `primitives-radix-dropdown-menu`: out of 0.95 as it fades in, in 200ms.
 * For one that is shown by code on an element that stays in the document, where a stylesheet's
 * `@starting-style` never fires; `origin` is the side it grows from.
 */
export function popoverEnter(element: HTMLElement, origin = 'top left'): Animation | undefined {
	if (!isMotionEnabled(element)) {
		return undefined;
	}
	return element.animate([
		{ opacity: 0, scale: String(nexusMotion.scale.menu), transformOrigin: origin },
		{ opacity: 1, scale: '1', transformOrigin: origin },
	], { duration: nexusMotion.durationMs.menu, easing: nexusMotion.easing.easeInOut });
}

/**
 * Content arriving as a collapsible section opens, from `primitives-radix-accordion`: it fades in
 * as it rises the last 20px, over 350ms eased in and out. For content drawn by code as something
 * folds or unfolds - a Node-Code block standing in for the lines it hides.
 */
export function accordionEnter(element: HTMLElement): Animation | undefined {
	if (!isMotionEnabled(element)) {
		return undefined;
	}
	return element.animate([
		{ opacity: 0, translate: `0 ${nexusMotion.accordionRise}px` },
		{ opacity: 1, translate: '0 0' },
	], { duration: nexusMotion.durationMs.accordion, easing: nexusMotion.easing.easeInOut });
}

/**
 * The same section closing: content fades as it sinks 20px, over 350ms eased in and out. For the
 * copy `removeWithExit` and `leaveWithExit` hand over.
 */
export function accordionExit(copy: HTMLElement): Animation {
	return copy.animate([
		{ opacity: 1, translate: '0 0' },
		{ opacity: 0, translate: `0 ${nexusMotion.accordionRise}px` },
	], { duration: nexusMotion.durationMs.accordion, easing: nexusMotion.easing.easeInOut, fill: 'forwards' });
}

/**
 * Takes a window over the workbench away the way Animate UI's dialog leaves: the ground clears as the
 * box tips back, shrinks and blurs out. The window is gone at once, for focus and for anything that
 * asks; what the reader sees go is an inert copy of it. `boxOf` finds the box in the ground, and in
 * its copy: the windows Nexus draws hold it as the first child, a workbench dialog deeper down.
 */
export function removeWithDialogExit(block: HTMLElement, boxOf: (ground: HTMLElement) => Element | null): void {
	// Where the window is drawn right now, which is not where it rests if it is closed while it is
	// still arriving: the exit starts from there rather than jumping to the rest first.
	const window = getWindow(block);
	const ground = window.getComputedStyle(block).backgroundColor;
	const original = boxOf(block);
	const drawn = isHTMLElement(original) && block.isConnected ? window.getComputedStyle(original) : undefined;
	removeWithExit(block, copy => {
		const box = boxOf(copy);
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

/** However the exit goes, its copy is gone well after the longest of them would have ended. */
const EXIT_AT_MOST_MS = 3000;

async function removeWhenSettled(copy: HTMLElement, animations: readonly Animation[]): Promise<void> {
	const window = getWindow(copy);
	let timer: number | undefined;
	await Promise.race([
		Promise.allSettled(animations.map(animation => animation.finished)),
		new Promise<void>(resolve => { timer = window.setTimeout(resolve, EXIT_AT_MOST_MS); }),
	]);
	window.clearTimeout(timer);
	copy.remove();
}

/** Pins `element` to a box of its own, whatever its stylesheet anchors it by. */
function place(element: HTMLElement, position: 'fixed' | 'absolute', left: number, top: number, width: number, height: number): void {
	element.style.position = position;
	element.style.left = `${left}px`;
	element.style.top = `${top}px`;
	element.style.right = 'auto';
	element.style.bottom = 'auto';
	element.style.width = `${width}px`;
	element.style.height = `${height}px`;
	element.style.margin = '0';
}

/**
 * Readies the copy to stand in for the original while it leaves: no ids to collide with the next
 * window of the same kind, what was typed carried over so a search box does not empty itself as it
 * fades, and no password at all.
 */
function prepareCopy(original: HTMLElement, copy: HTMLElement): void {
	// A clone holds its descendants in the same order as the original, so two walks pair them up.
	const originals = original.ownerDocument.createTreeWalker(original, NodeFilter.SHOW_ELEMENT);
	const copies = copy.ownerDocument.createTreeWalker(copy, NodeFilter.SHOW_ELEMENT);
	let from: Node | null = originals.currentNode;
	let to: Node | null = copies.currentNode;
	while (from && to) {
		if (isHTMLElement(to)) {
			to.removeAttribute('id');
		}
		if (isHTMLInputElement(to) && to.type === 'password') {
			// Cloning an input copies what was typed into it, and a key typed into a window that is
			// closing is not to be kept on screen, even inert, for the length of an exit.
			to.value = '';
		} else if ((isHTMLInputElement(from) && isHTMLInputElement(to)) || (isHTMLTextAreaElement(from) && isHTMLTextAreaElement(to))) {
			to.value = from.value;
		}
		from = originals.nextNode();
		to = copies.nextNode();
	}
}
