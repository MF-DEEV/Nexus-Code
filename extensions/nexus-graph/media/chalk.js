/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// @ts-check

// A box drawn in chalk, the hand the Nexus Code site draws its own graph in (Nexus-Code-Web,
// src/components/site/graph/sketch.ts and canvas.tsx), so the panel and the page are one drawing.
//
// What makes a line read as chalk is not one property: a line that wanders off true by about a
// pixel, corners that do not quite meet, a second looser pass beside the first the way a hand goes
// round twice, an overshoot past where the loop began, and an edge broken up by grain. The grain
// is an SVG filter, so a box is an SVG image and Cytoscape lays it over the node it belongs to.
//
// The wobble is **seeded from the node**, never random: a border that redraws itself differently
// every time the node is restyled shivers whenever the graph is hovered or dragged. Same node,
// same hand.
(function (root) {

	/**
	 * mulberry32 - small, fast, and the same sequence for the same seed.
	 * @param {number} seed
	 * @returns {() => number}
	 */
	function seededRandom(seed) {
		let t = (seed + 0x6d2b79f5) >>> 0;
		return () => {
			t = (t + 0x6d2b79f5) >>> 0;
			let x = Math.imul(t ^ (t >>> 15), 1 | t);
			x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
			return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
		};
	}

	/**
	 * FNV-1a, so a node's hand is decided by its name and nothing else.
	 * @param {string} text
	 */
	function seedFrom(text) {
		let hash = 2166136261;
		for (let i = 0; i < text.length; i += 1) {
			hash ^= text.charCodeAt(i);
			hash = Math.imul(hash, 16777619);
		}
		return hash >>> 0;
	}

	/** @param {number} n */
	const round = n => Math.round(n * 100) / 100;

	/**
	 * A polyline through the points, smoothed: each point becomes the control of a quadratic ending
	 * at the midpoint of the next. Straight segments between jittered points read as a mistake
	 * rather than as a hand - the wobble has to be a curve.
	 * @param {{x:number,y:number}[]} points
	 */
	function smooth(points) {
		if (points.length < 3) {
			return '';
		}
		let d = `M ${round(points[0].x)} ${round(points[0].y)}`;
		for (let i = 1; i < points.length - 1; i += 1) {
			const mx = (points[i].x + points[i + 1].x) / 2;
			const my = (points[i].y + points[i + 1].y) / 2;
			d += ` Q ${round(points[i].x)} ${round(points[i].y)} ${round(mx)} ${round(my)}`;
		}
		const last = points[points.length - 1];
		return `${d} L ${round(last.x)} ${round(last.y)}`;
	}

	/**
	 * One pass of a hand-drawn rounded rectangle, as a path `d`. Clockwise from the top-left corner,
	 * so the overshoot at the end runs back along the top edge - where a hand finishes a box.
	 * @param {number} w
	 * @param {number} h
	 * @param {number} seed
	 * @param {{ jitter?: number, overshoot?: number, step?: number, radius?: number, offset?: {x:number,y:number} }} [options]
	 */
	function sketchRect(w, h, seed, options) {
		const { jitter = 0.85, overshoot = 5, step = 12, radius = 3.5, offset } = options || {};
		const random = seededRandom(seed);
		const r = Math.max(0, Math.min(radius, w / 2 - 0.5, h / 2 - 0.5));
		const dx = offset ? offset.x : 0;
		const dy = offset ? offset.y : 0;
		/** @type {{x:number,y:number}[]} */
		const points = [];
		// Two draws of noise per point, one per axis, so the same seed always gives the same box.
		const push = (/** @type {number} */ x, /** @type {number} */ y) => {
			const ox = (random() - 0.5) * 2 * jitter;
			const oy = (random() - 0.5) * 2 * jitter;
			points.push({ x: x + dx + ox, y: y + dy + oy });
		};
		const edge = (/** @type {number} */ x0, /** @type {number} */ y0, /** @type {number} */ x1, /** @type {number} */ y1) => {
			const count = Math.max(1, Math.round(Math.hypot(x1 - x0, y1 - y0) / step));
			for (let i = 0; i <= count; i += 1) {
				push(x0 + ((x1 - x0) * i) / count, y0 + ((y1 - y0) * i) / count);
			}
		};
		// The interior of a quarter turn only - its ends are pushed by the edges either side.
		const corner = (/** @type {number} */ cx, /** @type {number} */ cy, /** @type {number} */ from) => {
			for (let i = 1; i <= 2; i += 1) {
				const a = from + (Math.PI / 2) * (i / 3);
				push(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
			}
		};

		edge(r, 0, w - r, 0);
		corner(w - r, r, -Math.PI / 2);
		edge(w, r, w, h - r);
		corner(w - r, h - r, 0);
		edge(w - r, h, r, h);
		corner(r, h - r, Math.PI / 2);
		edge(0, h - r, 0, r);
		corner(r, r, Math.PI);
		// Round the last corner and carry on a little way along the top: the one place the two ends
		// of a hand-drawn box are allowed to disagree.
		edge(r, 0, Math.min(w - r, r + overshoot), 0);

		return smooth(points);
	}

	/** How far the hand may stray outside the box, which the image has to leave room for. */
	const PAD = 4;
	/** The image is drawn at twice its size, so a zoomed-in node is still a line and not a blur. */
	const DENSITY = 2;
	/** The skips in the second pass: irregular, because an even dash is a dotted line. */
	const SKIPS = '34 7 52 9 21 6';

	/** @type {Map<string, string>} */
	const images = new Map();
	/** Enough for every node in every state; a side bar dragged wider draws a frame per width, so the
	 * oldest are let go past this. */
	const MAX_IMAGES = 2000;

	/**
	 * A node's border as an SVG data URL, the size of the node plus `PAD` on every side.
	 *
	 * Built once per node, size and stroke and kept: a hand that is re-rolled on every restyle is a
	 * border that shivers.
	 * @param {{ id: string, width: number, height: number, color: string, weight: number, dashed?: boolean }} box
	 */
	function boxImage(box) {
		const { id, width: w, height: h, color, weight, dashed } = box;
		const key = `${id}\u0000${w}x${h}\u0000${color}\u0000${weight}\u0000${dashed ? 1 : 0}`;
		const known = images.get(key);
		if (known) {
			return known;
		}
		const seed = seedFrom(`${id}:${w}x${h}`);
		// The second pass is looser, shifted off the first by a fraction of a pixel and drawn round a
		// slightly wider corner, so the two agree down the straights and part where the box turns.
		const firm = sketchRect(w, h, seed, { jitter: 1.5, overshoot: 6, step: 9, radius: 3.5 });
		const loose = sketchRect(w, h, (seed ^ 0x9e3779b9) >>> 0, { jitter: 2.1, overshoot: 2, step: 14, radius: 5, offset: { x: 0.6, y: -0.5 } });
		const fullW = w + PAD * 2;
		const fullH = h + PAD * 2;
		const firmDash = dashed ? ' stroke-dasharray="5 4"' : '';
		const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${fullW * DENSITY}" height="${fullH * DENSITY}" viewBox="${-PAD} ${-PAD} ${fullW} ${fullH}">`
			// The grain. Geometry alone gives a line that wanders; what makes it chalk is the edge
			// breaking up. Kept small - at any real displacement the corners come apart.
			+ '<defs><filter id="g" x="-10%" y="-30%" width="120%" height="160%" color-interpolation-filters="sRGB">'
			+ '<feTurbulence type="fractalNoise" baseFrequency="0.95" numOctaves="3" seed="4" result="n"/>'
			+ '<feDisplacementMap in="SourceGraphic" in2="n" scale="1.3" xChannelSelector="R" yChannelSelector="G"/>'
			+ '</filter></defs>'
			+ `<g filter="url(#g)" fill="none" stroke="${color}" stroke-linecap="round" stroke-linejoin="round">`
			+ `<path d="${loose}" stroke-width="${round(0.7 * weight)}" stroke-opacity="0.45" stroke-dasharray="${SKIPS}"/>`
			+ `<path d="${firm}" stroke-width="${round(weight)}" stroke-opacity="0.92"${firmDash}/>`
			+ '</g></svg>';
		const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
		images.set(key, url);
		if (images.size > MAX_IMAGES) {
			images.delete(images.keys().next().value);
		}
		return url;
	}

	const api = { seededRandom, seedFrom, sketchRect, boxImage, PAD };
	if (typeof module === 'object' && module.exports) {
		module.exports = api;
	} else {
		root.nexusChalk = api;
	}
})(typeof window === 'undefined' ? globalThis : window);
