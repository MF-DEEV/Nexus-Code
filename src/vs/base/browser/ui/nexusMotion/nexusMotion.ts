/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// NEXUS PATCH: new file. What moves and when is described in `vs/base/common/nexusMotion.ts`.

import './nexusMotion.css';
import { isHTMLElement, isHTMLInputElement, isHTMLTextAreaElement } from '../../dom.js';
import { INexusSpring, springEasing } from '../../../common/nexusMotion.js';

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
 * when the animation ends or is cancelled.
 */
export function springAnimate(element: HTMLElement, keyframes: Keyframe[], spring: INexusSpring): Animation | undefined {
	if (!isMotionEnabled(element)) {
		return undefined;
	}
	let timing = easings.get(spring);
	if (!timing) {
		timing = springEasing(spring);
		easings.set(spring, timing);
	}
	return element.animate(keyframes, { duration: timing.durationMs, easing: timing.easing });
}

/**
 * Removes `element` from the document now, and lets a copy of it play its exit.
 *
 * The element itself goes at once, so focus, listeners and anything that asks whether it is still
 * there behave exactly as they did before it had an exit. The copy is inert, hidden from assistive
 * technology, has no ids, and removes itself when every animation `animate` started has finished.
 * When the element may not move there is no copy.
 */
export function removeWithExit(element: HTMLElement, animate: (copy: HTMLElement) => readonly (Animation | undefined)[]): void {
	const parent = element.parentElement;
	if (!parent || !isMotionEnabled(element)) {
		element.remove();
		return;
	}
	const copy = element.cloneNode(true) as HTMLElement;
	prepareCopy(element, copy);
	copy.inert = true;
	copy.setAttribute('aria-hidden', 'true');
	copy.classList.add('nexus-motion-exiting');
	const next = element.nextSibling;
	element.remove();
	parent.insertBefore(copy, next);

	const animations = animate(copy).filter((animation): animation is Animation => animation !== undefined);
	if (animations.length === 0) {
		copy.remove();
		return;
	}
	removeWhenSettled(copy, animations);
}

async function removeWhenSettled(copy: HTMLElement, animations: readonly Animation[]): Promise<void> {
	await Promise.allSettled(animations.map(animation => animation.finished));
	copy.remove();
}

/**
 * Readies the copy to stand in for the original while it leaves: no ids to collide
 * with the next window of the same kind, and what was typed carried over, because `cloneNode`
 * copies attributes and not values, so a search box would otherwise empty itself as it fades.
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
		if ((isHTMLInputElement(from) && from.type !== 'password' && isHTMLInputElement(to)) || (isHTMLTextAreaElement(from) && isHTMLTextAreaElement(to))) {
			to.value = from.value;
		}
		from = originals.nextNode();
		to = copies.nextNode();
	}
}
