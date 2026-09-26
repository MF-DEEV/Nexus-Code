/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// NEXUS PATCH: new file. What moves and when is described in `vs/base/common/nexusMotion.ts`.

import { $, isHTMLElement } from '../../dom.js';
import { Disposable, toDisposable } from '../../../common/lifecycle.js';
import { INexusSpring, nexusSprings } from '../../../common/nexusMotion.js';
import { springAnimate } from './nexusMotion.js';

interface IGeometry {
	readonly left: number;
	readonly top: number;
	readonly width: number;
	readonly height: number;
}

/**
 * The one mark under whichever item of a strip is current, which slides from the item it left to
 * the item it arrives at: the indicator of Animate UI's `primitives-animate-tabs`, and the
 * background of `primitives-effects-highlight`.
 *
 * The mark is the first child of `container`, which must be positioned, so that items drawn after
 * it paint over it; it is placed by `transform`, `width` and `height` alone, so how it looks
 * belongs to whoever gives it `className`, and it is `hidden` whenever it is not drawn, which a
 * stylesheet can ask about (`:has(> .x:not([hidden]))`). It remembers where it last was rather than
 * which element it was under, so it still slides when the strip redraws its items between one call
 * and the next.
 */
export class SlidingIndicator extends Disposable {

	readonly element: HTMLElement;

	private current: IGeometry | undefined;
	private animation: Animation | undefined;

	constructor(
		private readonly container: HTMLElement,
		className: string,
		private readonly spring: INexusSpring = nexusSprings.tabs,
	) {
		super();
		this.element = $(`.nexus-motion-indicator.${className}`);
		this.element.setAttribute('aria-hidden', 'true');
		this.element.hidden = true;
		container.prepend(this.element);
		this._register(toDisposable(() => {
			this.animation?.cancel();
			this.element.remove();
		}));
	}

	/**
	 * Puts the mark under `target`, sliding there when it was already showing and motion is on.
	 * `undefined` takes the mark away.
	 */
	moveTo(target: HTMLElement | undefined): void {
		const next = target ? this.measure(target) : undefined;
		if (!next) {
			this.animation?.cancel();
			this.animation = undefined;
			this.current = undefined;
			this.element.hidden = true;
			return;
		}
		const from = this.current ? this.rendered() : undefined;
		this.current = next;
		this.animation?.cancel();
		this.animation = undefined;
		this.place(next);
		this.element.hidden = false;
		if (from && !sameGeometry(from, next)) {
			this.animation = springAnimate(this.element, [frame(from), frame(next)], this.spring);
		}
	}

	/**
	 * Measures `target` again for a strip that changed size or scrolled, rather than changed which
	 * item is current: the mark is put there without sliding, unless it is still on its way, in
	 * which case it carries on to where the item now is. A layout that follows a move at once, as
	 * the workbench's do, therefore never cuts the slide short.
	 */
	layout(target: HTMLElement | undefined): void {
		const next = target ? this.measure(target) : undefined;
		if (!next) {
			this.moveTo(undefined);
			return;
		}
		if (this.animation && this.animation.playState === 'running') {
			if (!this.current || !sameGeometry(this.current, next)) {
				this.moveTo(target);
			}
			return;
		}
		this.animation?.cancel();
		this.animation = undefined;
		this.current = next;
		this.place(next);
		this.element.hidden = false;
	}

	private place(geometry: IGeometry): void {
		const style = this.element.style;
		style.transform = `translate(${geometry.left}px, ${geometry.top}px)`;
		style.width = `${geometry.width}px`;
		style.height = `${geometry.height}px`;
	}

	/**
	 * Where the mark is drawn right now, which mid-slide is neither where it came from nor where it
	 * is going: the next slide starts from here, so a quick second click never makes it jump.
	 */
	private rendered(): IGeometry {
		if (!this.animation || this.animation.playState !== 'running') {
			return this.current!;
		}
		const computed = this.element.ownerDocument.defaultView!.getComputedStyle(this.element);
		const matrix = new DOMMatrixReadOnly(computed.transform === 'none' ? undefined : computed.transform);
		return { left: matrix.m41, top: matrix.m42, width: parseFloat(computed.width), height: parseFloat(computed.height) };
	}

	/**
	 * `target`'s box in the container's own coordinates. Offsets rather than client rectangles, so a
	 * tab that is itself scaled by a press is measured at its real size; offsets leave out every
	 * scroll between the two (measured: an item 120px into a strip scrolled by 50 reports 120), so
	 * each scrolled ancestor inside the container is taken off by hand. The container's own scroll
	 * moves the mark with the items and is left alone.
	 */
	private measure(target: HTMLElement): IGeometry | undefined {
		if (!this.container.contains(target) || target.offsetWidth === 0) {
			return undefined;
		}
		let left = 0;
		let top = 0;
		let node: HTMLElement | null = target;
		while (node && node !== this.container) {
			left += node.offsetLeft;
			top += node.offsetTop;
			const parent: Element | null = node.offsetParent;
			node = isHTMLElement(parent) ? parent : null;
		}
		if (node !== this.container) {
			return undefined;
		}
		for (let scrolled = target.parentElement; scrolled && scrolled !== this.container; scrolled = scrolled.parentElement) {
			left -= scrolled.scrollLeft;
			top -= scrolled.scrollTop;
		}
		return { left, top, width: target.offsetWidth, height: target.offsetHeight };
	}
}

function frame(geometry: IGeometry): Keyframe {
	return {
		transform: `translate(${geometry.left}px, ${geometry.top}px)`,
		width: `${geometry.width}px`,
		height: `${geometry.height}px`,
	};
}

function sameGeometry(a: IGeometry, b: IGeometry): boolean {
	return a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height;
}
