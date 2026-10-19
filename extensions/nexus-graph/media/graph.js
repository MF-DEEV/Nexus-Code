/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// @ts-check
(function () {
	const vscode = acquireVsCodeApi();

	const SLOT_TOKENS = [
		['--vscode-charts-blue', '#59a4f9'],
		['--vscode-symbolIcon-classForeground', '#ee9d28'],
		['--vscode-charts-green', '#89d185'],
		['--vscode-charts-purple', '#b180d7'],
	];
	const NEUTRAL_TOKEN = ['--vscode-descriptionForeground', '#9d9d9d'];
	const NARROW_WIDTH = 230;
	const MAX_LIST_ROWS = 12;
	const FIT_PADDING = 24;
	const READABLE_ZOOM = 0.85;
	const MAX_FIT_ZOOM = 1.4;
	const ZOOM_STEP = 1.4;
	const MAX_FOCUS_DEPTH = 4;
	const MAX_GROUP_DEPTH = 3;

	const element = id => /** @type {HTMLElement} */ (document.getElementById(id));
	const stage = element('stage');
	const graphEl = element('graph');
	const overlayEl = element('overlay');
	const bannerEl = element('banner');
	const bannerTextEl = element('bannerText');
	const bannerDismissEl = element('bannerDismiss');
	const searchEl = /** @type {HTMLInputElement} */ (document.getElementById('search'));
	const searchCountEl = element('searchCount');
	const controlsEl = element('controls');
	const scopeChipEl = element('scopeChip');
	const scopeNameEl = element('scopeName');
	const focusChipEl = element('focusChip');
	const depthStepperEl = element('depthStepper');
	const depthValueEl = element('depthValue');
	const groupStepperEl = element('groupStepper');
	const groupValueEl = element('groupValue');
	const cycleChipEl = element('cycleChip');
	const cycleCountEl = element('cycleCount');
	const detachedChipEl = element('detachedChip');
	const detachedCountEl = element('detachedCount');
	const legendPanelEl = element('legendPanel');
	const sheetEl = element('sheet');
	const sheetNameEl = element('sheetName');
	const sheetPathEl = element('sheetPath');
	const sheetMeasuresEl = element('sheetMeasures');
	const sheetBodyEl = element('sheetBody');
	const sheetOpenEl = element('sheetOpen');
	const sheetCloseEl = element('sheetClose');
	const statusTextEl = element('statusText');
	const rearrangeEl = element('statusRearrange');
	const announcerEl = element('announcer');

	// Animate UI's helpers (nexusMotion.js): the pill under the chosen level of detail slides between
	// the two, as `primitives-animate-tabs` does, and the graph's own camera moves are held to nothing
	// where the reader asked for less motion - Cytoscape's animations see neither switch otherwise.
	const motion = /** @type {any} */ (window).nexusMotion;
	const segmentedEl = /** @type {HTMLElement | null} */ (controlsEl.querySelector('.segmented'));
	const modeIndicator = motion && segmentedEl ? new motion.SlidingIndicator(segmentedEl, 'segmented-indicator', 'tabs') : undefined;
	// One highlight under the hovered row of the legend and of the sheet's file list, as under the
	// rows of every list a menu holds (`primitives-effects-highlight`).
	if (motion) {
		motion.highlight(legendPanelEl, { item: '.row', className: 'row-highlight' });
		motion.highlight(sheetBodyEl, { item: '.file-list button', className: 'row-highlight' });
	}
	/** @param {number} ms */
	const moving = ms => (motion && !motion.enabled() ? 0 : ms);

	/** @type {any} */
	let cy;
	/** @type {any} */
	let model;
	let request = { mode: 'files', groupDepth: 1, focusDepth: 2, showDetached: false, follow: false, scope: undefined };
	let selectedId;
	let hoveredId;
	let searchText = '';
	let legendFolder;
	let legendExpanded = false;
	let cycleIndex = -1;
	/** @type {Set<string> | undefined} */
	let externalFilter;
	let externalFilterLabel = '';
	/** @type {{ message: string, frames: { id: string, line: number }[] } | undefined} */
	let errorPath;
	let preserveViewport = false;
	let places = {};

	function themeColor(token, fallback) {
		const value = getComputedStyle(document.body).getPropertyValue(token).trim();
		return value || fallback;
	}

	function slotColor(slot) {
		const token = slot >= 0 && slot < SLOT_TOKENS.length ? SLOT_TOKENS[slot] : NEUTRAL_TOKEN;
		return themeColor(token[0], token[1]);
	}

	function announce(text) {
		announcerEl.textContent = text;
	}

	function post(message) {
		vscode.postMessage(message);
	}

	function requestView(changes) {
		// What a drag left moving is written down under the view it was made in, before the view
		// changes: written after, it lands under the new view's key and in its layout.
		stopPull();
		request = Object.assign({}, request, changes);
		preserveViewport = false;
		post({
			type: 'view',
			mode: request.mode,
			groupDepth: request.groupDepth,
			focusDepth: request.focusDepth,
			showDetached: request.showDetached,
			follow: request.follow,
			scope: request.scope,
			surfaceWidth: stage.clientWidth,
		});
	}

	function showOverlay(title, body, spinner) {
		overlayEl.innerHTML = '';
		if (spinner) {
			const dot = document.createElement('div');
			dot.className = 'spinner';
			overlayEl.appendChild(dot);
		}
		const heading = document.createElement('div');
		heading.className = 'title';
		heading.textContent = title;
		overlayEl.appendChild(heading);
		if (body) {
			const detail = document.createElement('div');
			detail.className = 'body';
			detail.textContent = body;
			overlayEl.appendChild(detail);
		}
		overlayEl.classList.remove('hidden');
	}

	function hideOverlay() {
		overlayEl.classList.add('hidden');
	}

	/** `a, b and c`. */
	function listOf(items) {
		return items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
	}

	function showBanner(kind, text, dismissable) {
		bannerEl.className = kind;
		bannerTextEl.textContent = text;
		bannerDismissEl.classList.toggle('hidden', !dismissable);
		bannerEl.classList.remove('hidden');
	}

	function hideBanner() {
		bannerEl.classList.add('hidden');
	}

	// Chalk (media/chalk.js): every box is drawn by hand, as on the Nexus Code site, so a node's
	// border is an image over it rather than Cytoscape's ruled one. Which colour and weight the hand
	// uses is decided here from the node's state, strongest state first, and every selector that
	// changes the state names the image again: Cytoscape only recomputes the properties of the
	// selectors that started or stopped matching, so a state that left the image out would keep the
	// old stroke.
	const chalk = /** @type {any} */ (window).nexusChalk;
	const CHALK_PAD = chalk ? chalk.PAD : 0;

	function graphStyle() {
		const foreground = themeColor('--vscode-foreground', '#cccccc');
		const surface = themeColor('--vscode-editorWidget-background', '#252526');
		const line = themeColor('--vscode-foreground', '#cccccc');
		const accent = themeColor('--vscode-focusBorder', '#007fd4');
		const warn = themeColor('--vscode-editorWarning-foreground', '#cca700');
		const danger = themeColor('--vscode-editorError-foreground', '#f14c4c');
		const highlight = themeColor('--vscode-list-highlightForeground', accent);
		// The site letters its boxes in a monospace; the editor's own is the one the reader chose.
		// Cytoscape rejects the whole font-family for one name it cannot read - single quotes, a dot, a
		// plus, anything not ASCII - and quietly falls back to its default, so names quoted that way are
		// requoted and the ones it would refuse are left out.
		const fontFamily = themeColor('--vscode-editor-font-family', 'monospace')
			.split(',')
			.map(name => name.trim().replace(/'/g, '"'))
			.filter(name => /^[\w\- "]+$/.test(name) && name !== 'monospace')
			.concat('monospace')
			.join(', ');

		/** The stroke a node's hand takes, from the strongest state it is in. */
		function stroke(ele) {
			const base = ele.data('important') ? 1.3 : 1;
			if (ele.hasClass('crash')) {
				return { color: danger, weight: 2 };
			}
			if (ele.grabbed()) {
				return { color: foreground, weight: 1.8 };
			}
			if (ele.hasClass('selected')) {
				return { color: foreground, weight: 1.6 };
			}
			if (ele.hasClass('cycle-active')) {
				return { color: warn, weight: 1.8 };
			}
			if (ele.hasClass('match')) {
				return { color: highlight, weight: 1.5 };
			}
			if (ele.hasClass('upstream')) {
				return { color: accent, weight: 1.4 };
			}
			if (ele.hasClass('downstream')) {
				return { color: highlight, weight: 1.4 };
			}
			if (ele.data('isFocus')) {
				return { color: accent, weight: 1.5 };
			}
			if (ele.data('inCycle')) {
				return { color: warn, weight: 1.4 };
			}
			return { color: ele.data('accent'), weight: base };
		}

		function border(ele) {
			if (!chalk) {
				return 'none';
			}
			const { color, weight } = stroke(ele);
			return chalk.boxImage({ id: ele.id(), width: ele.data('width'), height: ele.data('height'), color, weight, dashed: !!ele.data('external') });
		}
		const hand = { 'background-image': border };

		return [
			{
				selector: 'node',
				style: {
					'shape': 'round-rectangle',
					'corner-radius': 4,
					'width': 'data(width)',
					'height': 'data(height)',
					'background-color': surface,
					'background-opacity': 1,
					'border-width': 0,
					'background-image': border,
					'background-width': ele => ele.data('width') + CHALK_PAD * 2,
					'background-height': ele => ele.data('height') + CHALK_PAD * 2,
					'background-clip': 'none',
					'background-image-containment': 'over',
					'background-image-smoothing': 'yes',
					'bounds-expansion': CHALK_PAD,
					'label': 'data(label)',
					'color': foreground,
					'font-size': 'data(fontSize)',
					'font-family': fontFamily,
					'text-valign': 'center',
					'text-halign': 'center',
					'text-wrap': 'none',
					'min-zoomed-font-size': 6,
				},
			},
			{
				selector: 'node[?important]',
				style: { 'font-weight': 'bold' },
			},
			{
				selector: 'node[?external]',
				style: { 'background-opacity': 0.35 },
			},
			{
				selector: 'edge',
				style: {
					'width': 'data(width)',
					'line-color': line,
					'line-cap': 'round',
					// The site's wires: out of the bottom of the importer and into the top of what it
					// imports, turning on a curve rather than cutting across, and with no arrowhead -
					// importers sit above, so the drawing already reads downward.
					// Cytoscape's own taxi routing was tried and sends a wire that cannot turn in the gap
					// round the outside of the drawing; the S is worked out per wire in `bendEdges`.
					'target-arrow-color': line,
					'target-arrow-shape': 'none',
					'curve-style': 'unbundled-bezier',
					'control-point-distances': 'data(bend)',
					'control-point-weights': 'data(bendAt)',
					'edge-distances': 'endpoints',
					'source-endpoint': '0% 50%',
					'target-endpoint': '0% -50%',
					'opacity': 0.24,
				},
			},
			{
				selector: 'edge[?backward]',
				style: {
					'source-endpoint': '0% -50%',
					'target-endpoint': '0% 50%',
					'line-style': 'dashed',
					'line-dash-pattern': [4, 3],
					'line-color': warn,
					'target-arrow-color': warn,
					'opacity': 0.85,
				},
			},
			{
				// Only types cross it: dotted, so what holds at run time reads as the solid lines.
				selector: 'edge[?typeOnly]',
				style: { 'line-style': 'dotted', 'line-dash-pattern': [1, 3] },
			},
			{
				selector: 'node.dim',
				style: { 'opacity': 0.16 },
			},
			{
				selector: 'edge.dim',
				style: { 'opacity': 0.06 },
			},
			{
				selector: 'node.match',
				style: Object.assign({ 'color': highlight, 'font-weight': 'bold' }, hand),
			},
			{
				selector: 'node.selected',
				style: Object.assign({ 'z-index': 40 }, hand),
			},
			{
				selector: 'node.upstream',
				style: Object.assign({ 'z-index': 30 }, hand),
			},
			{
				selector: 'node.downstream',
				style: Object.assign({ 'z-index': 30 }, hand),
			},
			{
				selector: 'edge.upstream',
				style: { 'line-color': accent, 'target-arrow-color': accent, 'opacity': 0.9, 'width': 1.6, 'z-index': 30 },
			},
			{
				selector: 'edge.downstream',
				style: { 'line-color': highlight, 'target-arrow-color': highlight, 'opacity': 0.9, 'width': 1.6, 'z-index': 30 },
			},
			{
				selector: 'node.crash',
				style: Object.assign({ 'color': danger, 'z-index': 60 }, hand),
			},
			{
				selector: 'edge.crash',
				style: { 'line-color': danger, 'target-arrow-color': danger, 'line-style': 'dashed', 'width': 2, 'opacity': 1, 'z-index': 60 },
			},
			{
				selector: 'node:grabbed',
				style: Object.assign({ 'z-index': 70 }, hand),
			},
			{
				selector: 'node.cycle-active',
				style: Object.assign({ 'z-index': 50 }, hand),
			},
		];
	}

	// --- how a dragged node moves, and what it moves --------------------------------------------
	//
	// A box is handled as a thing with weight (media/graphPhysics.js). While it is held it is where
	// the pointer is. Let go while moving, it carries on and slows as Motion's dragged things do, and
	// is caught by a spring at the edge of the surface rather than thrown out of sight; let go still,
	// it stays put. Its neighbours are not welded to it, they are sprung to where the drag has taken
	// them - each pulled towards its own place plus the drag, by how much src/pure/physics.ts says,
	// asked for when the drag starts because only the integration can be here: a spring is stepped
	// every frame and no round trip survives that. Whatever it passes over steps aside, and whatever
	// that one is pushed into steps aside in turn, and each springs back to its place once the way is
	// clear - so a box can be carried across the drawing without leaving a pile behind it, and only
	// what it is put down on stays moved. Thrown, it stops at the first box it hits: an inelastic
	// knock, rather than a plough through every row below it. Bigger boxes are heavier.

	const physics = /** @type {any} */ (window).nexusGraphPhysics;
	/** Below this, in graph units and units per second, a node has arrived and the loop can stop. */
	const PULL_REST = 0.1;
	const PULL_REST_SPEED = 2;
	/** How much of the drag's last moments is kept to measure the speed it is let go at, in ms. */
	const PULL_SAMPLE_SPAN = 200;

	/**
	 * @typedef {{ x: { x: number, v: number }, y: { x: number, v: number } }} Body
	 * @type {{ id: string, origin: {x:number,y:number}, origins: Record<string,{x:number,y:number}>, weights: Record<string,number> | undefined, bodies: Record<string, Body>, slack: Map<string, {x:number,y:number}>, delta: {x:number,y:number}, dragging: boolean, samples: {x:number,y:number,t:number}[], glide: any, last: number | undefined } | undefined}
	 */
	let pull;
	let pullFrame;

	/** Ends a drag's motion now: settled where it was headed, and its frame let go. */
	function stopPull() {
		if (cy) {
			settlePull();
		}
		if (pullFrame !== undefined) {
			cancelAnimationFrame(pullFrame);
			pullFrame = undefined;
		}
	}

	function schedulePull() {
		if (pullFrame === undefined) {
			pullFrame = requestAnimationFrame(stepPull);
		}
	}

	function beginPull(node) {
		// A grab while the last drag is still settling - or while the box is still gliding - is a
		// catch: that one is finished where it stands rather than abandoned, or its nodes would keep
		// the positions and lose the record of them.
		settlePull();
		const origins = {};
		for (const one of cy.nodes()) {
			const at = one.position();
			origins[one.id()] = { x: at.x, y: at.y };
		}
		pull = {
			id: node.id(), origin: origins[node.id()], origins, weights: undefined, bodies: {}, slack: new Map(),
			delta: { x: 0, y: 0 }, dragging: true, samples: [], glide: undefined, last: undefined,
		};
		post({ type: 'pull', id: node.id() });
	}

	function receivePull(id, weights) {
		if (pull && pull.id === id) {
			pull.weights = weights;
			schedulePull();
		}
	}

	function aimPull(node) {
		if (!pull || node.id() !== pull.id) {
			return;
		}
		const at = node.position();
		const now = performance.now();
		pull.samples.push({ x: at.x, y: at.y, t: now });
		while (pull.samples.length > 2 && now - pull.samples[0].t > PULL_SAMPLE_SPAN) {
			pull.samples.shift();
		}
		schedulePull();
	}

	/** Where a node is headed before anything is in its way: its own place plus its share of the drag. */
	function restingPlace(id) {
		const origin = pull.origins[id];
		const weight = (pull.weights && pull.weights[id]) || 0;
		return { x: origin.x + pull.delta.x * weight, y: origin.y + pull.delta.y * weight };
	}

	/**
	 * How far two boxes were already inside the room the shove keeps between them before anything
	 * moved - a crowded row the layout packed tight. Only what goes deeper than that is pushed, or
	 * grabbing a box would push its neighbours apart before it had been moved at all. Measured, not
	 * a yes or no: a pair let off altogether passed through each other however deep they went, and a
	 * box dropped against another rests a fraction inside the gap, so every drop made such a pair.
	 */
	function slackAtRest(a, b) {
		const key = a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
		let slack = pull.slack.get(key);
		if (slack === undefined) {
			const first = cy.getElementById(a);
			const second = cy.getElementById(b);
			const at = pull.origins[a];
			const other = pull.origins[b];
			const push = physics.shove(
				{ x: at.x, y: at.y, w: first.data('width'), h: first.data('height') },
				{ x: other.x, y: other.y, w: second.data('width'), h: second.data('height') },
			);
			slack = { x: Math.abs(push.x), y: Math.abs(push.y) };
			pull.slack.set(key, slack);
		}
		return slack;
	}

	/** How many times a box that stepped aside may push the next one: enough for a crowded row. */
	const SHOVE_ROUNDS = 3;

	/**
	 * Where every node is headed this frame: its resting place, moved out of the way of the dragged
	 * box and of whatever that box pushed. Worked out afresh every frame from the resting places, so a
	 * box that the drag has moved on from is headed home again. `hit` says whether the dragged box
	 * itself touched anything.
	 */
	function placesClearOf(mover) {
		/** @type {Map<string, {x:number,y:number,w:number,h:number}>} */
		const boxes = new Map();
		for (const node of cy.nodes()) {
			const id = node.id();
			if (id !== pull.id && pull.origins[id]) {
				const place = restingPlace(id);
				boxes.set(id, { id, x: place.x, y: place.y, w: node.data('width'), h: node.data('height') });
			}
		}
		let hit = false;
		// The neighbours the drag carries are solid too, the nearest first: a box pulled along does not
		// slide over the row it is pulled into any more than the dragged one does.
		const carried = Object.keys(pull.weights || {})
			.filter(id => boxes.has(id))
			.sort((a, b) => pull.weights[b] - pull.weights[a])
			.map(id => boxes.get(id));
		let pushers = [mover, ...carried];
		for (let round = 0; round < SHOVE_ROUNDS && pushers.length > 0; round++) {
			const pushed = [];
			for (const pusher of pushers) {
				for (const box of boxes.values()) {
					if (box === pusher) {
						continue;
					}
					// The arithmetic first: most pairs are nowhere near each other, and the slack is
					// a lookup that a drawing of a thousand boxes cannot afford for every pair, every frame.
					let push = physics.shove(pusher, box);
					if (push.x !== 0 || push.y !== 0) {
						push = physics.shove(pusher, box, slackAtRest(pusher.id, box.id));
					}
					if (push.x !== 0 || push.y !== 0) {
						box.x += push.x;
						box.y += push.y;
						pushed.push(box);
						hit = hit || pusher === mover;
					}
				}
			}
			pushers = pushed;
		}
		// A box pushed by one that was itself pushed on afterwards can be left aside with nothing in
		// its way any more: whatever has room at home goes home.
		for (const box of boxes.values()) {
			const home = restingPlace(box.id);
			if (box.x === home.x && box.y === home.y) {
				continue;
			}
			const there = { id: box.id, x: home.x, y: home.y, w: box.w, h: box.h };
			const blocked = [mover, ...boxes.values()].some(other => {
				if (other === box) {
					return false;
				}
				const push = physics.shove(other, there);
				return (push.x !== 0 || push.y !== 0) && (() => {
					const left = physics.shove(other, there, slackAtRest(other.id, box.id));
					return left.x !== 0 || left.y !== 0;
				})();
			});
			if (!blocked) {
				box.x = home.x;
				box.y = home.y;
			}
		}
		return { boxes, hit };
	}

	/** The part of the drawing the reader can see, as the range a node's centre may glide over. */
	function glideBounds(node) {
		const extent = cy.extent();
		const insetX = node.data('width') / 2 + 4;
		const insetY = node.data('height') / 2 + 4;
		const x1 = extent.x1 + insetX;
		const x2 = extent.x2 - insetX;
		const y1 = extent.y1 + insetY;
		const y2 = extent.y2 - insetY;
		// A surface narrower than the box: its middle is the only place it can be caught.
		return {
			x1: x1 <= x2 ? x1 : (extent.x1 + extent.x2) / 2,
			x2: x1 <= x2 ? x2 : (extent.x1 + extent.x2) / 2,
			y1: y1 <= y2 ? y1 : (extent.y1 + extent.y2) / 2,
			y2: y1 <= y2 ? y2 : (extent.y1 + extent.y2) / 2,
		};
	}

	function stepPull(now) {
		pullFrame = undefined;
		if (!pull) {
			return;
		}
		const dragged = cy.getElementById(pull.id);
		if (!dragged || dragged.length === 0) {
			settlePull();
			return;
		}
		const seconds = pull.last === undefined ? 1 / 60 : Math.min(0.05, Math.max(0, (now - pull.last) / 1000));
		pull.last = now;
		// Where the reader asked for less motion nothing glides or trails: every node is simply where
		// the physics would have left it.
		const still = !!motion && !motion.enabled();
		let moving = pull.dragging;

		if (!pull.dragging && pull.glide) {
			const at = physics.stepGlide(pull.glide, seconds * 1000);
			dragged.position({ x: at.x, y: at.y });
			if (at.done) {
				pull.glide = undefined;
			} else {
				moving = true;
			}
		}

		const at = dragged.position();
		pull.delta = { x: at.x - pull.origin.x, y: at.y - pull.origin.y };
		const mover = { id: pull.id, x: at.x, y: at.y, w: dragged.data('width'), h: dragged.data('height') };
		const { boxes, hit } = placesClearOf(mover);
		if (hit && pull.glide) {
			pull.glide = undefined;
		}

		cy.batch(() => {
			for (const [id, box] of boxes) {
				const node = cy.getElementById(id);
				const body = pull.bodies[id];
				const resting = restingPlace(id);
				const displaced = box.x !== resting.x || box.y !== resting.y || (pull.weights && pull.weights[id]);
				// Only what the drag reaches is stepped; the rest of the drawing is not touched at all.
				if (!body && !displaced) {
					continue;
				}
				if (still) {
					// Remembered all the same, so a box that stepped aside is put back once the way is clear.
					pull.bodies[id] = body || { x: { x: box.x, v: 0 }, y: { x: box.y, v: 0 } };
					node.position({ x: box.x, y: box.y });
					continue;
				}
				const current = node.position();
				const state = body || (pull.bodies[id] = { x: { x: current.x, v: 0 }, y: { x: current.y, v: 0 } });
				const mass = physics.massOf(box.w, box.h);
				physics.springStep(state.x, box.x, seconds, physics.MOVE, mass);
				physics.springStep(state.y, box.y, seconds, physics.MOVE, mass);
				node.position({ x: state.x.x, y: state.y.x });
				if (Math.abs(box.x - state.x.x) > PULL_REST || Math.abs(box.y - state.y.x) > PULL_REST
					|| Math.abs(state.x.v) > PULL_REST_SPEED || Math.abs(state.y.v) > PULL_REST_SPEED) {
					moving = true;
				}
			}
		});

		if (moving) {
			schedulePull();
		} else {
			settlePull();
		}
	}

	function releasePull() {
		if (!pull) {
			return;
		}
		pull.dragging = false;
		const node = cy.getElementById(pull.id);
		const still = !!motion && !motion.enabled();
		if (!still && node && node.length > 0) {
			const velocity = physics.releaseVelocity(pull.samples, performance.now());
			if (velocity.x !== 0 || velocity.y !== 0) {
				pull.glide = physics.glide(node.position(), velocity, glideBounds(node));
			}
		}
		schedulePull();
	}

	/** Writes down where everything this drag touched ended up, and only what actually moved. */
	function settlePull() {
		if (!pull) {
			return;
		}
		// Settled before it came to rest - by another grab (a click is one), a change of view, or the
		// drawing being replaced - whatever was still on its way is put where it was going, so a box
		// the drag only passed over is not written down wherever it happened to be. The dragged box
		// itself stays where it stands: a glide that is grabbed is caught.
		const dragged = cy.getElementById(pull.id);
		if (dragged && dragged.length > 0 && Object.keys(pull.bodies).length > 0) {
			const at = dragged.position();
			pull.delta = { x: at.x - pull.origin.x, y: at.y - pull.origin.y };
			const { boxes } = placesClearOf({ id: pull.id, x: at.x, y: at.y, w: dragged.data('width'), h: dragged.data('height') });
			cy.batch(() => {
				for (const id of Object.keys(pull.bodies)) {
					const box = boxes.get(id);
					if (box) {
						cy.getElementById(id).position({ x: box.x, y: box.y });
					}
				}
			});
		}
		const settling = pull;
		pull = undefined;
		const moved = [];
		const touched = new Set([settling.id, ...Object.keys(settling.weights || {}), ...Object.keys(settling.bodies)]);
		for (const id of touched) {
			const node = cy.getElementById(id);
			const origin = settling.origins[id];
			if (!node || node.length === 0 || !origin) {
				continue;
			}
			const at = node.position();
			if (Math.abs(at.x - origin.x) < 0.5 && Math.abs(at.y - origin.y) < 0.5) {
				continue;
			}
			const point = { x: Math.round(at.x), y: Math.round(at.y) };
			places[id] = point;
			moved.push({ id, x: point.x, y: point.y });
		}
		if (moved.length > 0) {
			renderStatus();
			post({ type: 'moveNodes', moved });
		}
	}

	// --- the wires' S ------------------------------------------------------------------------------
	//
	// The site draws a wire as a cubic from the bottom of the importer to the top of what it imports,
	// with both ends leaving straight down: `C a.x ay+dy, b.x by-dy`. Cytoscape bends an edge by
	// control points given as a distance off the straight line and a share along it, so the two
	// control points of that cubic are put into those terms here, and again whenever an end moves.

	/** The site's pull on the bend: half the drop, never less than this. */
	const BEND_MIN = 20;

	function bendOf(edge) {
		const source = edge.source();
		const target = edge.target();
		const up = !!edge.data('backward');
		const from = source.position();
		const to = target.position();
		// The ends are where the endpoints put them: out of the bottom, into the top, or the reverse
		// for a wire that runs back up.
		const ax = from.x;
		const ay = from.y + (up ? -1 : 1) * source.data('height') / 2;
		const bx = to.x;
		const by = to.y + (up ? 1 : -1) * target.data('height') / 2;
		const dx = bx - ax;
		const dy = by - ay;
		const length2 = dx * dx + dy * dy;
		if (length2 < 1) {
			return { bend: [0, 0], bendAt: [0.33, 0.67] };
		}
		const reach = Math.max(BEND_MIN, Math.abs(dy) / 2) * (up ? -1 : 1);
		const points = [{ x: ax, y: ay + reach }, { x: bx, y: by - reach }];
		const length = Math.sqrt(length2);
		return {
			// Cytoscape measures the distance along (-dy, dx) off the line between the endpoints.
			bend: points.map(p => ((p.y - ay) * dx - (p.x - ax) * dy) / length),
			bendAt: points.map(p => Math.min(0.98, Math.max(0.02, ((p.x - ax) * dx + (p.y - ay) * dy) / length2))),
		};
	}

	/** Edges whose ends moved since the wires were last bent. */
	const unbent = new Set();
	let bendFrame;

	function bendEdges(edges) {
		for (const edge of edges) {
			if (edge.removed()) {
				continue;
			}
			const { bend, bendAt } = bendOf(edge);
			edge.data({ bend, bendAt });
		}
	}

	function scheduleBend(edges) {
		edges.forEach(edge => unbent.add(edge));
		if (bendFrame === undefined) {
			bendFrame = requestAnimationFrame(() => {
				bendFrame = undefined;
				const edges = [...unbent];
				unbent.clear();
				if (cy) {
					cy.batch(() => bendEdges(edges));
				}
			});
		}
	}

	function buildElements(next) {
		const nodes = next.nodes.map(node => ({
			data: {
				id: node.id,
				label: node.label,
				title: node.title,
				width: node.width,
				height: node.height,
				fontSize: node.fontSize,
				accent: slotColor(node.slot),
				slot: node.slot,
				folder: node.folder,
				fanIn: node.fanIn,
				fanOut: node.fanOut,
				fileCount: node.fileCount,
				important: node.tier >= 2,
				inCycle: node.inCycle,
				isFocus: node.isFocus,
				kind: node.kind,
				external: node.external,
			},
			position: { x: node.x, y: node.y },
		}));
		const edges = next.edges.map(edge => ({
			data: {
				id: edge.id,
				source: edge.source,
				target: edge.target,
				width: Math.min(3.5, 0.9 + Math.log2(Math.max(1, edge.weight)) * 0.7),
				bend: [0, 0],
				bendAt: [0.33, 0.67],
				backward: edge.backward,
				inCycle: edge.inCycle,
				typeOnly: edge.typeOnly,
			},
		}));
		return nodes.concat(edges);
	}

	function applyModel(next) {
		model = next;
		request = Object.assign({}, request, {
			// Files that overflowed to folders are still what was asked for: Focus and the steppers
			// go on asking for files, which is what the banner tells the reader to try.
			mode: next.overflow && !next.overflow.collapsed ? request.mode : next.mode,
			groupDepth: next.groupDepth,
			focusDepth: next.focusDepth,
			scope: next.scope,
		});

		const viewport = cy && preserveViewport ? { pan: cy.pan(), zoom: cy.zoom() } : undefined;
		if (cy) {
			// Whatever was still springing belongs to a drawing that is about to stop existing.
			stopPull();
			cy.destroy();
			cy = undefined;
		}

		renderChrome();
		renderLegend();
		renderStatus();

		if (next.nodes.length === 0 && next.detached.length === 0) {
			showOverlay(
				next.stats.totalFiles === 0 ? 'Nothing to map yet' : 'Nothing matches this view',
				next.stats.totalFiles === 0
					? `No source files the graph reads were found in this workspace. It reads ${listOf(next.languages || [])}.`
					: 'Widen the depth, clear the scope, or switch to Modules.',
				false,
			);
			closeSheet();
			return;
		}
		hideOverlay();

		cy = cytoscape({
			container: graphEl,
			elements: buildElements(next),
			style: graphStyle(),
			layout: { name: 'preset' },
			minZoom: 0.08,
			maxZoom: 3,
			boxSelectionEnabled: false,
			selectionType: 'single',
		});

		cy.batch(() => {
			for (const node of cy.nodes()) {
				const place = places[node.id()];
				if (place) {
					node.position({ x: place.x, y: place.y });
				}
			}
		});

		cy.batch(() => bendEdges(cy.edges()));
		cy.on('position', 'node', event => scheduleBend(event.target.connectedEdges()));

		cy.on('grab', 'node', event => {
			graphEl.style.cursor = 'grabbing';
			beginPull(event.target);
		});
		cy.on('drag', 'node', event => aimPull(event.target));
		cy.on('free', 'node', () => {
			graphEl.style.cursor = '';
			releasePull();
		});
		cy.on('tap', 'node', event => selectNode(event.target.id(), { reveal: false }));
		cy.on('dbltap', 'node', event => activateNode(event.target.id()));
		cy.on('tap', event => {
			if (event.target === cy) {
				selectNode(undefined, { reveal: false });
			}
		});
		cy.on('mouseover', 'node', event => {
			hoveredId = event.target.id();
			graphEl.style.cursor = 'grab';
			updateHighlight();
		});
		cy.on('mouseout', 'node', () => {
			hoveredId = undefined;
			graphEl.style.cursor = '';
			updateHighlight();
		});

		if (viewport) {
			cy.zoom(viewport.zoom);
			cy.pan(viewport.pan);
		} else {
			openAtReadableZoom();
		}

		if (selectedId && cy.getElementById(selectedId).empty()) {
			selectedId = undefined;
			closeSheet();
		}
		if (errorPath) {
			paintErrorPath();
		}
		updateHighlight();
		announce(`${next.stats.shownNodes} nodes, ${next.stats.shownEdges} dependencies shown.`);
	}

	function fit() {
		if (!cy || cy.nodes().length === 0) {
			return;
		}
		cy.fit(undefined, FIT_PADDING);
		if (cy.zoom() > MAX_FIT_ZOOM) {
			cy.zoom(MAX_FIT_ZOOM);
			cy.center();
		}
	}

	function openAtReadableZoom() {
		if (!cy || cy.nodes().length === 0) {
			return;
		}
		cy.fit(undefined, FIT_PADDING);
		const fitted = cy.zoom();
		if (fitted >= READABLE_ZOOM) {
			if (fitted > MAX_FIT_ZOOM) {
				cy.zoom(MAX_FIT_ZOOM);
				cy.center();
			}
			return;
		}
		cy.zoom(READABLE_ZOOM);
		const box = cy.elements().boundingBox();
		const focus = model && model.nodes.find(node => node.isFocus);
		const centreX = focus ? focus.x : box.x1 + box.w / 2;
		cy.pan({
			x: stage.clientWidth / 2 - centreX * READABLE_ZOOM,
			y: FIT_PADDING - box.y1 * READABLE_ZOOM,
		});
	}

	function neighbourSets(id) {
		const upstream = new Set();
		const downstream = new Set();
		if (!model) {
			return { upstream, downstream };
		}
		let frontier = [id];
		while (frontier.length > 0) {
			const next = [];
			for (const current of frontier) {
				for (const edge of model.edges) {
					if (edge.target === current && !upstream.has(edge.source) && edge.source !== id) {
						upstream.add(edge.source);
						next.push(edge.source);
					}
				}
			}
			frontier = next;
		}
		frontier = [id];
		while (frontier.length > 0) {
			const next = [];
			for (const current of frontier) {
				for (const edge of model.edges) {
					if (edge.source === current && !downstream.has(edge.target) && edge.target !== id) {
						downstream.add(edge.target);
						next.push(edge.target);
					}
				}
			}
			frontier = next;
		}
		return { upstream, downstream };
	}

	function updateHighlight() {
		if (!cy) {
			return;
		}
		const active = selectedId || hoveredId;
		const needle = searchText.trim().toLowerCase();

		cy.batch(() => {
			cy.elements().removeClass('dim match selected upstream downstream');

			if (needle) {
				let matched = 0;
				cy.nodes().forEach(node => {
					if (node.id().toLowerCase().includes(needle)) {
						node.addClass('match');
						matched++;
					} else {
						node.addClass('dim');
					}
				});
				cy.edges().addClass('dim');
				searchCountEl.textContent = `${matched}`;
			} else {
				searchCountEl.textContent = '';
			}

			if (legendFolder !== undefined) {
				cy.nodes().forEach(node => {
					if (node.data('folder') !== legendFolder) {
						node.addClass('dim');
					}
				});
			}

			if (externalFilter) {
				cy.nodes().forEach(node => {
					if (!externalFilter.has(node.id())) {
						node.addClass('dim');
					}
				});
			}

			if (active) {
				const node = cy.getElementById(active);
				if (!node.empty()) {
					const { upstream, downstream } = neighbourSets(active);
					cy.elements().addClass('dim');
					node.removeClass('dim').addClass('selected');
					cy.nodes().forEach(other => {
						if (upstream.has(other.id())) {
							other.removeClass('dim').addClass('upstream');
						} else if (downstream.has(other.id())) {
							other.removeClass('dim').addClass('downstream');
						}
					});
					cy.edges().forEach(edge => {
						const source = edge.data('source');
						const target = edge.data('target');
						const isUp = (upstream.has(source) || source === active) && (upstream.has(target) || target === active);
						const isDown = (downstream.has(source) || source === active) && (downstream.has(target) || target === active);
						if (isUp) {
							edge.removeClass('dim').addClass('upstream');
						} else if (isDown) {
							edge.removeClass('dim').addClass('downstream');
						}
					});
				}
			}

			if (errorPath) {
				cy.elements('.crash').removeClass('dim');
			}
		});
	}

	function selectNode(id, options) {
		selectedId = id;
		cycleIndex = -1;
		updateHighlight();
		if (!id) {
			closeSheet();
			return;
		}
		if (options && options.reveal && cy) {
			const node = cy.getElementById(id);
			if (!node.empty()) {
				cy.animate({ center: { eles: node }, duration: moving(180) });
			}
		}
		const node = model && model.nodes.find(candidate => candidate.id === id);
		if (node && node.kind === 'module') {
			renderModuleDetails(node);
			return;
		}
		post({ type: 'describe', id });
	}

	function activateNode(id) {
		const node = model && model.nodes.find(candidate => candidate.id === id);
		if (node && node.kind === 'module') {
			requestView({ mode: 'files', scope: id });
			return;
		}
		post({ type: 'open', id });
	}

	function renderChrome() {
		if (!model) {
			return;
		}
		for (const button of controlsEl.querySelectorAll('[data-mode]')) {
			button.setAttribute('aria-selected', String(button.getAttribute('data-mode') === model.mode));
		}
		modeIndicator?.moveTo(controlsEl.querySelector('[data-mode][aria-selected="true"]'));

		scopeChipEl.classList.toggle('hidden', !model.scope);
		if (model.scope) {
			scopeNameEl.textContent = model.scope === '.' ? 'root' : model.scope;
		}

		focusChipEl.setAttribute('aria-pressed', String(Boolean(request.follow)));
		depthStepperEl.classList.toggle('hidden', !request.follow);
		depthValueEl.textContent = `${model.focusDepth} hop${model.focusDepth === 1 ? '' : 's'}`;
		depthStepperEl.querySelector('[data-step="-1"]').toggleAttribute('disabled', model.focusDepth <= 1);
		depthStepperEl.querySelector('[data-step="1"]').toggleAttribute('disabled', model.focusDepth >= MAX_FOCUS_DEPTH);

		groupStepperEl.classList.toggle('hidden', model.mode !== 'modules');
		groupValueEl.textContent = `depth ${model.groupDepth}`;
		groupStepperEl.querySelector('[data-group="-1"]').toggleAttribute('disabled', model.groupDepth <= 1);
		groupStepperEl.querySelector('[data-group="1"]').toggleAttribute('disabled', model.groupDepth >= MAX_GROUP_DEPTH || !model.canGroupDeeper);

		cycleChipEl.classList.toggle('hidden', model.stats.cycleCount === 0);
		cycleCountEl.textContent = `${model.stats.cycleCount}`;

		detachedChipEl.classList.toggle('hidden', model.stats.detachedCount === 0);
		detachedChipEl.setAttribute('aria-pressed', String(Boolean(request.showDetached)));
		detachedCountEl.textContent = `${model.stats.detachedCount}`;

		const notices = [];
		if (model.overflow) {
			notices.push(model.overflow.collapsed
				? `${model.overflow.files} files is more than the ${model.overflow.limit} drawn at once, so each subfolder is one box. Open one to see its files.`
				: `${model.overflow.files} files is more than the ${model.overflow.limit} drawn at once, so this shows folders. Open one to see its files, or turn on Focus.`);
		}
		if (model.truncated) {
			notices.push(`${model.skippedFiles} source files are past nexusGraph.maxFiles and left out, the last in path order.`);
		}
		if (notices.length > 0) {
			showBanner('warning', notices.join(' '), false);
		} else if (!errorPath && !externalFilter) {
			hideBanner();
		}
	}

	function renderLegend() {
		legendPanelEl.innerHTML = '';
		if (!model || model.legend.length <= 1) {
			legendPanelEl.classList.add('hidden');
			return;
		}
		legendPanelEl.classList.remove('hidden');
		legendPanelEl.classList.toggle('collapsed', !legendExpanded);

		const summary = document.createElement('button');
		summary.type = 'button';
		summary.className = 'legend-summary';
		summary.title = legendExpanded ? 'Hide the folder legend' : 'Show the folder legend';
		summary.setAttribute('aria-expanded', String(legendExpanded));
		for (const entry of model.legend.slice(0, 5)) {
			const dot = document.createElement('span');
			dot.className = 'swatch';
			if (entry.slot >= 0) {
				dot.setAttribute('data-slot', String(entry.slot));
			}
			summary.appendChild(dot);
		}
		summary.addEventListener('click', () => {
			legendExpanded = !legendExpanded;
			renderLegend();
		});
		legendPanelEl.appendChild(summary);

		if (!legendExpanded) {
			return;
		}

		for (const entry of model.legend.slice(0, 8)) {
			const row = document.createElement('button');
			row.className = 'row';
			row.type = 'button';
			row.setAttribute('aria-pressed', String(legendFolder === entry.folder));
			row.title = `${entry.folder} — ${entry.count} file${entry.count === 1 ? '' : 's'}`;

			const swatch = document.createElement('span');
			swatch.className = 'swatch';
			if (entry.slot >= 0) {
				swatch.setAttribute('data-slot', String(entry.slot));
			}
			const name = document.createElement('span');
			name.className = 'name';
			name.textContent = entry.folder === '.' ? 'root' : entry.folder;
			const count = document.createElement('span');
			count.className = 'count';
			count.textContent = `${entry.count}`;

			row.append(swatch, name, count);
			row.addEventListener('click', () => {
				legendFolder = legendFolder === entry.folder ? undefined : entry.folder;
				renderLegend();
				updateHighlight();
			});
			legendPanelEl.appendChild(row);
		}
	}

	function renderStatus() {
		if (!model) {
			return;
		}
		const moduleCount = model.nodes.filter(node => node.kind === 'module').length;
		const fileCount = model.nodes.length - moduleCount;
		const parts = [];
		if (model.mode === 'modules') {
			parts.push(`${moduleCount} module${moduleCount === 1 ? '' : 's'}`, `${model.stats.totalFiles} files`);
		} else if (model.scope) {
			parts.push(`${fileCount} file${fileCount === 1 ? '' : 's'}`);
			if (moduleCount > 0) {
				parts.push(`${moduleCount} linked module${moduleCount === 1 ? '' : 's'}`);
			}
		} else {
			parts.push(`${fileCount} of ${model.stats.totalFiles} files`);
		}
		parts.push(`${model.stats.shownEdges} dep${model.stats.shownEdges === 1 ? '' : 's'}`);
		statusTextEl.textContent = parts.join(' · ');
		rearrangeEl.classList.toggle('hidden', Object.keys(places).length === 0);
	}

	function measure(label, value, alert) {
		const box = document.createElement('span');
		box.className = alert ? 'measure alert' : 'measure';
		const number = document.createElement('span');
		number.className = 'value';
		number.textContent = `${value}`;
		const caption = document.createElement('span');
		caption.textContent = label;
		box.append(number, caption);
		return box;
	}

	function fileList(ids, emptyText, typeOnly) {
		const wrapper = document.createElement('div');
		wrapper.className = 'file-list';
		if (ids.length === 0) {
			const none = document.createElement('div');
			none.className = 'more';
			none.textContent = emptyText;
			wrapper.appendChild(none);
			return wrapper;
		}
		for (const id of ids.slice(0, MAX_LIST_ROWS)) {
			const row = document.createElement('button');
			row.type = 'button';
			row.title = id;
			const swatch = document.createElement('span');
			swatch.className = 'swatch';
			const node = model && model.nodes.find(candidate => candidate.id === id);
			if (node && node.slot >= 0) {
				swatch.setAttribute('data-slot', String(node.slot));
			}
			const label = document.createElement('span');
			label.className = 'label';
			label.textContent = id;
			row.append(swatch, label);
			if (typeOnly && typeOnly.includes(id)) {
				const types = document.createElement('span');
				types.className = 'types';
				types.textContent = 'types';
				row.title = `${id} (types only)`;
				row.appendChild(types);
			}
			row.addEventListener('click', () => {
				if (cy && !cy.getElementById(id).empty()) {
					selectNode(id, { reveal: true });
				} else {
					post({ type: 'open', id });
				}
			});
			wrapper.appendChild(row);
		}
		if (ids.length > MAX_LIST_ROWS) {
			const more = document.createElement('div');
			more.className = 'more';
			more.textContent = `+ ${ids.length - MAX_LIST_ROWS} more`;
			wrapper.appendChild(more);
		}
		return wrapper;
	}

	function renderDetails(description) {
		if (!description) {
			closeSheet();
			return;
		}
		sheetNameEl.textContent = description.label;
		sheetPathEl.textContent = description.id;
		sheetPathEl.title = description.id;

		sheetMeasuresEl.innerHTML = '';
		sheetMeasuresEl.append(
			measure('imported by', description.fanIn, false),
			measure('imports', description.fanOut, false),
		);
		if (description.cycleWith.length > 0) {
			sheetMeasuresEl.appendChild(measure('in a cycle', description.cycleWith.length + 1, true));
		}

		sheetBodyEl.innerHTML = '';
		const importedByTitle = document.createElement('div');
		importedByTitle.className = 'group-title';
		importedByTitle.textContent = 'Imported by';
		const importsTitle = document.createElement('div');
		importsTitle.className = 'group-title';
		importsTitle.textContent = 'Imports';
		sheetBodyEl.append(
			importedByTitle,
			fileList(description.importedBy, 'Nothing imports this file.', description.typeOnly.importedBy),
			importsTitle,
			fileList(description.imports, 'This file imports nothing.', description.typeOnly.imports),
		);

		sheetOpenEl.classList.remove('hidden');
		sheetEl.classList.remove('hidden');
		announce(`${description.label}: imported by ${description.fanIn}, imports ${description.fanOut}.`);
	}

	function renderModuleDetails(node) {
		sheetNameEl.textContent = node.id === '.' ? 'root' : node.id.split('/').pop();
		sheetPathEl.textContent = node.title;
		sheetPathEl.title = node.title;
		sheetMeasuresEl.innerHTML = '';
		sheetMeasuresEl.append(
			measure('files', node.fileCount, false),
			measure('imported by', node.fanIn, false),
			measure('imports', node.fanOut, false),
		);
		sheetBodyEl.innerHTML = '';
		const open = document.createElement('button');
		open.type = 'button';
		open.className = 'sheet-action';
		open.textContent = `Open ${node.fileCount} file${node.fileCount === 1 ? '' : 's'} in this folder`;
		open.addEventListener('click', () => requestView({ mode: 'files', scope: node.id }));
		sheetBodyEl.appendChild(open);
		sheetOpenEl.classList.add('hidden');
		sheetEl.classList.remove('hidden');
		announce(`${node.id}: ${node.fileCount} files, imported by ${node.fanIn} modules.`);
	}

	function closeSheet() {
		sheetEl.classList.add('hidden');
	}

	function paintErrorPath() {
		if (!cy || !errorPath) {
			return;
		}
		cy.remove('.trace');
		cy.elements().removeClass('crash');
		const frames = errorPath.frames.filter(frame => !cy.getElementById(frame.id).empty());
		if (frames.length === 0) {
			return;
		}
		frames.forEach((frame, index) => {
			cy.getElementById(frame.id).addClass('crash');
			const caller = frames[index + 1];
			if (caller && caller.id !== frame.id) {
				const traceId = `trace:${caller.id}->${frame.id}`;
				if (cy.getElementById(traceId).empty()) {
					cy.add({ group: 'edges', data: { id: traceId, source: caller.id, target: frame.id, width: 2 }, classes: 'crash trace' });
				}
			}
		});
		showBanner('error', `${errorPath.message} — ${frames[0].id}:${frames[0].line}`, true);
		let path = cy.collection();
		frames.forEach(frame => { path = path.union(cy.getElementById(frame.id)); });
		cy.animate({ fit: { eles: path, padding: 40 }, duration: moving(260) });
	}

	function clearErrorPath() {
		errorPath = undefined;
		if (cy) {
			cy.remove('.trace');
			cy.elements().removeClass('crash');
		}
		hideBanner();
		renderChrome();
	}

	function stepCycle() {
		if (!model || model.cycles.length === 0 || !cy) {
			return;
		}
		cycleIndex = (cycleIndex + 1) % model.cycles.length;
		const members = model.cycles[cycleIndex];
		cy.elements().removeClass('cycle-active');
		let group = cy.collection();
		for (const id of members) {
			const node = cy.getElementById(id);
			if (!node.empty()) {
				node.addClass('cycle-active');
				group = group.union(node);
			}
		}
		if (group.length > 0) {
			cy.animate({ fit: { eles: group, padding: 60 }, duration: moving(220) });
		}
		announce(`Cycle ${cycleIndex + 1} of ${model.cycles.length}: ${members.join(', ')}.`);
	}

	function moveSelection(direction) {
		if (!model || !selectedId) {
			return;
		}
		const current = model.nodes.find(node => node.id === selectedId);
		if (!current) {
			return;
		}
		let candidates;
		if (direction === 'up') {
			candidates = model.edges.filter(edge => edge.target === selectedId).map(edge => edge.source);
		} else if (direction === 'down') {
			candidates = model.edges.filter(edge => edge.source === selectedId).map(edge => edge.target);
		} else {
			const sameRank = model.nodes.filter(node => Math.abs(node.y - current.y) < 4 && node.id !== current.id);
			const side = sameRank.filter(node => direction === 'left' ? node.x < current.x : node.x > current.x);
			side.sort((a, b) => Math.abs(a.x - current.x) - Math.abs(b.x - current.x));
			candidates = side.map(node => node.id);
		}
		const byId = new Map(model.nodes.map(node => [node.id, node]));
		const reachable = candidates.filter(id => byId.has(id));
		if (reachable.length === 0) {
			return;
		}
		reachable.sort((a, b) => Math.abs(byId.get(a).x - current.x) - Math.abs(byId.get(b).x - current.x));
		selectNode(reachable[0], { reveal: true });
	}

	function updateDensity() {
		document.body.classList.toggle('narrow', document.body.clientWidth < NARROW_WIDTH);
	}

	controlsEl.addEventListener('click', event => {
		const target = /** @type {HTMLElement} */ (event.target);
		const modeButton = target.closest('[data-mode]');
		if (modeButton) {
			const mode = modeButton.getAttribute('data-mode');
			if (mode !== request.mode) {
				requestView({ mode, scope: mode === 'modules' ? undefined : request.scope });
			}
			return;
		}
		const step = target.closest('[data-step]');
		if (step) {
			requestView({ focusDepth: Math.min(MAX_FOCUS_DEPTH, Math.max(1, request.focusDepth + Number(step.getAttribute('data-step')))) });
			return;
		}
		const group = target.closest('[data-group]');
		if (group) {
			requestView({ groupDepth: Math.min(MAX_GROUP_DEPTH, Math.max(1, request.groupDepth + Number(group.getAttribute('data-group')))) });
		}
	});

	focusChipEl.addEventListener('click', () => {
		requestView({ follow: !request.follow });
	});

	detachedChipEl.addEventListener('click', () => {
		requestView({ showDetached: !request.showDetached });
	});

	cycleChipEl.addEventListener('click', stepCycle);

	scopeChipEl.addEventListener('click', () => {
		requestView({ scope: undefined });
	});

	searchEl.addEventListener('input', () => {
		searchText = searchEl.value;
		updateHighlight();
	});

	searchEl.addEventListener('keydown', event => {
		if (event.key === 'Escape') {
			searchEl.value = '';
			searchText = '';
			updateHighlight();
			event.stopPropagation();
		}
	});

	element('zoomIn').addEventListener('click', () => cy && cy.zoom({ level: cy.zoom() * ZOOM_STEP, renderedPosition: { x: stage.clientWidth / 2, y: stage.clientHeight / 2 } }));
	element('zoomOut').addEventListener('click', () => cy && cy.zoom({ level: cy.zoom() / ZOOM_STEP, renderedPosition: { x: stage.clientWidth / 2, y: stage.clientHeight / 2 } }));
	element('zoomFit').addEventListener('click', fit);
	element('statusFit').addEventListener('click', fit);
	rearrangeEl.addEventListener('click', () => {
		places = {};
		preserveViewport = false;
		post({ type: 'rearrange' });
	});

	sheetCloseEl.addEventListener('click', () => selectNode(undefined, { reveal: false }));
	sheetOpenEl.addEventListener('click', () => {
		if (selectedId) {
			post({ type: 'open', id: selectedId });
		}
	});

	bannerDismissEl.addEventListener('click', () => {
		if (errorPath) {
			clearErrorPath();
			post({ type: 'clearErrors' });
		} else if (externalFilter) {
			externalFilter = undefined;
			externalFilterLabel = '';
			hideBanner();
			updateHighlight();
			post({ type: 'clearFilter' });
		}
	});

	document.addEventListener('keydown', event => {
		if (event.target === searchEl) {
			return;
		}
		if ((event.ctrlKey || event.metaKey) && event.key === 'f') {
			searchEl.focus();
			searchEl.select();
			event.preventDefault();
			return;
		}
		if (!selectedId) {
			return;
		}
		const moves = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
		if (moves[event.key]) {
			moveSelection(moves[event.key]);
			event.preventDefault();
		} else if (event.key === 'Enter') {
			activateNode(selectedId);
			event.preventDefault();
		} else if (event.key === 'Escape') {
			selectNode(undefined, { reveal: false });
		}
	});

	window.addEventListener('resize', () => {
		updateDensity();
		if (cy) {
			cy.resize();
		}
	});

	// The chrome's controls are framed by the same hand as the boxes on the canvas: an image laid
	// over each one's edge (`.chalked::before` in graph.css), redrawn when the control changes size,
	// so a chip that grows a count is drawn round again rather than stretched. Not the legend: it
	// scrolls, and a frame laid over a scrolling panel's edge is cut off by it and scrolls away.
	const CHALK_FRAMED = '.search, .segmented, #controls > .chip, #zoom';

	function frameInChalk(el) {
		const width = el.offsetWidth;
		const height = el.offsetHeight;
		if (!chalk || width === 0 || height === 0) {
			return;
		}
		const color = el.classList.contains('warn')
			? themeColor('--vscode-editorWarning-foreground', '#cca700')
			: themeColor('--vscode-foreground', '#cccccc');
		// Named before it is marked, so the hand is decided by the control and not by the class it gains.
		const name = el.dataset.chalk || (el.dataset.chalk = el.id || el.classList[0]);
		el.classList.add('chalked');
		el.style.setProperty('--chalk-frame', `url("${chalk.boxImage({ id: name, width, height, color, weight: 1 })}")`);
		el.style.setProperty('--chalk-inset', `${-(chalk.PAD + el.clientLeft)}px`);
	}

	const chalkFrames = new ResizeObserver(entries => {
		for (const entry of entries) {
			frameInChalk(entry.target);
		}
	});
	for (const el of document.querySelectorAll(CHALK_FRAMED)) {
		chalkFrames.observe(el);
	}

	new MutationObserver(() => {
		if (cy) {
			cy.style(graphStyle());
			cy.nodes().forEach(node => node.data('accent', slotColor(node.data('slot'))));
		}
		for (const el of document.querySelectorAll(CHALK_FRAMED)) {
			frameInChalk(el);
		}
	}).observe(document.body, { attributes: true, attributeFilter: ['class', 'style'] });

	window.addEventListener('message', event => {
		const message = event.data;
		switch (message.type) {
			case 'busy':
				preserveViewport = Boolean(cy);
				showOverlay('Reading the workspace…', 'Scanning imports to build the dependency graph.', true);
				break;
			case 'model':
				if (message.state) {
					request = Object.assign({}, request, message.state);
				}
				stopPull();
				places = message.places || {};
				applyModel(message.model);
				break;
			case 'pull':
				receivePull(message.id, message.weights || {});
				break;
			case 'details':
				if (message.description) {
					renderDetails(message.description);
				}
				break;
			case 'focus':
				preserveViewport = true;
				selectNode(message.id, { reveal: true });
				break;
			case 'errorPath':
				errorPath = { message: message.message, frames: message.frames };
				paintErrorPath();
				break;
			case 'clearErrors':
				clearErrorPath();
				break;
			case 'filter':
				externalFilter = new Set(message.ids);
				externalFilterLabel = message.label;
				showBanner('warning', `Filter: ${externalFilterLabel} (${externalFilter.size})`, true);
				updateHighlight();
				break;
			case 'clearFilter':
				externalFilter = undefined;
				externalFilterLabel = '';
				hideBanner();
				updateHighlight();
				break;
			case 'error':
				showOverlay('Analysis failed', message.message, false);
				break;
		}
	});

	updateDensity();
	showOverlay('Reading the workspace…', 'Scanning imports to build the dependency graph.', true);
	post({ type: 'ready' });
})();
