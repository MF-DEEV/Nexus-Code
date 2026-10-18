/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// @ts-check

// How a webview moves where a stylesheet alone cannot: the pieces of Animate UI that need a script,
// played over the tokens in nexusMotion.css. The values come from src/vs/base/common/nexusMotion.ts,
// which also says which `@animate-ui` item each one is.
//
// This file is written here, in nexus-ai, and copied into every extension that draws a webview by
// build/nexus/motion-tokens.ts, which fails CI when a copy drifts. Edit this one.

(function () {

	/**
	 * Whether anything may move. The workbench's own switch arrives as a class on the body, the
	 * system's as a media query; either one stills everything.
	 */
	function enabled() {
		return !document.body.classList.contains('vscode-reduce-motion')
			&& !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
	}

	/**
	 * A spring as the stylesheet carries it: a `linear()` curve and how long it runs.
	 * @param {string} name the spring's name in the tokens, e.g. `tabs`, `highlight`, `tooltip`
	 */
	function timing(name) {
		const style = getComputedStyle(document.documentElement);
		return {
			easing: style.getPropertyValue(`--nexus-motion-spring-${name}`).trim() || 'ease',
			duration: parseFloat(style.getPropertyValue(`--nexus-motion-spring-${name}-duration`)) || 0,
		};
	}

	/**
	 * Plays `keyframes` along a named spring, or does nothing where nothing may move.
	 * @param {Element} element
	 * @param {Keyframe[]} keyframes
	 * @param {string} spring
	 * @param {FillMode} [fill]
	 */
	function animate(element, keyframes, spring, fill) {
		if (!enabled()) {
			return undefined;
		}
		const { easing, duration } = timing(spring);
		return element.animate(keyframes, { duration, easing, fill: fill ?? 'none' });
	}

	/**
	 * The one mark under whichever item of a strip is current, sliding from the one it left: the
	 * indicator of `primitives-animate-tabs` and the background of `primitives-effects-highlight`.
	 * It remembers where it was rather than which element it was under, so it still slides when
	 * the strip draws its items afresh. The container must be positioned.
	 */
	class SlidingIndicator {
		/**
		 * @param {HTMLElement} container
		 * @param {string} className how the mark looks is the caller's
		 * @param {string} [spring] `tabs` for a strip of tabs, `highlight` for a list
		 * @param {boolean} [fades] whether it fades in and out as it appears and goes, as a highlight does
		 */
		constructor(container, className, spring, fades) {
			this.container = container;
			this.spring = spring ?? 'tabs';
			this.fades = !!fades;
			/** @type {{ left: number, top: number, width: number, height: number } | undefined} */
			this.current = undefined;
			/** @type {Animation | undefined} */
			this.animation = undefined;
			this.element = document.createElement('div');
			this.element.className = `nexus-motion-indicator ${className}`;
			this.element.setAttribute('aria-hidden', 'true');
			this.element.hidden = true;
			container.prepend(this.element);
		}

		/**
		 * Puts the mark under `target`, sliding there when it was already showing.
		 * @param {Element | null | undefined} target
		 */
		moveTo(target) {
			if (this.element.parentNode !== this.container) {
				// A list drawn afresh throws away every child it had, this one included.
				this.container.prepend(this.element);
			}
			const next = target instanceof HTMLElement ? this.measure(target) : undefined;
			if (!next) {
				this.leave();
				return;
			}
			const from = this.current && !this.element.hidden ? this.rendered() : undefined;
			this.current = next;
			this.animation?.cancel();
			this.animation = undefined;
			this.place(next);
			if (this.element.hidden) {
				this.element.hidden = false;
			}
			if (from) {
				if (from.left !== next.left || from.top !== next.top || from.width !== next.width || from.height !== next.height) {
					this.animation = animate(this.element, [frame(from), frame(next)], this.spring);
				}
			} else if (this.fades) {
				this.animation = animate(this.element, [{ opacity: 0 }, { opacity: 1 }], this.spring);
			}
		}

		/** Where it is drawn right now, mid-slide included, so a quick second move never jumps. */
		rendered() {
			if (!this.animation || this.animation.playState !== 'running') {
				return /** @type {{ left: number, top: number, width: number, height: number }} */ (this.current);
			}
			const style = getComputedStyle(this.element);
			const matrix = new DOMMatrixReadOnly(style.transform === 'none' ? undefined : style.transform);
			return { left: matrix.m41, top: matrix.m42, width: parseFloat(style.width), height: parseFloat(style.height) };
		}

		leave() {
			if (this.element.hidden || !this.current) {
				this.animation?.cancel();
				this.animation = undefined;
				this.current = undefined;
				// Written only when it changes: every write queues a mutation record, even of the same
				// value, and a list watching itself would be woken by its own mark every frame.
				if (!this.element.hidden) {
					this.element.hidden = true;
				}
				return;
			}
			this.current = undefined;
			// From however far it had faded in, not from fully there, or a quick pass would flash it.
			const from = getComputedStyle(this.element).opacity;
			this.animation?.cancel();
			this.animation = undefined;
			const going = this.fades ? animate(this.element, [{ opacity: from }, { opacity: 0 }], this.spring, 'forwards') : undefined;
			if (!going) {
				this.element.hidden = true;
				return;
			}
			this.animation = going;
			going.finished.then(() => {
				if (!this.current && !this.element.hidden) {
					this.element.hidden = true;
				}
				going.cancel();
			}, () => { });
		}

		/** @param {{ left: number, top: number, width: number, height: number }} geometry */
		place(geometry) {
			this.element.style.transform = `translate(${geometry.left}px, ${geometry.top}px)`;
			this.element.style.width = `${geometry.width}px`;
			this.element.style.height = `${geometry.height}px`;
		}

		/**
		 * `target`'s box in the container's own coordinates, by offsets rather than client
		 * rectangles, so an item that is itself scaled by a press is measured at its real size.
		 * Offsets leave out every scroll between the two, so each scrolled ancestor inside the
		 * container is taken off by hand; the container's own scroll moves the mark too.
		 * @param {HTMLElement} target
		 */
		measure(target) {
			if (!this.container.contains(target) || target.offsetWidth === 0) {
				return undefined;
			}
			let left = 0;
			let top = 0;
			/** @type {Element | null} */
			let node = target;
			while (node instanceof HTMLElement && node !== this.container) {
				left += node.offsetLeft;
				top += node.offsetTop;
				node = node.offsetParent;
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

	/** @param {{ left: number, top: number, width: number, height: number }} geometry */
	function frame(geometry) {
		return { transform: `translate(${geometry.left}px, ${geometry.top}px)`, width: `${geometry.width}px`, height: `${geometry.height}px` };
	}

	/**
	 * Animate UI's highlight on a list: one background under the row the pointer or the keyboard is
	 * on, sliding from row to row and fading as it comes and goes. The rows keep their own hover and
	 * current colours for when nothing may move; the stylesheet clears them under
	 * `.nexus-motion-highlighting` while this draws them instead.
	 * @param {HTMLElement} list positioned, and the rows' container
	 * @param {{ item: string, current?: string, className: string }} options `item` matches a row,
	 * `current` the row the keyboard has chosen without focusing it, where there is one
	 */
	function highlight(list, options) {
		const indicator = new SlidingIndicator(list, `nexus-motion-highlight ${options.className}`, 'highlight', true);
		/** @type {HTMLElement | undefined} */
		let hovered;
		let queued = false;
		const update = () => {
			queued = false;
			const choice = hovered && hovered.isConnected && list.contains(hovered)
				? hovered
				: (options.current ? list.querySelector(options.current) : null);
			indicator.moveTo(choice);
		};
		const soon = () => {
			if (!queued) {
				queued = true;
				requestAnimationFrame(update);
			}
		};
		/** @param {EventTarget | null} target */
		const rowOf = target => {
			const row = target instanceof Element ? target.closest(options.item) : null;
			return row instanceof HTMLElement && list.contains(row) && !row.hasAttribute('disabled') ? row : undefined;
		};
		list.addEventListener('pointerover', event => {
			const row = rowOf(event.target);
			if (row && row !== hovered) {
				hovered = row;
				update();
			}
		});
		list.addEventListener('pointerleave', () => {
			hovered = undefined;
			update();
		});
		list.addEventListener('focusin', event => {
			const row = rowOf(event.target);
			if (row) {
				hovered = row;
				update();
			}
		});
		// What the mark does to itself is not a change in the list.
		new MutationObserver(records => {
			if (records.some(record => record.target !== indicator.element && !(record.type === 'childList' && [...record.addedNodes, ...record.removedNodes].every(node => node === indicator.element)))) {
				soon();
			}
		}).observe(list, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'hidden'] });
		list.classList.add('nexus-motion-highlighting');
		return { update: soon };
	}

	// --- tooltips: `primitives-radix-tooltip` -----------------------------------------------------

	/** @type {HTMLElement | undefined} */
	let tip;
	/** @type {HTMLElement | undefined} */
	let tipFor;
	/** The one element whose `title` is lifted right now, given back before any other is lifted. */
	/** @type {HTMLElement | undefined} */
	let lifted;

	/** Gives the lifted element its `title` back, unless something set a new one meanwhile. */
	function giveBack() {
		const element = lifted;
		lifted = undefined;
		if (!element) {
			return;
		}
		const words = element.getAttribute('data-nexus-title');
		if (words !== null && !element.hasAttribute('title')) {
			element.setAttribute('title', words);
		}
		element.removeAttribute('data-nexus-title');
	}
	/** @type {Animation | undefined} */
	let tipAnimation;

	function tipElement() {
		if (!tip) {
			tip = document.createElement('div');
			tip.className = 'nexus-motion-tooltip';
			tip.setAttribute('role', 'tooltip');
			tip.hidden = true;
			const said = document.createElement('span');
			said.className = 'nexus-motion-tooltip-said';
			const arrow = document.createElement('span');
			arrow.className = 'nexus-motion-tooltip-arrow';
			tip.append(said, arrow);
			document.body.append(tip);
		}
		return tip;
	}

	/** The element whose tooltip the host is drawing outside this page, through `outsideTip`, and its words. */
	/** @type {HTMLElement | undefined} */
	let outsideFor;
	let outsideWords = '';

	/** The narrowest a tooltip beside a menu may be squeezed to before it goes above or below it instead. */
	const SIDE_MIN_WIDTH = 140;

	/**
	 * Shows `target`'s words above it, or below where there is no room above, growing from the
	 * arrow on the tooltip spring.
	 *
	 * Inside an element marked `data-nexus-tip-around` - a menu - the words go beside that element
	 * instead, level with the row: above or below a row of a menu they cover the rows next to it,
	 * which are the ones the reader is choosing between. Where the panel has no room at either
	 * side, they go above or below the whole menu, still clear of every row in it.
	 * @param {HTMLElement} target
	 * @param {string} words
	 * @param {boolean} [here] placed on this page even where the host could draw it outside
	 */
	function showTip(target, words, here = false) {
		// A page in a host that can draw past its own edge - the AI panel, in the workbench - hands a
		// menu's tooltips to it (`nexusMotion.outsideTip`), and they open beside the panel.
		const outside = /** @type {any} */ (window).nexusMotion?.outsideTip;
		const host = target.parentElement?.closest('[data-nexus-tip-outside]');
		if (outside && host && !here) {
			if (tip && !tip.hidden) {
				tipAnimation?.cancel();
				tip.hidden = true;
			}
			tipFor = target;
			outsideFor = target;
			outsideWords = words;
			outside.show(target.getBoundingClientRect(), words);
			return;
		}
		if (outsideFor) {
			outsideFor = undefined;
			/** @type {any} */ (window).nexusMotion?.outsideTip?.hide();
		}
		const element = tipElement();
		const said = /** @type {HTMLElement} */ (element.firstElementChild);
		said.textContent = words;
		tipFor = target;
		tipAnimation?.cancel();
		element.hidden = false;
		element.classList.remove('is-below', 'is-left', 'is-right');
		element.style.maxWidth = '';
		// Measured where it has the whole width to itself: left where the last tooltip was, near the
		// right edge, it would wrap narrow and tall and be placed by that shape.
		element.style.left = '0px';
		element.style.top = '0px';
		const anchor = target.getBoundingClientRect();
		const around = target.parentElement?.closest('[data-nexus-tip-around]');
		if (around instanceof HTMLElement && placedBeside(element, anchor, around.getBoundingClientRect())) {
			tipAnimation = animate(element, [{ opacity: 0, scale: '0.5' }, { opacity: 1, scale: '1' }], 'tooltip');
			return;
		}
		const box = element.getBoundingClientRect();
		const gap = 6;
		if (around instanceof HTMLElement) {
			// No room at the sides: above the whole menu, or below it, and pointing at the row's middle.
			const menu = around.getBoundingClientRect();
			const below = menu.top - box.height - gap < 4;
			element.classList.toggle('is-below', below);
			const centre = anchor.left + anchor.width / 2;
			const left = Math.max(4, Math.min(window.innerWidth - box.width - 4, centre - box.width / 2));
			element.style.left = `${Math.round(left)}px`;
			element.style.top = `${Math.round(below ? menu.bottom + gap : menu.top - box.height - gap)}px`;
			element.style.setProperty('--nexus-motion-tooltip-arrow', `${Math.round(centre - left)}px`);
			element.style.transformOrigin = `${Math.round(centre - left)}px ${below ? '0' : '100%'}`;
			tipAnimation = animate(element, [{ opacity: 0, scale: '0.5' }, { opacity: 1, scale: '1' }], 'tooltip');
			return;
		}
		const below = anchor.top - box.height - gap < 4;
		element.classList.toggle('is-below', below);
		const top = below ? anchor.bottom + gap : anchor.top - box.height - gap;
		const centre = anchor.left + anchor.width / 2;
		const left = Math.max(4, Math.min(window.innerWidth - box.width - 4, centre - box.width / 2));
		element.style.left = `${Math.round(left)}px`;
		element.style.top = `${Math.round(top)}px`;
		// The arrow points at the middle of the thing, wherever the box had to be pushed to fit.
		element.style.setProperty('--nexus-motion-tooltip-arrow', `${Math.round(centre - left)}px`);
		element.style.transformOrigin = `${Math.round(centre - left)}px ${below ? '0' : '100%'}`;
		tipAnimation = animate(element, [{ opacity: 0, scale: '0.5' }, { opacity: 1, scale: '1' }], 'tooltip');
	}

	/**
	 * Puts the tooltip beside `menu`, on the side with more room, level with the row it is for.
	 * False where neither side has `SIDE_MIN_WIDTH` to spare, and nothing is moved.
	 * @param {HTMLElement} element
	 * @param {DOMRect} anchor
	 * @param {DOMRect} menu
	 */
	function placedBeside(element, anchor, menu) {
		const gap = 8;
		const right = window.innerWidth - menu.right - gap - 4;
		const left = menu.left - gap - 4;
		const room = Math.max(right, left);
		if (room < SIDE_MIN_WIDTH) {
			return false;
		}
		const onRight = right >= left;
		// Narrowed to the room there is, and measured again: it wraps to fit rather than running off.
		element.style.maxWidth = `${Math.floor(Math.min(320, room))}px`;
		const box = element.getBoundingClientRect();
		const middle = anchor.top + anchor.height / 2;
		const top = Math.max(4, Math.min(window.innerHeight - box.height - 4, middle - box.height / 2));
		const x = onRight ? menu.right + gap : menu.left - gap - box.width;
		element.classList.add(onRight ? 'is-right' : 'is-left');
		element.style.left = `${Math.round(x)}px`;
		element.style.top = `${Math.round(top)}px`;
		// The arrow points at the row, wherever the box had to be pushed to stay in the window.
		element.style.setProperty('--nexus-motion-tooltip-arrow', `${Math.round(middle - top)}px`);
		element.style.transformOrigin = `${onRight ? '0' : '100%'} ${Math.round(middle - top)}px`;
		return true;
	}

	/** @param {HTMLElement | undefined} [only] hides it only if it is showing for this one */
	function hideTip(only) {
		if (outsideFor && (!only || only === outsideFor)) {
			outsideFor = undefined;
			tipFor = undefined;
			/** @type {any} */ (window).nexusMotion?.outsideTip?.hide();
			return;
		}
		if (!tip || tip.hidden || (only && only !== tipFor)) {
			return;
		}
		tipFor = undefined;
		const element = tip;
		// From where it is drawn: a tooltip left before it had grown in leaves from there, rather
		// than flashing to full size first.
		const style = getComputedStyle(element);
		const from = { opacity: style.opacity, scale: style.scale === 'none' ? '1' : style.scale };
		tipAnimation?.cancel();
		const going = animate(element, [from, { opacity: 0, scale: '0.5' }], 'tooltip', 'forwards');
		tipAnimation = going;
		if (!going) {
			element.hidden = true;
			return;
		}
		going.finished.then(() => {
			if (!tipFor) {
				element.hidden = true;
			}
			going.cancel();
		}, () => { });
	}

	/** @param {EventTarget | null} target */
	function titled(target) {
		const element = target instanceof Element ? target.closest('[title], [data-nexus-title]') : null;
		return element instanceof HTMLElement && !element.closest('.nexus-motion-tooltip') ? element : undefined;
	}

	/**
	 * Every `title` in the document becomes Animate UI's tooltip. Under the pointer the attribute is
	 * lifted for as long as it is hovered, which is what keeps the browser's own from appearing too,
	 * and put back the moment it is not, so nothing that reads or sets a title notices. On the
	 * keyboard it is left in place: the browser draws no tooltip for focus, and the title is what a
	 * screen reader says there.
	 */
	function tooltips() {
		document.addEventListener('pointerover', event => {
			// A finger has no hover: a tap would show the tip and take it away in the same breath.
			if (event.pointerType === 'touch') {
				return;
			}
			const element = titled(event.target);
			// An element removed while it was hovered never hears its pointerout, so its title is
			// given back, and its tip taken away, as soon as the pointer is over anything else.
			if (lifted && lifted !== element && !(event.target instanceof Node && lifted.contains(event.target))) {
				giveBack();
			}
			if (!element) {
				if (tipFor && !(tipFor.isConnected && event.target instanceof Node && tipFor.contains(event.target))) {
					hideTip();
				}
				return;
			}
			if (element === tipFor) {
				return;
			}
			if (element !== lifted) {
				giveBack();
			}
			const words = element.getAttribute('title') ?? element.getAttribute('data-nexus-title') ?? '';
			if (element.hasAttribute('title')) {
				element.setAttribute('data-nexus-title', words);
				element.removeAttribute('title');
				lifted = element;
			}
			if (words) {
				showTip(element, words);
			}
		}, true);
		document.addEventListener('pointerout', event => {
			const element = titled(event.target);
			if (!element || (event.relatedTarget instanceof Node && element.contains(event.relatedTarget))) {
				return;
			}
			if (element === lifted) {
				giveBack();
			}
			hideTip(element);
		}, true);
		document.addEventListener('focusin', event => {
			const element = titled(event.target);
			const words = element ? (element.getAttribute('title') ?? element.getAttribute('data-nexus-title') ?? '') : '';
			if (element && words && element.matches(':focus-visible')) {
				showTip(element, words);
			}
		});
		document.addEventListener('focusout', event => hideTip(titled(event.target)));
		for (const type of ['pointerdown', 'keydown', 'wheel']) {
			document.addEventListener(type, () => hideTip(), true);
		}
	}

	/**
	 * Places on this page the tooltip the host was asked to draw and did not, if its element is still
	 * the one being pointed at.
	 */
	function tipHere() {
		const target = outsideFor;
		if (!target || !target.isConnected) {
			return;
		}
		outsideFor = undefined;
		showTip(target, outsideWords, true);
	}

	/** @type {any} */ (window).nexusMotion = { enabled, timing, animate, SlidingIndicator, highlight, tipHere };
	tooltips();
})();
