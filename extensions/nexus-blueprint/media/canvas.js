/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// @ts-check
(function () {
	'use strict';

	const vscode = acquireVsCodeApi();
	const surface = document.getElementById('surface');
	const viewport = document.getElementById('viewport');
	const nodesLayer = document.getElementById('nodes');
	const wiresLayer = document.getElementById('wires');
	const marquee = document.getElementById('marquee');
	const picker = document.getElementById('functions');
	const trail = document.getElementById('trail');
	const status = document.getElementById('status');
	const zoomLabel = document.getElementById('zoom');
	const hint = document.getElementById('hint');
	const empty = document.getElementById('empty');
	const menu = document.getElementById('menu');
	const palette = document.getElementById('palette');
	const paletteSearch = document.getElementById('palette-search');
	const paletteList = document.getElementById('palette-list');

	const GRID = 20;
	const MIN_SCALE = 0.2;
	const MAX_SCALE = 2.5;

	// Surfaces, borders and text come from the editor's own tokens, so the canvas belongs to
	// whatever theme is on. The type colours do not: they have to stay apart from each other to be
	// worth anything, and a theme is under no obligation to keep its chart colours distinct. In
	// this editor's default dark theme --vscode-charts-blue reads #a1a1a1, the same grey as the
	// muted text, which would leave every object wire looking like nothing at all. So these are
	// ours, in a dark set and a light one, chosen by how bright the editor background is.
	const FAMILIES = {
		dark: {
			exec: '#d8d8d8', boolean: '#f07178', integer: '#56d4a0', number: '#a5e075',
			string: '#d2a8ff', object: '#58b0ff', struct: '#ffa657', array: '#e3c04b', unknown: '#8b949e',
		},
		light: {
			exec: '#3a3a3a', boolean: '#cf222e', integer: '#1a7f64', number: '#4a8f1f',
			string: '#8250df', object: '#0969da', struct: '#bc4c00', array: '#9a6700', unknown: '#6e7781',
		},
	};

	/** A node's colour is the colour of what it deals in, so the two sets never drift apart. */
	const KINDS = { entry: 'string', call: 'object', set: 'number', choice: 'array', repeat: 'struct', guard: 'boolean', plain: 'unknown', pure: 'integer' };

	// A node that works a value out rather than doing something. Unreal draws these apart from the
	// nodes execution runs through, and so does this. What says so is the absence of execution
	// pins rather than the kind: an argument that is itself a call is still a call.
	function isValueNode(node) {
		return node.kind !== 'entry'
			&& !node.inputs.some(pin => pin.kind === 'exec')
			&& !node.outputs.some(pin => pin.kind === 'exec');
	}

	function isLight(colour) {
		const match = /rgba?\(([^)]+)\)/.exec(colour);
		if (!match) {
			return false;
		}
		const [r, g, b] = match[1].split(',').map(Number);
		return (0.2126 * r + 0.7152 * g + 0.0722 * b) > 128;
	}

	// What was added, taken away and changed. Unlike the type colours these do come from the editor's
	// own tokens: `editorGutter.addedBackground`, `deletedBackground` and `modifiedBackground` are
	// registered with real values in all four kinds of theme - unlike `diffEditor.insertedLineBackground`,
	// which is null in both high-contrast ones - and they are the colours the editor already uses to
	// say added, removed and changed, so a reader's own theme is right about them. The pair behind
	// each is for a theme that leaves its own token empty. None of them carries the meaning alone:
	// every state has a border style and a mark of its own, because this product's default themes
	// are monochrome and a difference nobody can see in one is not a difference.
	const DIFF_COLOURS = {
		added: ['--vscode-editorGutter-addedBackground', '#57ab5a', '#347d39'],
		removed: ['--vscode-editorGutter-deletedBackground', '#e5534b', '#c93c37'],
		changed: ['--vscode-editorGutter-modifiedBackground', '#539bf5', '#0969da'],
	};

	function resolveFamilies() {
		const root = document.documentElement;
		const light = isLight(getComputedStyle(document.body).backgroundColor);
		const set = FAMILIES[light ? 'light' : 'dark'];
		for (const [family, colour] of Object.entries(set)) {
			root.style.setProperty(`--family-${family}`, colour);
		}
		for (const [kind, family] of Object.entries(KINDS)) {
			root.style.setProperty(`--kind-${kind}`, set[family]);
		}
		for (const [name, [token, dark, pale]] of Object.entries(DIFF_COLOURS)) {
			const theme = getComputedStyle(document.body).getPropertyValue(token).trim();
			root.style.setProperty(`--diff-${name}`, theme || (light ? pale : dark));
		}
	}

	/** Graph coordinates of the viewport's top-left corner, and how magnified it is drawn. */
	const view = { x: 40, y: 40, scale: 1 };
	/** Where each node sits, in graph coordinates. The file says what the nodes are; this is only where. */
	let places = new Map();
	/** Every node the reader has picked out. Moving is a canvas gesture, so several is fine. */
	let selection = new Set();
	/** Reroute knots picked out, as `wireIndex:position`; a redraw of the file empties it. */
	let knotSelection = new Set();
	let current;
	/** Rebuilt on every render so dragging a node can repaint only the wires that touch it. */
	let geometry = new Map();

	// --- the view -----------------------------------------------------------------------------

	/**
	 * How long after the last change to the view the drawing is considered still. Long enough that
	 * the steps of one gesture count as one movement, short enough that letting go reads as instant.
	 */
	const SETTLE_MS = 180;
	let settle;

	/** Held in motion for as long as the view keeps changing, and crisp again once it stops. */
	function moving() {
		viewport.classList.add('is-moving');
		clearTimeout(settle);
		settle = setTimeout(() => viewport.classList.remove('is-moving'), SETTLE_MS);
	}

	function applyView() {
		moving();
		viewport.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.scale})`;
		const step = GRID * view.scale;
		surface.style.backgroundSize = `${step}px ${step}px`;
		surface.style.backgroundPosition = `${view.x}px ${view.y}px`;
		zoomLabel.textContent = Math.abs(view.scale - 1) < 0.001 ? '1:1' : `${Math.round(view.scale * 100)}%`;
		drawMinimap();
	}

	/** Capturing a pointer that is no longer down throws; losing the capture is not worth failing over. */
	function capture(element, pointerId) {
		try {
			element.setPointerCapture(pointerId);
		} catch {
			// The listeners below carry the gesture either way.
		}
	}

	function toGraph(clientX, clientY) {
		const rect = surface.getBoundingClientRect();
		return { x: (clientX - rect.left - view.x) / view.scale, y: (clientY - rect.top - view.y) / view.scale };
	}

	function zoomAt(clientX, clientY, factor) {
		const rect = surface.getBoundingClientRect();
		const px = clientX - rect.left;
		const py = clientY - rect.top;
		const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, view.scale * factor));
		if (next === view.scale) {
			return;
		}
		// Keep whatever sits under the pointer exactly where it is.
		view.x = px - (px - view.x) * (next / view.scale);
		view.y = py - (py - view.y) * (next / view.scale);
		view.scale = next;
		applyView();
	}

	surface.addEventListener('wheel', event => {
		event.preventDefault();
		zoomAt(event.clientX, event.clientY, event.deltaY < 0 ? 1.1 : 1 / 1.1);
	}, { passive: false });

	function frameAll(onlyChosen) {
		if (!current || !current.layout.boxes.length) {
			return;
		}
		const rect = surface.getBoundingClientRect();
		let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
		// F frames what is picked out, as in Unreal, and everything when nothing is; Home always all.
		const chosen = onlyChosen ? current.layout.boxes.filter(box => selection.has(box.id)) : [];
		for (const box of chosen.length ? chosen : current.layout.boxes) {
			const at = placeOf(box);
			minX = Math.min(minX, at.x);
			minY = Math.min(minY, at.y);
			maxX = Math.max(maxX, at.x + box.width);
			maxY = Math.max(maxY, at.y + box.height);
		}
		const margin = 40;
		view.scale = Math.max(MIN_SCALE, Math.min(1, (rect.width - margin * 2) / Math.max(1, maxX - minX), (rect.height - margin * 2) / Math.max(1, maxY - minY)));
		view.x = margin - minX * view.scale;
		view.y = margin - minY * view.scale;
		applyView();
	}

	// Left button on empty canvas draws a selection box; the other buttons move the view. That is
	// the split every node editor uses, and it leaves the left button free to mean "choose".
	surface.addEventListener('pointerdown', event => {
		closeMenu();
		if (event.target.closest && event.target.closest('.node')) {
			return;
		}
		event.preventDefault();

		if (event.button === 0) {
			// A press on a wire is the first half of a double-click putting a knot on it. A box
			// started here would capture the pointer and take the double-click for itself.
			if (event.target.classList && event.target.classList.contains('wire-hit')) {
				return;
			}
			startMarquee(event);
			return;
		}

		let moved = false;
		surface.classList.add('is-panning');
		capture(surface, event.pointerId);
		const start = { x: event.clientX, y: event.clientY, viewX: view.x, viewY: view.y };

		const move = moveEvent => {
			if (Math.abs(moveEvent.clientX - start.x) > 2 || Math.abs(moveEvent.clientY - start.y) > 2) {
				moved = true;
			}
			view.x = start.viewX + (moveEvent.clientX - start.x);
			view.y = start.viewY + (moveEvent.clientY - start.y);
			applyView();
		};
		const up = upEvent => {
			surface.removeEventListener('pointermove', move);
			surface.removeEventListener('pointerup', up);
			surface.classList.remove('is-panning');
			// A right button that never moved was a click, and a click there asks for the menu.
			if (!moved && event.button === 2) {
				openMenu(upEvent.clientX, upEvent.clientY, undefined);
			}
		};
		surface.addEventListener('pointermove', move);
		surface.addEventListener('pointerup', up);
	});

	surface.addEventListener('contextmenu', event => event.preventDefault());

	function startMarquee(event) {
		const origin = { x: event.clientX, y: event.clientY };
		// Unreal's three: a plain box replaces the selection, Shift adds what it covers, and Ctrl
		// (Cmd on a Mac) takes it away.
		const removing = event.ctrlKey || event.metaKey;
		const additive = event.shiftKey || removing;
		const before = new Set(selection);
		const knotsBefore = new Set(knotSelection);
		let moved = false;
		capture(surface, event.pointerId);

		const move = moveEvent => {
			moved = moved || Math.abs(moveEvent.clientX - origin.x) > 3 || Math.abs(moveEvent.clientY - origin.y) > 3;
			if (!moved) {
				return;
			}
			const rect = surface.getBoundingClientRect();
			const left = Math.min(origin.x, moveEvent.clientX) - rect.left;
			const top = Math.min(origin.y, moveEvent.clientY) - rect.top;
			const width = Math.abs(moveEvent.clientX - origin.x);
			const height = Math.abs(moveEvent.clientY - origin.y);
			marquee.style.display = 'block';
			marquee.style.left = `${left}px`;
			marquee.style.top = `${top}px`;
			marquee.style.width = `${width}px`;
			marquee.style.height = `${height}px`;

			const a = toGraph(Math.min(origin.x, moveEvent.clientX), Math.min(origin.y, moveEvent.clientY));
			const b = toGraph(Math.max(origin.x, moveEvent.clientX), Math.max(origin.y, moveEvent.clientY));
			selection = new Set(additive ? before : []);
			knotSelection = new Set(additive ? knotsBefore : []);
			for (const [index, points] of Object.entries((!diff && current && current.reroutes) || {})) {
				points.forEach((point, at) => {
					if (point.x > a.x && point.x < b.x && point.y > a.y && point.y < b.y) {
						removing ? knotSelection.delete(`${index}:${at}`) : knotSelection.add(`${index}:${at}`);
					}
				});
			}
			for (const [id, box] of geometry) {
				if (box.x < b.x && a.x < box.x + box.width && box.y < b.y && a.y < box.y + box.height) {
					if (removing) {
						selection.delete(id);
					} else {
						selection.add(id);
					}
				}
			}
			paintSelection();
		};

		const up = () => {
			surface.removeEventListener('pointermove', move);
			surface.removeEventListener('pointerup', up);
			marquee.style.display = 'none';
			if (!moved && !additive) {
				selection = new Set();
				knotSelection = new Set();
				paintSelection();
			}
		};

		surface.addEventListener('pointermove', move);
		surface.addEventListener('pointerup', up);
	}

	// --- drawing ------------------------------------------------------------------------------

	window.addEventListener('message', event => {
		const message = event.data;
		switch (message.type) {
			case 'render':
				document.body.classList.remove('is-empty');
				draw(message);
				break;
			case 'empty':
				// This one used to blank the status, which is where the reason a comparison ended is
				// waiting to be read. A file that loses every drawable function while one is up is
				// exactly when there is most to explain.
				current = undefined;
				nodesLayer.replaceChildren();
				wiresLayer.replaceChildren();
				picker.replaceChildren();
				empty.textContent = message.reason;
				document.body.classList.add('is-empty');
				if (ending && Date.now() > endingUntil) {
					ending = undefined;
				}
				say(ending || '', false);
				break;
			case 'highlight':
				if (message.node) {
					selection = new Set([message.node]);
					paintSelection();
				}
				break;
			case 'refused':
				say(message.reason, true);
				break;
			case 'notice':
				say(message.text, false);
				break;
			case 'tour':
				startTour();
				break;
			case 'review':
				showReview(message.label, message.items);
				break;
			case 'reviewed':
				showItems(message.items);
				break;
			case 'found':
				showHits(message.query, message.hits);
				break;
			case 'diff':
				showDiff(message.diff);
				break;
			case 'diffEnded':
				endDiff(message.reason);
				break;
			case 'placed':
				moveTo(message.places);
				break;
			case 'copied':
				say(message.count === 1 ? '1 statement copied' : `${message.count} statements copied`, false);
				break;
			case 'focus':
				openEditorOn(message.node, message.pin);
				break;
			case 'readings': {
				const waiting = pendingReadings;
				if (!waiting || waiting.node !== message.node || waiting.pin !== message.pin) {
					break;
				}
				pendingReadings = undefined;
				openPalette(waiting.x, waiting.y, message.entries, {
					run: entry => vscode.postMessage({ type: 'insertReading', template: entry.id, node: waiting.node, pin: waiting.pin }),
				});
				break;
			}
			case 'previews': {
				// Only for the drop still waiting on them; anything else is an answer to a gesture
				// the reader has already moved on from.
				const waiting = pendingPreviews;
				if (!waiting || waiting.node !== message.node || waiting.pin !== message.pin) {
					break;
				}
				pendingPreviews = undefined;
				openPalette(waiting.x, waiting.y, [...message.names, ...message.entries], {
					run: entry => vscode.postMessage(entry.name
						? { type: 'edit', edit: { op: 'setPin', node: waiting.node, pin: waiting.pin, text: entry.name } }
						: { type: 'wrapPin', template: entry.id, node: waiting.node, pin: waiting.pin }),
				});
				break;
			}
		}
	});

	function say(text, isRefusal) {
		status.textContent = text;
		status.classList.toggle('is-refusal', !!isRefusal);
	}

	function draw(message) {
		// A drawing of the file arriving means the comparison is over: one of them is of two readings
		// and the other is of the one that is really there, and they cannot both be true of a canvas.
		// `sliding` goes with it, or the state buttons of the next comparison are dead for the rest of
		// the session, waiting on a journey that was abandoned.
		diff = undefined;
		sliding = false;
		document.body.classList.remove('is-diffing');
		const first = !current || current.blueprint.name !== message.blueprint.name || current.blueprint.fileName !== message.blueprint.fileName;
		const showTour = message.showTour && !current;
		// Node ids are counted out as the function is read, so after an edit the same id names
		// another node: a selection kept by id would jump, and the next Delete would take a statement
		// nobody picked. It is carried across by what each node is instead, and dropped with the function.
		const before = current;
		if (first || !before || !before.keys || !message.keys) {
			selection = new Set();
		} else {
			const byKey = new Map(Object.entries(message.keys).map(([id, key]) => [key, id]));
			selection = new Set([...selection].map(id => byKey.get(before.keys[id])).filter(id => !!id));
		}
		// Knots are picked out by where they sit on a wire of this reading, which a redraw renumbers.
		knotSelection = new Set();
		current = message;
		places = new Map(Object.entries(message.places || {}));

		// A callback has no place in this list - one file of real code holds hundreds of them - so
		// the picker is the named functions, and the trail beside it says where inside one of them
		// the reader currently is.
		picker.replaceChildren();
		message.functions.forEach((entry, index) => {
			if (entry.anonymous) {
				return;
			}
			const option = document.createElement('option');
			option.value = String(index);
			option.textContent = `${entry.name}  (line ${entry.startLine})`;
			picker.appendChild(option);
		});
		const named = (message.trail || []).filter(index => !message.functions[index].anonymous);
		picker.value = String(named.length ? named[named.length - 1] : message.active);
		drawTrail(message);

		const opaque = message.blueprint.nodes.filter(node => node.kind === 'code').length;
		// A comparison that has just ended has something to say, and it is worth more than a count of
		// what is on screen - which is what used to wipe it before anybody could read it.
		const count = opaque === 0
			? `${message.blueprint.nodes.length} nodes`
			: `${message.blueprint.nodes.length} nodes, ${opaque} shown as code`;
		if (ending && Date.now() > endingUntil) {
			ending = undefined;
		}
		say(ending || count, false);

		render();
		if (first) {
			const entry = message.blueprint.nodes.find(node => node.kind === 'entry');
			const at = entry && geometry.get(entry.id);
			view.scale = 1;
			view.x = at ? 48 - at.x : 48;
			view.y = at ? 56 - at.y : 56;
			applyView();
		}
		if (showTour) {
			startTour();
		}
		// The file may have moved under the results, and a hit that points at a node the drawing no
		// longer has would send the reader nowhere. Asking again is cheap and always right.
		if (document.body.classList.contains('is-finding')) {
			askFind();
		}
	}

	/**
	 * Where the reader is, once they have opened a callback. Only the part of the trail the picker
	 * cannot say: the picker already shows the innermost named function, so this carries on from
	 * there. Every step is a way back, because otherwise there is none.
	 */
	function drawTrail(message) {
		// The bar is drawn by the extension and this file is read off disk beside it. A panel put up
		// by one version against the markup of another finds this missing, and a decoration that
		// cannot be drawn must not be the reason the drawing is not drawn either.
		if (!trail) {
			return;
		}
		trail.replaceChildren();
		// Only once the reader is inside something. A function that is its own outermost is already
		// named by the picker, and repeating it here would say nothing twice.
		const steps = message.trail || [];
		if (steps.length > 1) {
			steps.forEach((index, at) => {
				const here = at === steps.length - 1;
				if (at > 0) {
					const arrow = document.createElement('span');
					arrow.className = 'trail-arrow';
					arrow.textContent = '\u203a';
					arrow.setAttribute('aria-hidden', 'true');
					trail.appendChild(arrow);
				}
				const step = document.createElement('button');
				step.className = 'trail-step';
				step.textContent = message.functions[index].name;
				step.disabled = here;
				if (!here) {
					step.title = 'Go back to this function';
					step.addEventListener('click', () => vscode.postMessage({ type: 'climb', index }));
				}
				trail.appendChild(step);
			});
		}
		trail.classList.toggle('is-empty', steps.length <= 1);
	}

	function placeOf(box) {
		return places.get(box.id) || { x: box.x, y: box.y };
	}

	function render() {
		const { blueprint, layout } = current;
		const byId = new Map(blueprint.nodes.map(node => [node.id, node]));

		geometry = new Map();
		for (const box of layout.boxes) {
			const at = placeOf(box);
			geometry.set(box.id, { x: at.x, y: at.y, width: box.width, height: box.height });
		}

		nodesLayer.replaceChildren();
		// The rings first, so every node is drawn on top of the one it belongs to.
		for (const [at, group] of (current.groups || []).entries()) {
			const ring = renderGroup(group, at);
			if (ring) {
				nodesLayer.appendChild(ring);
			}
		}
		for (const box of layout.boxes) {
			const node = byId.get(box.id);
			if (node) {
				nodesLayer.appendChild(renderNode(node, box));
			}
		}

		wiresLayer.replaceChildren();
		blueprint.wires.forEach((wire, index) => {
			const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
			path.setAttribute('class', 'wire');
			path.dataset.wire = String(index);
			path.dataset.from = wire.from.node;
			path.dataset.to = wire.to.node;
			path.dataset.fromPin = wire.from.pin;
			path.dataset.toPin = wire.to.pin;
			path.style.color = wireColor(wire);
			path.setAttribute('stroke', 'currentColor');
			path.setAttribute('stroke-width', wire.kind === 'exec' ? '2.2' : '1.6');
			path.setAttribute('d', pathFor(wire, index));
			wiresLayer.appendChild(path);
			// A wire is a stroke a pixel or two wide, which no pointer can be asked to find; a wide clear
			// copy of it is what a double-click lands on to put a knot there.
			if (!diff) {
				const hit = document.createElementNS('http://www.w3.org/2000/svg', 'path');
				hit.setAttribute('class', 'wire-hit');
				hit.dataset.wire = String(index);
				hit.setAttribute('d', path.getAttribute('d'));
				hit.addEventListener('dblclick', event => {
					event.stopPropagation();
					addKnot(index, event.clientX, event.clientY);
				});
				path.hitPath = hit;
				wiresLayer.appendChild(hit);
			}
		});
		drawKnots();
		drawVariables();

		paintSelection();
		paintFound();
		paintDiff();
	}

	// A wire is the colour of what it carries, which is what lets a reader tell an object from a
	// number from across the canvas without reading a single label.
	function wireColor(wire) {
		if (wire.kind === 'exec') {
			return 'var(--family-exec)';
		}
		const source = current.types[`${wire.from.node}:${wire.from.pin}`];
		const target = current.types[`${wire.to.node}:${wire.to.pin}`];
		return `var(--family-${source && source !== 'unknown' ? source : (target || 'object')})`;
	}

	/**
	 * Where a pin is, taken from the layout so both sides of the canvas agree on one answer. Inputs
	 * and outputs are kept apart there, so the side is part of saying which pin: a wire leaves an
	 * output and arrives at an input.
	 */
	function anchor(nodeId, pinId, side) {
		const box = geometry.get(nodeId);
		const pins = current.layout.pins[nodeId];
		const place = pins && pins[side] && pins[side][pinId];
		if (!box || !place) {
			return { x: 0, y: 0, axis: 'x' };
		}
		return { x: box.x + place.x, y: box.y + place.y, axis: place.axis };
	}

	function endsOf(wire) {
		return { from: anchor(wire.from.node, wire.from.pin, 'out'), to: anchor(wire.to.node, wire.to.pin, 'in') };
	}

	/** The points a wire is pulled through, which a comparison never has: its wires are of other readings. */
	function routeOf(index) {
		return (!diff && current && current.reroutes && current.reroutes[String(index)]) || [];
	}

	function pathFor(wire, index) {
		const { from, to } = endsOf(wire);
		const points = index === undefined ? [] : routeOf(index);
		if (!points.length) {
			return spline(from, to, from.axis);
		}
		// Through each knot in turn, leaving it sideways as a reroute node's pin does, so a wire
		// pulled round a box still reads left to right.
		const stops = [from, ...points.map(point => ({ x: point.x, y: point.y, axis: 'x' })), to];
		let d = '';
		for (let at = 0; at + 1 < stops.length; at++) {
			const piece = spline(stops[at], stops[at + 1], at === 0 ? from.axis : 'x');
			d += at === 0 ? piece : piece.replace(/^M[^C]*/, ' ');
		}
		return d;
	}

	function setWirePath(path) {
		const index = Number(path.dataset.wire);
		const d = pathFor(current.blueprint.wires[index], index);
		path.setAttribute('d', d);
		if (path.hitPath) {
			path.hitPath.setAttribute('d', d);
		}
	}

	// --- the variables list -------------------------------------------------------------------------

	const variablesList = document.getElementById('variables-list');

	function toggleVariables(open) {
		document.body.classList.toggle('is-listing', open);
		if (open) {
			drawVariables();
		}
	}

	/**
	 * Unreal's My Blueprint list of variables: every name this function works with, coloured by what
	 * it holds. Dragged onto an input it becomes what that input reads; let go over empty canvas it
	 * offers what could be done with it; clicked, it shows the node the name comes from.
	 */
	function drawVariables() {
		if (!variablesList || !document.body.classList.contains('is-listing')) {
			return;
		}
		variablesList.replaceChildren();
		const variables = (current && current.variables) || [];
		if (!variables.length) {
			const none = document.createElement('li');
			none.className = 'palette-empty';
			none.textContent = 'This function introduces no names';
			variablesList.appendChild(none);
			return;
		}
		for (const variable of variables) {
			const row = document.createElement('li');
			row.className = `variable${variable.node && !variable.settable ? ' is-constant' : ''}`;
			const family = variable.node ? current.types[`${variable.node}:${variable.pin}`] : undefined;
			row.style.setProperty('--pin', `var(--family-${family || 'object'})`);
			const dot = document.createElement('span');
			dot.className = 'variable-dot';
			const name = document.createElement('span');
			name.className = 'variable-name';
			name.textContent = variable.name;
			const from = document.createElement('span');
			from.className = 'variable-from';
			from.textContent = variable.from;
			row.append(dot, name, from);
			row.title = variable.node
				? 'Drag onto an input to read it there, or onto the canvas to use it'
				: 'Drag onto an input to read it there';
			row.addEventListener('pointerdown', event => startVariableDrag(event, variable));
			variablesList.appendChild(row);
		}
	}

	function startVariableDrag(event, variable) {
		if (event.button !== 0) {
			return;
		}
		event.preventDefault();
		const start = { x: event.clientX, y: event.clientY };
		let ghost;
		let over;
		const target = (clientX, clientY) => {
			const under = document.elementFromPoint(clientX, clientY);
			const pin = under && under.closest ? under.closest('.pin') : undefined;
			return pin && pin.dataset.side === 'input' && pin.dataset.pinKind === 'data' ? pin : undefined;
		};
		const move = moveEvent => {
			if (!ghost && Math.hypot(moveEvent.clientX - start.x, moveEvent.clientY - start.y) < 4) {
				return;
			}
			if (!ghost) {
				ghost = document.createElement('div');
				ghost.className = 'variable-ghost';
				ghost.textContent = variable.name;
				document.body.appendChild(ghost);
			}
			ghost.style.left = `${moveEvent.clientX + 10}px`;
			ghost.style.top = `${moveEvent.clientY + 10}px`;
			const next = target(moveEvent.clientX, moveEvent.clientY);
			if (over !== next) {
				if (over) { over.classList.remove('is-hovered'); }
				over = next;
				if (over) { over.classList.add('is-hovered'); }
			}
		};
		const up = upEvent => {
			document.removeEventListener('pointermove', move);
			document.removeEventListener('pointerup', up);
			document.removeEventListener('pointercancel', up);
			if (over) { over.classList.remove('is-hovered'); }
			if (!ghost) {
				// A click: show where the name comes from.
				if (variable.node) {
					selection = new Set([variable.node]);
					paintSelection();
					frameAll(true);
				}
				return;
			}
			ghost.remove();
			const pin = target(upEvent.clientX, upEvent.clientY);
			if (pin) {
				vscode.postMessage({ type: 'edit', edit: { op: 'setPin', node: pin.dataset.node, pin: pin.dataset.pin, text: variable.name } });
				return;
			}
			const under = document.elementFromPoint(upEvent.clientX, upEvent.clientY);
			if (under && under.closest && under.closest('#surface') && !under.closest('.node')) {
				if (variable.node) {
					openReadingPalette(upEvent.clientX, upEvent.clientY, variable.node, variable.pin);
				} else {
					say('A name from the file is read by dropping it on an input', false);
				}
			}
		};
		// On the document, not the row: a redraw arriving mid-drag replaces the row, and listeners
		// on it would never hear the release - leaving the dragged name stuck to the screen.
		document.addEventListener('pointermove', move);
		document.addEventListener('pointerup', up);
		document.addEventListener('pointercancel', up);
	}

	const variablesToggle = document.getElementById('variables-toggle');
	if (variablesToggle) {
		variablesToggle.addEventListener('click', () => toggleVariables(!document.body.classList.contains('is-listing')));
	}
	const variablesClose = document.getElementById('variables-close');
	if (variablesClose) {
		variablesClose.addEventListener('click', () => toggleVariables(false));
	}

	// --- reroute knots --------------------------------------------------------------------------

	/** As many as the extension keeps for one wire (`MAX_REROUTES`); one more would be shown and lost. */
	const MAX_KNOTS = 32;

	/** Unreal's reroute nodes: a knot on a wire, dragged to route it round a box. View state only. */
	function drawKnots() {
		for (const knot of nodesLayer.querySelectorAll('.reroute')) {
			knot.remove();
		}
		if (diff || !current || !current.reroutes) {
			return;
		}
		for (const [index, points] of Object.entries(current.reroutes)) {
			const wire = current.blueprint.wires[Number(index)];
			if (!wire) {
				continue;
			}
			points.forEach((point, at) => nodesLayer.appendChild(knotFor(Number(index), at, point, wire)));
		}
	}

	function knotFor(index, at, point, wire) {
		const knot = document.createElement('div');
		knot.className = `reroute${wire.kind === 'exec' ? ' is-exec' : ''}${knotSelection.has(`${index}:${at}`) ? ' is-selected' : ''}`;
		knot.dataset.knot = `${index}:${at}`;
		knot.style.left = `${point.x}px`;
		knot.style.top = `${point.y}px`;
		knot.style.color = wireColor(wire);
		knot.title = 'Drag to route the wire, double-click to take the knot away';
		knot.addEventListener('dblclick', event => {
			event.stopPropagation();
			setRoute(index, routeOf(index).filter((_, other) => other !== at));
		});
		knot.addEventListener('pointerdown', event => {
			if (event.button !== 0) {
				return;
			}
			event.preventDefault();
			event.stopPropagation();
			const start = { x: event.clientX, y: event.clientY };
			const from = { ...routeOf(index)[at] };
			let moved = false;
			const move = moveEvent => {
				// The same allowance a node's drag has: a click that trembles is still a click.
				if (!moved && Math.abs(moveEvent.clientX - start.x) < 2 && Math.abs(moveEvent.clientY - start.y) < 2) {
					return;
				}
				const x = Math.round(from.x + (moveEvent.clientX - start.x) / view.scale);
				const y = Math.round(from.y + (moveEvent.clientY - start.y) / view.scale);
				moved = true;
				const points = routeOf(index).slice();
				points[at] = { x, y };
				current.reroutes = { ...current.reroutes, [String(index)]: points };
				knot.style.left = `${x}px`;
				knot.style.top = `${y}px`;
				const path = wiresLayer.querySelector(`.wire[data-wire="${index}"]`);
				if (path) {
					setWirePath(path);
				}
			};
			const up = () => {
				document.removeEventListener('pointermove', move);
				document.removeEventListener('pointerup', up);
				document.removeEventListener('pointercancel', up);
				// A knot is picked out as a node is: Shift adds, Ctrl or Cmd toggles, a plain click
				// takes it alone - and Delete takes what is picked out away.
				if (!moved) {
					const key = `${index}:${at}`;
					if (event.ctrlKey || event.metaKey) {
						knotSelection.has(key) ? knotSelection.delete(key) : knotSelection.add(key);
					} else if (event.shiftKey) {
						knotSelection.add(key);
					} else {
						knotSelection = new Set([key]);
						selection = new Set();
					}
					paintSelection();
					return;
				}
				if (moved) {
					vscode.postMessage({ type: 'reroute', wire: index, points: routeOf(index) });
					// A redraw may have arrived and replaced this knot; draw them all where they now are.
					drawKnots();
				}
			};
			// On the document, so a redraw replacing the knot mid-drag does not lose the release.
			document.addEventListener('pointermove', move);
			document.addEventListener('pointerup', up);
			document.addEventListener('pointercancel', up);
		});
		return knot;
	}

	/** Takes the picked-out knots off their wires, one message per wire touched. */
	function removeSelectedKnots() {
		if (!knotSelection.size) {
			return false;
		}
		const byWire = new Map();
		for (const key of knotSelection) {
			const [index, at] = key.split(':').map(Number);
			byWire.set(index, [...(byWire.get(index) || []), at]);
		}
		knotSelection = new Set();
		for (const [index, gone] of byWire) {
			setRoute(index, routeOf(index).filter((_, at) => !gone.includes(at)));
		}
		paintSelection();
		return true;
	}

	/** A knot where the wire was double-clicked, between the two stops it is nearest the line of. */
	function addKnot(index, clientX, clientY) {
		const wire = current.blueprint.wires[index];
		if (!wire) {
			return;
		}
		const at = toGraph(clientX, clientY);
		const point = { x: Math.round(at.x), y: Math.round(at.y) };
		const points = routeOf(index).slice();
		if (points.length >= MAX_KNOTS) {
			say(`A wire can be pulled through ${MAX_KNOTS} knots at most`, true);
			return;
		}
		const { from, to } = endsOf(wire);
		const stops = [from, ...points, to];
		const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
		let best = 0;
		let cost = Infinity;
		for (let between = 0; between + 1 < stops.length; between++) {
			const detour = distance(stops[between], point) + distance(point, stops[between + 1]) - distance(stops[between], stops[between + 1]);
			if (detour < cost) {
				cost = detour;
				best = between;
			}
		}
		points.splice(best, 0, point);
		setRoute(index, points);
	}

	function setRoute(index, points) {
		// A knot is picked out by its place on its wire, and this changes the places on this one.
		knotSelection = new Set([...knotSelection].filter(key => !key.startsWith(`${index}:`)));
		const routes = { ...(current.reroutes || {}) };
		if (points.length) {
			routes[String(index)] = points;
		} else {
			delete routes[String(index)];
		}
		current.reroutes = routes;
		const path = wiresLayer.querySelector(`.wire[data-wire="${index}"]`);
		if (path) {
			setWirePath(path);
		}
		drawKnots();
		vscode.postMessage({ type: 'reroute', wire: index, points });
	}

	// The tangent grows with the distance the wire has to cover and pulls harder still when it has
	// to double back, which is what gives a backward wire a loop instead of a kink. It leaves along
	// the axis its pin faces, which on this canvas is sideways out of the box it came from.
	function spline(from, to, axis) {
		const along = axis === 'y' ? to.y - from.y : to.x - from.x;
		const across = axis === 'y' ? to.x - from.x : to.y - from.y;
		const forward = along >= 0;
		const a = Math.min(Math.abs(along), forward ? 1000 : 200);
		const b = Math.min(Math.abs(across), forward ? 1000 : 200);
		const t = (forward ? a + b : a * 2 + b * 1.5) / 3;
		const c1 = axis === 'y' ? `${from.x},${from.y + t}` : `${from.x + t},${from.y}`;
		const c2 = axis === 'y' ? `${to.x},${to.y - t}` : `${to.x - t},${to.y}`;
		return `M${from.x},${from.y} C${c1} ${c2} ${to.x},${to.y}`;
	}

	function repaintWires(ids) {
		for (const path of wiresLayer.querySelectorAll('.wire')) {
			if (ids.has(path.dataset.from) || ids.has(path.dataset.to)) {
				setWirePath(path);
			}
		}
	}

	/**
	 * Keeps a click on a node's own furniture from starting a drag - but only the left button.
	 * The right one is asking for the menu, and swallowing it there is what made an argument
	 * impossible to take off: the menu never learned which pin the click was over.
	 */
	function holdLeftButton(element) {
		element.addEventListener('pointerdown', event => {
			if (event.button === 0) {
				event.stopPropagation();
			}
		});
	}

	/** How much room a ring leaves round what it holds, and how tall its name sits above them. */
	const GROUP_PADDING = 18;
	const GROUP_TITLE = 22;

	/**
	 * A ring round a few nodes with a name on it. Its shape is worked out from what it holds every
	 * time, so it cannot come loose from them - there is nothing to resize and nothing to drag off
	 * its contents. Dragging the name moves everything inside, which is what the ring is for.
	 */
	function renderGroup(group, at) {
		const boxes = group.members.map(id => geometry.get(id)).filter(Boolean);
		if (boxes.length < 2) {
			return undefined;
		}
		const left = Math.min(...boxes.map(b => b.x)) - GROUP_PADDING;
		const top = Math.min(...boxes.map(b => b.y)) - GROUP_PADDING - GROUP_TITLE;
		const right = Math.max(...boxes.map(b => b.x + b.width)) + GROUP_PADDING;
		const bottom = Math.max(...boxes.map(b => b.y + b.height)) + GROUP_PADDING;

		const element = document.createElement('div');
		element.className = 'group';
		element.style.left = `${left}px`;
		element.style.top = `${top}px`;
		element.style.width = `${right - left}px`;
		element.style.height = `${bottom - top}px`;

		const title = document.createElement('div');
		title.className = 'group-title';
		title.textContent = group.title || 'group';
		title.title = 'Drag to move everything inside. Double-click to rename.';
		title.addEventListener('pointerdown', event => startGroupDrag(event, group));
		title.addEventListener('dblclick', event => {
			event.stopPropagation();
			renameGroup(group, at, title);
		});
		element.appendChild(title);
		return element;
	}

	/** Moving a ring moves what it holds; the ring itself is only where those nodes happen to be. */
	function startGroupDrag(event, group) {
		if (event.button !== 0) {
			return;
		}
		event.preventDefault();
		event.stopPropagation();
		capture(event.target, event.pointerId);
		const start = { x: event.clientX, y: event.clientY };
		const from = new Map(group.members.map(id => [id, { ...geometry.get(id) }]));

		const move = moveEvent => {
			const dx = (moveEvent.clientX - start.x) / view.scale;
			const dy = (moveEvent.clientY - start.y) / view.scale;
			for (const [id, at] of from) {
				if (!at) { continue; }
				const element = nodesLayer.querySelector(`.node[data-node="${id}"]`);
				const place = { x: at.x + dx, y: at.y + dy };
				places.set(id, place);
				geometry.set(id, { ...geometry.get(id), x: place.x, y: place.y });
				if (element) {
					element.style.left = `${place.x}px`;
					element.style.top = `${place.y}px`;
				}
			}
			repaintWires(new Set(from.keys()));
		};
		const up = () => {
			event.target.removeEventListener('pointermove', move);
			event.target.removeEventListener('pointerup', up);
			for (const id of from.keys()) {
				const place = places.get(id);
				if (place) {
					vscode.postMessage({ type: 'place', node: id, x: place.x, y: place.y });
				}
			}
			render();
		};
		event.target.addEventListener('pointermove', move);
		event.target.addEventListener('pointerup', up);
	}

	function renameGroup(group, at, label) {
		const field = document.createElement('input');
		field.className = 'pin-input group-title-input';
		field.value = group.title;
		label.replaceWith(field);
		field.focus();
		field.select();
		let done = false;
		const finish = commit => {
			if (done) { return; }
			done = true;
			field.replaceWith(label);
			if (commit) {
				vscode.postMessage({ type: 'group', at, title: field.value.trim(), nodes: group.members });
			}
		};
		field.addEventListener('keydown', event => {
			if (event.key === 'Enter') { finish(true); }
			else if (event.key === 'Escape') { finish(false); }
			event.stopPropagation();
		});
		field.addEventListener('pointerdown', event => event.stopPropagation());
		field.addEventListener('blur', () => finish(true));
	}

	function groupSelected() {
		if (selection.size < 2) {
			say('Pick out two or more nodes to ring them together', true);
			return;
		}
		vscode.postMessage({ type: 'group', at: -1, title: '', nodes: [...selection] });
	}

	/** The ring a node belongs to, if it is in one, so it can be taken away from the node's menu. */
	function groupOf(nodeId) {
		return (current.groups || []).findIndex(group => group.members.includes(nodeId));
	}

	function renderNode(node, box) {
		const at = placeOf(box);
		const element = document.createElement('div');
		const mark = (current.marks || {})[node.id] || {};
		element.className = `node kind-${node.kind}${node.kind === 'lambda' ? ' opens' : ''}${mark.problem ? ' has-problem' : ''}${mark.breakpoint ? ' has-breakpoint' : ''}`;
		element.dataset.node = node.id;
		// What the editor says is wrong here, on the node it is about, the way a Blueprint that does
		// not compile marks the node that stops it.
		if (mark.problem) {
			const problem = document.createElement('div');
			problem.className = 'node-problem';
			problem.textContent = '!';
			problem.title = mark.problem;
			element.appendChild(problem);
		}
		if (mark.breakpoint) {
			const dot = document.createElement('div');
			dot.className = 'node-breakpoint';
			dot.title = 'Stops here when debugging (F9)';
			element.appendChild(dot);
		}
		element.style.left = `${at.x}px`;
		element.style.top = `${at.y}px`;
		element.style.width = `${box.width}px`;
		element.style.setProperty('--kind', `var(--kind-${isValueNode(node) ? 'pure' : (current.families[node.kind] || 'plain')})`);

		const header = document.createElement('div');
		header.className = 'node-header';
		// An operator's title is already its symbol, and an icon beside it reads as part of it: a
		// plus-shaped glyph in front of a `-` node says `+ -`, which is not what the node does.
		if (node.kind !== 'op') {
			header.appendChild(icon(node.kind));
		}

		const title = document.createElement('span');
		const retypable = !!node.titleSpan && !diff;
		title.className = `node-title${retypable ? ' is-editable' : ''}`;
		title.textContent = node.title;
		// A title standing for exactly the bytes it was read from can be retyped: the operator of
		// `a * b`, the name in `user.name`, the function a call calls.
		title.title = retypable ? 'Double-click to change this' : node.title;
		if (retypable) {
			title.addEventListener('dblclick', event => {
				event.stopPropagation();
				editTitle(node, title);
			});
		}
		header.appendChild(title);

		if (node.kind !== 'call' && node.kind !== 'entry' && !isValueNode(node)) {
			const kind = document.createElement('span');
			kind.className = 'node-kind';
			kind.textContent = node.kind;
			header.appendChild(kind);
		}

		// Nothing runs after an expression, so there is nowhere for a statement to be inserted.
		if (!isValueNode(node) && !diff) {
			const add = document.createElement('button');
			add.className = 'node-add';
			add.textContent = '+';
			add.title = 'Add a statement after this one';
			add.addEventListener('pointerdown', event => event.stopPropagation());
			add.addEventListener('click', event => {
				event.stopPropagation();
				insertAfter(node, element);
			});
			header.appendChild(add);
		}
		element.appendChild(header);

		if (node.note) {
			// The comment the code was written with, shown where the code is, under the title. Drawn
			// to exactly the height the layout set aside for it: how many lines a sentence wraps to
			// is a guess over there, and a line of difference would put every pin below it 15px away
			// from the wire meant to reach it. Anything past that height is cut off rather than
			// allowed to push the pins around.
			const note = document.createElement('div');
			note.className = 'node-note';
			note.style.height = `${box.note}px`;
			note.textContent = node.note.text;
			note.title = 'Double-click to change this comment';
			note.addEventListener('dblclick', event => {
				event.stopPropagation();
				editNote(node, note);
			});
			element.appendChild(note);
		}

		const body = document.createElement('div');
		body.className = 'node-body';
		for (let index = 0; index < Math.max(node.inputs.length, node.outputs.length); index++) {
			const row = document.createElement('div');
			row.className = 'pin-row';
			row.appendChild(node.inputs[index] ? pin(node, node.inputs[index], 'input') : document.createElement('span'));
			row.appendChild(node.outputs[index] ? pin(node, node.outputs[index], 'output') : document.createElement('span'));
			body.appendChild(row);
		}
		element.appendChild(body);

		if (node.kind === 'code' && node.text) {
			const code = document.createElement('pre');
			code.className = 'node-code';
			code.textContent = node.text;
			element.appendChild(code);
		}
		if (node.opaqueReason) {
			const reason = document.createElement('div');
			reason.className = 'node-reason';
			reason.textContent = node.opaqueReason;
			element.appendChild(reason);
		}

		element.addEventListener('pointerdown', event => startDrag(event, node, element));
		element.addEventListener('dblclick', event => {
			// A double-click inside a field being typed in selects a word; reaching the node it would
			// open the code or the callback, and the field would commit half of what was typed.
			if (event.target.closest('.pin.is-editable') || event.target.closest('input, textarea, select')) {
				return;
			}
			// A function written in place is a graph of its own, and opening it is what a reader
			// wants from it far more often than seeing the text - which Alt still gives them.
			const opens = node.kind === 'lambda' && !event.altKey && !diff;
			vscode.postMessage(opens ? { type: 'drill', node: node.id } : { type: 'reveal', node: node.id });
		});
		element.addEventListener('mouseenter', () => lightWires(node.id, true));
		element.addEventListener('mouseleave', () => lightWires(node.id, false));
		return element;
	}

	/** Everything running into or out of a node, picked out while the pointer rests on it. */
	function lightWires(nodeId, on) {
		for (const path of wiresLayer.querySelectorAll('.wire')) {
			if (path.dataset.from === nodeId || path.dataset.to === nodeId) {
				path.classList.toggle('is-lit', on);
			}
		}
	}

	function lightPinWires(nodeId, pinId, side, on) {
		for (const path of wiresLayer.querySelectorAll('.wire')) {
			const mine = side === 'input'
				? path.dataset.to === nodeId && path.dataset.toPin === pinId
				: path.dataset.from === nodeId && path.dataset.fromPin === pinId;
			if (mine) {
				path.classList.toggle('is-lit', on);
			}
		}
	}

	function icon(kind) {
		const glyphs = {
			entry: 'M2,7 L7,2 L12,7 L7,12 Z',
			call: 'M2,7 L7,7 M7,3 L11,7 L7,11',
			set: 'M2,7 L5.5,10.5 L12,3.5',
			branch: 'M2,3 L6,3 L6,11 L11,11 M6,7 L11,7',
			switch: 'M2,3 L12,3 M2,7 L12,7 M2,11 L12,11',
			loop: 'M11,7 A4,4 0 1,1 7,3 M7,0.6 L7,5.4 M4.6,3 L9.4,3',
			try: 'M7,1.5 L12,4 L12,7.5 A5.5,5.5 0 0,1 7,12.5 A5.5,5.5 0 0,1 2,7.5 L2,4 Z',
			jump: 'M2,7 L10,7 M7,4 L10,7 L7,10',
			return: 'M12,7 L4,7 M7,4 L4,7 L7,10',
			throw: 'M7,2 L12,11.5 L2,11.5 Z',
			yield: 'M2,7 L9,7 M6,4 L9,7 L6,10 M12,3 L12,11',
			declare: 'M5,2.5 C3.5,2.5 4.5,6 2.5,7 C4.5,8 3.5,11.5 5,11.5 M9,2.5 C10.5,2.5 9.5,6 11.5,7 C9.5,8 10.5,11.5 9,11.5',
			code: 'M5,3.5 L2,7 L5,10.5 M9,3.5 L12,7 L9,10.5',
			get: 'M4,2.5 L9,7 L4,11.5 M11,2.5 L11,11.5',
			make: 'M7,1.8 L12,4.6 L12,9.4 L7,12.2 L2,9.4 L2,4.6 Z',
			format: 'M4.5,2.5 C3,2.5 3.5,6 2,7 C3.5,8 3,11.5 4.5,11.5 M9.5,2.5 C11,2.5 10.5,6 12,7 C10.5,8 11,11.5 9.5,11.5',
			select: 'M2,3.5 L5.5,3.5 L11.5,10.5 M2,10.5 L5.5,10.5 L11.5,3.5 M9.5,3.5 L11.5,3.5 L11.5,5.5',
			lambda: 'M3,2.5 L7,7 L3,11.5 M7,7 L11.5,11.5 M11.5,2.5 L8.6,5.4',
			element: 'M5,3.5 L2,7 L5,10.5 M9,3.5 L12,7 L9,10.5 M8.2,2.5 L5.8,11.5',
		};
		const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		svg.setAttribute('class', 'node-icon');
		svg.setAttribute('viewBox', '0 0 14 14');
		const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
		path.setAttribute('d', glyphs[kind] || glyphs.call);
		path.setAttribute('fill', kind === 'entry' || kind === 'throw' ? 'currentColor' : 'none');
		path.setAttribute('stroke', 'currentColor');
		path.setAttribute('stroke-width', '1.5');
		path.setAttribute('stroke-linecap', 'round');
		path.setAttribute('stroke-linejoin', 'round');
		svg.appendChild(path);
		return svg;
	}

	function dot() {
		const element = document.createElement('span');
		element.className = 'pin-dot';
		return element;
	}

	function arrow(connected) {
		const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		svg.setAttribute('class', 'pin-arrow');
		svg.setAttribute('viewBox', '0 0 12 14');
		const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
		path.setAttribute('d', 'M1.4,1.6 L10,7 L1.4,12.4 Z');
		path.setAttribute('fill', connected ? 'currentColor' : 'none');
		path.setAttribute('stroke', 'currentColor');
		path.setAttribute('stroke-width', '1.6');
		path.setAttribute('stroke-linejoin', 'round');
		svg.appendChild(path);
		return svg;
	}

	function pin(node, model, side) {
		const element = document.createElement('span');
		element.dataset.node = node.id;
		element.dataset.pin = model.id;
		element.dataset.side = side;
		element.dataset.pinKind = model.kind;
		element.dataset.pinName = model.name || '';
		const connected = current.connected[`${node.id}:${model.id}`];
		// A single-line field cannot hold a multi-line expression without flattening it, and
		// flattening a template literal changes what the program prints. Those go to the text.
		// Nothing on a comparison is editable. Its three drawings are laid out from spans that were
		// made up, so an edit planned against one would replace whatever now sits at those bytes -
		// the extension refuses them for that reason, and offering what will be refused is worse than
		// not offering it.
		const editable = !diff && model.kind === 'data' && !!model.span && side === 'input'
			&& typeof model.text === 'string' && !/[\r\n]/.test(model.text);
		// A name handed out can be given a different one everywhere the function reads it, which is
		// a different edit from retyping what a pin reads and belongs to the pin that hands it out.
		const renamable = !diff && model.kind === 'data' && side === 'output' && !!model.name;
		element.className = `pin is-${side} is-${model.kind}${connected ? ' is-connected' : ''}${editable || renamable ? ' is-editable' : ''}`;
		element.style.setProperty('--pin', `var(--family-${current.types[`${node.id}:${model.id}`] || 'unknown'})`);

		const knob = model.kind === 'exec' ? arrow(connected) : dot();
		knob.addEventListener('pointerdown', event => startWire(event, element));
		element.appendChild(knob);
		// Resting on a pin lights the wires of that pin alone, which on a busy node is the only way
		// to see which of a dozen wires is the one it reads.
		element.addEventListener('mouseenter', () => lightPinWires(node.id, model.id, side, true));
		element.addEventListener('mouseleave', () => lightPinWires(node.id, model.id, side, false));

		// A pin that is for something other than the value it holds says both, the way a Blueprint
		// pin does: the name it is known by, and beside it the box holding what it is set to.
		if (model.role && !connected) {
			const role = document.createElement('span');
			role.className = 'pin-label';
			role.textContent = model.role;
			element.appendChild(role);
		}

		const text = document.createElement('span');
		// An input nobody wired into is showing a value, which is drawn as one.
		text.className = editable && !connected ? 'pin-literal' : 'pin-label';
		// A data pin with no name is one whose node says everything already - the single output of
		// an operator. Falling back to its id there writes "value" beside every one of them.
		text.textContent = model.kind === 'exec' ? (model.name || model.id)
			: (model.role && connected ? model.role : model.name);
		text.title = model.text || model.name || model.id;
		element.appendChild(text);

		// A name handed out can be given a different one, everywhere the function reads it. That is a
		// different edit from retyping what a pin reads, and it belongs to the pin that hands it out.
		if (renamable) {
			element.title = 'Double-click to rename this everywhere';
			element.addEventListener('dblclick', event => {
				event.stopPropagation();
				editName(node, model, text);
			});
			holdLeftButton(element);
		} else if (editable) {
			element.title = 'Double-click to change this value';
			element.addEventListener('dblclick', event => {
				event.stopPropagation();
				editPin(node, model, text);
			});
			holdLeftButton(element);
		} else if (model.kind === 'data' && model.span && side === 'input') {
			element.title = 'Too long to edit here - double-click the node to open it in the text';
		}
		return element;
	}

	// --- dragging a wire ------------------------------------------------------------------------

	// Pulling a wire is a request about the code, not about the picture. Between two values it
	// means "read that instead of what you read now"; between two execution pins it means "run
	// after that one". Both are edits the file can actually take, and both go through the same
	// planning as anything else, so an impossible one comes back refused with a reason.
	/** The pin a drawn pin element stands for, read back out of the drawing rather than the DOM. */
	function pinModel(element) {
		const node = current && current.blueprint.nodes.find(candidate => candidate.id === element.dataset.node);
		if (!node) {
			return undefined;
		}
		const pins = element.dataset.side === 'input' ? node.inputs : node.outputs;
		return pins.find(pin => pin.id === element.dataset.pin);
	}

	function pairing(from, to) {
		if (!to || from === to || from.dataset.pinKind !== to.dataset.pinKind) {
			return undefined;
		}
		if (from.dataset.side === to.dataset.side) {
			return undefined;
		}
		const output = from.dataset.side === 'output' ? from : to;
		const input = from.dataset.side === 'output' ? to : from;
		if (output.dataset.node === input.dataset.node) {
			return undefined;
		}

		// Which output the wire leaves from matters as much as which node: from `then` it means
		// "first inside the branch", from `out` it means "next after the whole statement".
		if (from.dataset.pinKind === 'exec') {
			return { op: 'move', node: input.dataset.node, after: output.dataset.node, pin: output.dataset.pin };
		}
		const name = output.dataset.pinName;
		if (!name) {
			return undefined;
		}
		return { op: 'setPin', node: input.dataset.node, pin: input.dataset.pin, text: name };
	}

	function startWire(event, from) {
		if (event.button !== 0) {
			return;
		}
		if (event.altKey) {
			event.preventDefault();
			event.stopPropagation();
			breakLink(from);
			return;
		}
		// A wire says "read what that one hands out", and what it writes into the pin is the name.
		// An expression node hands out no name - it is `a * b`, written in one place - so the only
		// thing that could be written here is a second copy of it, which would run a call twice.
		// Saying so beats a gesture that lights nothing up and then does nothing.
		event.preventDefault();
		event.stopPropagation();
		capture(from, event.pointerId);

		const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
		path.setAttribute('class', 'wire is-dragged');
		path.setAttribute('stroke', 'currentColor');
		path.setAttribute('stroke-width', from.dataset.pinKind === 'exec' ? '2.2' : '1.6');
		path.style.color = getComputedStyle(from).getPropertyValue('--pin');
		wiresLayer.appendChild(path);

		const start = knobPoint(from);
		for (const candidate of nodesLayer.querySelectorAll('.pin')) {
			candidate.classList.toggle('is-candidate', !!pairing(from, candidate));
		}

		let over;
		const move = moveEvent => {
			const at = toGraph(moveEvent.clientX, moveEvent.clientY);
			path.setAttribute('d', from.dataset.side === 'output' ? spline(start, at) : spline(at, start));
			const under = document.elementFromPoint(moveEvent.clientX, moveEvent.clientY);
			const target = under && under.closest ? under.closest('.pin') : undefined;
			const next = target && pairing(from, target) ? target : undefined;
			if (over !== next) {
				if (over) { over.classList.remove('is-hovered'); }
				over = next;
				if (over) { over.classList.add('is-hovered'); }
			}
		};

		const up = upEvent => {
			from.removeEventListener('pointermove', move);
			from.removeEventListener('pointerup', up);
			path.remove();
			for (const candidate of nodesLayer.querySelectorAll('.pin')) {
				candidate.classList.remove('is-candidate', 'is-hovered');
			}
			const edit = over && pairing(from, over);
			if (edit) {
				vscode.postMessage({ type: 'edit', edit });
				return;
			}
			// Let go over nothing from an execution output: Unreal's list of what could run there,
			// and whatever is picked goes exactly where that wire would have led.
			if (from.dataset.side === 'output' && from.dataset.pinKind === 'exec') {
				openStatementPalette(upEvent.clientX, upEvent.clientY, from.dataset.node, from.dataset.pin);
				return;
			}
			// Let go over nothing from a pin that hands out a name: what could be done with it.
			if (from.dataset.side === 'output' && from.dataset.pinKind === 'data' && from.dataset.pinName) {
				openReadingPalette(upEvent.clientX, upEvent.clientY, from.dataset.node, from.dataset.pin);
				return;
			}
			// And from an execution input: what could run first, written just before this step.
			if (from.dataset.side === 'input' && from.dataset.pinKind === 'exec' && !nodeIs(from.dataset.node, 'entry')) {
				openStatementPalette(upEvent.clientX, upEvent.clientY, from.dataset.node, undefined, true);
				return;
			}
			// Let go over nothing while holding a wire from something that works a value out. There is
			// no name to write into another pin, so the offer is to give it one.
			if (from.dataset.side === 'output' && from.dataset.pinKind === 'data' && !from.dataset.pinName) {
				askForName(upEvent.clientX, upEvent.clientY, 'value', written =>
					vscode.postMessage({ type: 'edit', edit: { op: 'extract', node: from.dataset.node, text: written } }));
				return;
			}
			// Let go over nothing, holding the end of a wire that reads a value: the gesture Unreal
			// answers with a list of what could go there. It is the same question - "what should
			// this read instead" - so the answer is built around what the pin reads now.
			if (from.dataset.side === 'input' && from.dataset.pinKind === 'data') {
				const model = pinModel(from);
				if (model && typeof model.text === 'string') {
					// The rows have to say what will actually be written, and working that out needs the
					// rule about when an expression must be bracketed to keep its meaning. That rule lives
					// with the templates, so the rows are asked for rather than guessed at here.
					pendingPreviews = { node: from.dataset.node, pin: from.dataset.pin, x: upEvent.clientX, y: upEvent.clientY };
					vscode.postMessage({ type: 'askPreviews', node: from.dataset.node, pin: from.dataset.pin });
					return;
				}
			}
			say('Drop a wire on a pin of the same kind facing the other way', false);
		};

		from.addEventListener('pointermove', move);
		from.addEventListener('pointerup', up);
	}

	/**
	 * Alt+click, Unreal's way of breaking a pin's links. A value pin that reads from a wire goes back
	 * to a value written down, the one its type starts from. Nothing else has a text form: a statement
	 * cannot be made to not run next, and a name cannot be made to be read by nobody, so those say so.
	 */
	function breakLink(element) {
		const model = pinModel(element);
		const wired = current && current.connected[`${element.dataset.node}:${element.dataset.pin}`];
		if (!model || element.dataset.side !== 'input' || model.kind !== 'data') {
			say('Only a value pin can be cut loose: a step runs where it is written, so move it instead', true);
			return;
		}
		if (!wired || model.literal) {
			say('Nothing is wired into this pin', true);
			return;
		}
		// What the wire carried says what the pin takes: the family of the output it comes from.
		const wire = current.blueprint.wires.find(candidate => candidate.to.node === element.dataset.node && candidate.to.pin === element.dataset.pin);
		const family = wire ? current.types[`${wire.from.node}:${wire.from.pin}`] : current.types[`${element.dataset.node}:${element.dataset.pin}`];
		const value = { integer: '0', number: '0', string: '\'\'', boolean: 'false', array: '[]', struct: '{}' }[family] || 'undefined';
		vscode.postMessage({ type: 'edit', edit: { op: 'setPin', node: element.dataset.node, pin: element.dataset.pin, text: value } });
	}

	/** Where a pin's knob sits in graph coordinates, which is where its wire starts. */
	function knobPoint(element) {
		const node = current.blueprint.nodes.find(candidate => candidate.id === element.dataset.node);
		return node ? anchor(node.id, element.dataset.pin, element.dataset.side === 'input' ? 'in' : 'out') : { x: 0, y: 0 };
	}

	// --- moving things ------------------------------------------------------------------------

	function startDrag(event, node, element) {
		if (event.button === 2) {
			event.preventDefault();
			event.stopPropagation();
			if (!selection.has(node.id)) {
				selection = new Set([node.id]);
				paintSelection();
			}
			// Which pin, when the click landed on one: an argument can only be taken off a call by
			// pointing at the argument, and the node alone does not say which was meant.
			const pin = event.target.closest ? event.target.closest('.pin') : undefined;
			openMenu(event.clientX, event.clientY, node.id, pin ? pin.dataset.pin : undefined);
			return;
		}
		if (event.button !== 0 || event.target.classList.contains('node-add')) {
			return;
		}
		event.preventDefault();
		event.stopPropagation();
		closeMenu();

		// Shift adds, Ctrl (Cmd on a Mac) toggles, as in Unreal.
		if (event.ctrlKey || event.metaKey) {
			selection.has(node.id) ? selection.delete(node.id) : selection.add(node.id);
		} else if (event.shiftKey) {
			selection.add(node.id);
		} else if (!selection.has(node.id)) {
			knotSelection = new Set();
			selection = new Set([node.id]);
		}
		paintSelection();

		const moving = new Map();
		for (const id of selection) {
			const box = geometry.get(id);
			if (box) {
				moving.set(id, { x: box.x, y: box.y });
			}
		}
		const start = { x: event.clientX, y: event.clientY };
		let moved = false;
		let over;
		// Captured only once the node actually moves. Taken at the press, the capture sends the
		// click and the double-click to the box rather than to what was under the pointer, so a title
		// that retypes on double-click had to swallow the press - and clicking a call's name then
		// neither picked the node out nor moved it, which is most of the places a node is grabbed by.
		const pointerId = event.pointerId;

		const mark = target => {
			if (over && over !== target) {
				over.classList.remove('is-drop-target');
			}
			over = target;
			if (over) {
				over.classList.add('is-drop-target');
			}
		};

		const move = moveEvent => {
			const dx = (moveEvent.clientX - start.x) / view.scale;
			const dy = (moveEvent.clientY - start.y) / view.scale;
			if (!moved && Math.abs(dx) < 2 && Math.abs(dy) < 2) {
				return;
			}
			if (!moved) {
				capture(element, pointerId);
			}
			moved = true;
			element.classList.add('is-dragging');
			for (const [id, from] of moving) {
				const x = Math.round((from.x + dx) / 4) * 4;
				const y = Math.round((from.y + dy) / 4) * 4;
				const box = geometry.get(id);
				geometry.set(id, { ...box, x, y });
				const dragged = nodesLayer.querySelector(`.node[data-node="${id}"]`);
				if (dragged) {
					dragged.style.left = `${x}px`;
					dragged.style.top = `${y}px`;
				}
			}
			repaintWires(new Set(moving.keys()));

			// Holding shift while dropping onto another node asks for the statement to move there.
			element.style.pointerEvents = 'none';
			const under = document.elementFromPoint(moveEvent.clientX, moveEvent.clientY);
			element.style.pointerEvents = '';
			const target = under && under.closest ? under.closest('.node') : undefined;
			mark(moveEvent.shiftKey && target && target !== element ? target : undefined);
		};

		const up = () => {
			element.removeEventListener('pointermove', move);
			element.removeEventListener('pointerup', up);
			element.classList.remove('is-dragging');
			const target = over;
			mark(undefined);
			if (!moved) {
				return;
			}
			for (const id of moving.keys()) {
				const at = geometry.get(id);
				places.set(id, { x: at.x, y: at.y });
				vscode.postMessage({ type: 'place', node: id, x: at.x, y: at.y });
			}
			if (target) {
				vscode.postMessage({ type: 'edit', edit: { op: 'move', node: node.id, after: target.dataset.node } });
			}
		};

		element.addEventListener('pointermove', move);
		element.addEventListener('pointerup', up);
	}

	/**
	 * Opens the editor the extension asked for, on a pin or on a title. The drawing has just been
	 * replaced, so the elements are found by id rather than held from before.
	 */
	function openEditorOn(nodeId, pinId) {
		const node = current && current.blueprint.nodes.find(candidate => candidate.id === nodeId);
		const element = nodesLayer.querySelector(`.node[data-node="${nodeId}"]`);
		if (!node || !element) {
			return;
		}
		if (pinId) {
			const model = node.inputs.find(pin => pin.id === pinId);
			const pin = element.querySelector(`.pin.is-input[data-pin="${pinId}"]`);
			const text = pin && pin.querySelector('.pin-literal, .pin-label');
			if (model && text) {
				editPin(node, model, text);
			}
			return;
		}
		const title = element.querySelector('.node-title.is-editable');
		if (title) {
			editTitle(node, title);
		}
	}

	function editTitle(node, label) {
		const source = node.title;
		const field = document.createElement('input');
		field.className = 'pin-input node-title-input';
		field.value = source;
		field.size = Math.max(4, source.length);
		label.replaceWith(field);
		field.focus();
		field.select();

		let done = false;
		const finish = commit => {
			if (done) {
				return;
			}
			done = true;
			field.replaceWith(label);
			if (commit && field.value.trim() && field.value !== source) {
				vscode.postMessage({ type: 'edit', edit: { op: 'setTitle', node: node.id, text: field.value } });
			}
		};

		field.addEventListener('keydown', event => {
			if (event.key === 'Enter') { finish(true); }
			else if (event.key === 'Escape') { finish(false); }
			event.stopPropagation();
		});
		field.addEventListener('pointerdown', event => event.stopPropagation());
		field.addEventListener('blur', () => finish(true));
	}

	/** Renaming what a pin hands out, which is an edit to every line that reads it. */
	function editName(node, model, label) {
		const source = model.name;
		const field = document.createElement('input');
		field.className = 'pin-input';
		field.value = source;
		field.size = Math.max(6, source.length);
		label.replaceWith(field);
		field.focus();
		field.select();
		let done = false;
		const finish = commit => {
			if (done) { return; }
			done = true;
			field.replaceWith(label);
			if (commit && field.value.trim() && field.value !== source) {
				vscode.postMessage({ type: 'edit', edit: { op: 'rename', node: node.id, pin: model.id, text: field.value } });
			}
		};
		field.addEventListener('keydown', event => {
			if (event.key === 'Enter') { finish(true); }
			else if (event.key === 'Escape') { finish(false); }
			event.stopPropagation();
		});
		field.addEventListener('pointerdown', event => event.stopPropagation());
		field.addEventListener('blur', () => finish(true));
	}

	function editPin(node, model, text) {
		// Seeded with the source, never with the label: the label is an abbreviation, and writing
		// an abbreviation back would replace the expression with a shortened copy of itself.
		const source = model.text;
		const field = document.createElement('input');
		field.className = 'pin-input';
		field.value = source;
		field.size = Math.max(8, source.length);
		text.replaceWith(field);
		field.focus();
		field.select();

		let done = false;
		const finish = commit => {
			if (done) {
				return;
			}
			done = true;
			field.replaceWith(text);
			if (commit && field.value.trim() && field.value !== source) {
				vscode.postMessage({ type: 'edit', edit: { op: 'setPin', node: node.id, pin: model.id, text: field.value } });
			}
		};

		field.addEventListener('keydown', event => {
			if (event.key === 'Enter') { finish(true); }
			else if (event.key === 'Escape') { finish(false); }
			event.stopPropagation();
		});
		field.addEventListener('pointerdown', event => event.stopPropagation());
		field.addEventListener('blur', () => finish(true));
	}

	function editNote(node, element) {
		const before = node.note ? node.note.text : '';
		const field = document.createElement('input');
		field.className = 'pin-input node-note-input';
		field.value = before;
		field.placeholder = 'a comment on this statement';
		element.replaceWith(field);
		field.focus();
		field.select();

		let done = false;
		const finish = commit => {
			if (done) {
				return;
			}
			done = true;
			field.replaceWith(element);
			if (commit && field.value !== before) {
				vscode.postMessage({ type: 'edit', edit: { op: 'setNote', node: node.id, text: field.value } });
			}
		};

		field.addEventListener('keydown', event => {
			if (event.key === 'Enter') { finish(true); }
			else if (event.key === 'Escape') { finish(false); }
			event.stopPropagation();
		});
		field.addEventListener('pointerdown', event => event.stopPropagation());
		field.addEventListener('blur', () => finish(true));
	}

	/** Somewhere to type when a node has no comment yet. */
	function addNote(node, element) {
		const placeholder = document.createElement('div');
		placeholder.className = 'node-note';
		element.insertBefore(placeholder, element.firstChild);
		editNote(node, placeholder);
	}

	function insertAfter(node, element) {
		const field = document.createElement('input');
		field.className = 'pin-input node-insert';
		field.placeholder = 'a statement, e.g. log(total);';
		element.appendChild(field);
		field.focus();

		let done = false;
		const finish = commit => {
			if (done) {
				return;
			}
			done = true;
			field.remove();
			if (commit && field.value.trim()) {
				vscode.postMessage({ type: 'edit', edit: { op: 'insertAfter', node: node.id, text: field.value.trim() } });
			}
		};

		field.addEventListener('keydown', event => {
			if (event.key === 'Enter') { finish(true); }
			else if (event.key === 'Escape') { finish(false); }
			event.stopPropagation();
		});
		field.addEventListener('pointerdown', event => event.stopPropagation());
		field.addEventListener('blur', () => finish(false));
	}

	function paintSelection() {
		for (const element of nodesLayer.querySelectorAll('.node')) {
			element.classList.toggle('is-selected', selection.has(element.dataset.node));
		}
		for (const knot of nodesLayer.querySelectorAll('.reroute')) {
			knot.classList.toggle('is-selected', knotSelection.has(knot.dataset.knot));
		}
		const picked = selection.size + knotSelection.size;
		hint.textContent = picked > 1 ? `${picked} selected` : '';
		drawMinimap();
	}

	/**
	 * The statements picked out, onto the clipboard. The extension reads their source out of the
	 * file - the canvas is drawn from a blueprint and has never held the text they were made from.
	 */
	function copySelected() {
		if (selection.size === 0) {
			say('Pick out a statement to copy', true);
			return;
		}
		vscode.postMessage({ type: 'copy', nodes: [...selection] });
	}

	function pasteAfter(nodeId, pin) {
		const after = nodeId || anchorForInsert();
		if (after) {
			vscode.postMessage({ type: 'paste', after, ...(pin ? { pin } : {}) });
		}
	}

	function removeSelected() {
		if (selection.size === 0) {
			return;
		}
		// One message however many are picked out. This used to refuse anything past the first,
		// because each removal was planned against the file as it stood and the rest went stale;
		// planned together against one reading there is nothing to go stale, and one undo takes
		// the whole gesture back.
		vscode.postMessage({ type: 'removeNodes', nodes: [...selection] });
		// What was picked out is gone, and carried across the redraw by what it was, the selection
		// would land on a neighbour of the same name - which the next Delete would then take too.
		selection = new Set();
		paintSelection();
	}

	// --- the menu -----------------------------------------------------------------------------

	/** A call can be handed one more thing, which nothing else on the canvas can. */
	function nodeIsCall(nodeId) {
		const node = current && current.blueprint.nodes.find(candidate => candidate.id === nodeId);
		return !!node && !!node.argumentsSpan;
	}

	function isArgumentPin(nodeId, pinId) {
		return nodeIsCall(nodeId) && !!pinId && /^a\d+$/.test(pinId);
	}

	function nodeIs(nodeId, kind) {
		const node = current && current.blueprint.nodes.find(candidate => candidate.id === nodeId);
		return !!node && node.kind === kind;
	}

	function nodeHas(nodeId, field) {
		const node = current && current.blueprint.nodes.find(candidate => candidate.id === nodeId);
		return !!(node && node[field]);
	}

	/**
	 * The nodes picked out that stand for a line of the file. Value nodes and the entry are dropped
	 * rather than refused: select-all reaches for every node there is, and a gesture meant for
	 * statements should act on the statements rather than say no because an expression came with them.
	 */
	function statementSelection() {
		const nodes = current ? current.blueprint.nodes : [];
		return nodes
			.filter(node => selection.has(node.id) && node.kind !== 'entry'
				&& (node.inputs.some(pin => pin.kind === 'exec') || node.outputs.some(pin => pin.kind === 'exec')))
			.map(node => node.id);
	}

	/**
	 * One entry per block a run of statements can go inside. Built from what the extension sent, not
	 * from a list written here: the label a reader picks and the code it writes have to be one thing.
	 */
	function wrapItems(nodeId) {
		const wraps = current && current.templates ? current.templates.wraps || [] : [];
		const picked = statementSelection();
		const nodes = picked.length ? picked : (nodeId ? [nodeId] : []);
		if (!nodes.length || !wraps.length) {
			return [];
		}
		const many = nodes.length > 1 ? ` (${nodes.length})` : '';
		return wraps.map(template => ({
			label: `Wrap in ${template.label}${many}`,
			run: () => vscode.postMessage({ type: 'edit', edit: { op: 'wrap', nodes, kind: template.id } }),
		}));
	}

	/** The tidying gestures, which only mean anything once there are two nodes to tidy against. */
	function alignmentItems() {
		if (selection.size < 2) {
			return [];
		}
		return [
			{ separator: true },
			{ label: 'Straighten Connections', shortcut: 'Q', run: () => tidy('straighten') },
			{ label: 'Align Left', shortcut: 'Shift+A', run: () => tidy('left') },
			{ label: 'Align Right', shortcut: 'Shift+D', run: () => tidy('right') },
			{ label: 'Align Top', shortcut: 'Shift+W', run: () => tidy('top') },
			{ label: 'Align Bottom', shortcut: 'Shift+S', run: () => tidy('bottom') },
			{ label: 'Align on One Line', shortcut: 'Alt+Shift+W', run: () => tidy('middle') },
			{ label: 'Align in One Column', shortcut: 'Alt+Shift+S', run: () => tidy('centre') },
			{ label: 'Space Out Across', shortcut: 'Alt+Shift+D', run: () => tidy('distributeHorizontally') },
			{ label: 'Space Out Down', shortcut: 'Alt+Shift+E', run: () => tidy('distributeVertically') },
		];
	}

	// --- the palette ---------------------------------------------------------------------------

	// What Unreal opens on a right-click, and the reason a graph editor is one: until there is a
	// list to pick a node from, everything new has to be typed as code somewhere else. The list
	// itself is sent from the extension, so what it says and what it writes are one string.

	let paletteChoice;
	let paletteEntries = [];
	/** What to do with the name, while the box is asking for one. */
	let naming;
	/** The drop the canvas is waiting on previews for, so a stale answer opens nothing. */
	let pendingPreviews;

	function openPalette(clientX, clientY, entries, choose) {
		if (!palette) {
			return;
		}
		paletteEntries = entries || [];
		paletteChoice = choose;
		paletteSearch.value = '';
		palette.style.display = 'block';
		palette.classList.add('is-open');
		drawPalette();
		// Its laid-out size, not its drawn one: it arrives from 0.95, and would be placed as if smaller.
		const rect = { width: palette.offsetWidth, height: palette.offsetHeight };
		placeAtPointer(palette, clientX, clientY, Math.max(8, Math.min(clientX, window.innerWidth - rect.width - 8)), Math.max(8, Math.min(clientY, window.innerHeight - rect.height - 8)));
		paletteSearch.focus();
	}

	function closePalette() {
		if (!palette) {
			return;
		}
		palette.style.display = 'none';
		palette.classList.remove('is-naming', 'is-open');
		paletteChoice = undefined;
	}

	/**
	 * Asking what to call something. Same box as the palette because it is the same moment - a wire
	 * was let go over nothing and the question is what should be there - and one box that changes
	 * its question beats two that look alike.
	 */
	function askForName(clientX, clientY, suggested, run) {
		if (!palette) {
			return;
		}
		paletteEntries = [];
		paletteChoice = undefined;
		palette.classList.add('is-naming');
		palette.style.display = 'block';
		palette.classList.add('is-open');
		paletteList.replaceChildren();
		const hint = document.createElement('li');
		hint.className = 'palette-empty';
		hint.textContent = 'Name this value, and it is read by that name where it stood';
		paletteList.appendChild(hint);
		paletteSearch.value = suggested;
		// Its laid-out size, not its drawn one: it arrives from 0.95, and would be placed as if smaller.
		const rect = { width: palette.offsetWidth, height: palette.offsetHeight };
		placeAtPointer(palette, clientX, clientY, Math.max(8, Math.min(clientX, window.innerWidth - rect.width - 8)), Math.max(8, Math.min(clientY, window.innerHeight - rect.height - 8)));
		paletteSearch.focus();
		paletteSearch.select();
		naming = run;
	}

	function paletteMatches() {
		const query = paletteSearch.value.trim().toLowerCase();
		return paletteEntries.filter(entry => {
			if (!query) {
				return true;
			}
			const said = entry.name
				? `${entry.name} ${entry.from}`
				: `${entry.label} ${entry.preview !== undefined ? entry.preview : entry.pattern}`;
			return said.toLowerCase().includes(query);
		});
	}

	function drawPalette() {
		if (!paletteList) {
			return;
		}
		const matches = paletteMatches();
		paletteList.replaceChildren();
		// Reading something that is already there comes first: it is the commoner answer, and the
		// only one that leaves no word behind for the reader to replace.
		if (matches.some(entry => entry.name)) {
			const heading = document.createElement('li');
			heading.className = 'palette-heading';
			heading.textContent = 'read a name';
			paletteList.appendChild(heading);
		}
		matches.forEach((entry, index) => {
			const row = document.createElement('li');
			row.className = `palette-row${index === 0 ? ' is-picked' : ''}`;
			row.setAttribute('role', 'option');
			// A name has no kind to draw and says everything in its own label, so it gets neither an
			// icon nor a second column repeating itself.
			if (!entry.name) {
				row.appendChild(icon(entry.kind));
			}
			const label = document.createElement('span');
			label.className = entry.name ? 'palette-label is-name' : 'palette-label';
			label.textContent = entry.name || entry.label;
			row.appendChild(label);
			const shows = document.createElement('span');
			shows.className = 'palette-pattern';
			// A name says where it came from; a template says what it will write - expanded against the
			// pin by the extension, which is where the bracketing rule lives.
			shows.textContent = entry.name
				? entry.from
				: (entry.preview !== undefined ? entry.preview : entry.pattern).split('\n')[0];
			row.appendChild(shows);
			row.addEventListener('mousedown', event => {
				event.preventDefault();
				pickFromPalette(entry);
			});
			paletteList.appendChild(row);
		});
		if (!matches.length) {
			const empty = document.createElement('li');
			empty.className = 'palette-empty';
			empty.textContent = 'Nothing here by that name';
			paletteList.appendChild(empty);
		}
	}

	function pickFromPalette(entry) {
		const choose = paletteChoice;
		closePalette();
		if (choose) {
			choose.run(entry);
		}
	}

	function movePaletteChoice(by) {
		const rows = [...paletteList.querySelectorAll('.palette-row')];
		if (!rows.length) {
			return;
		}
		const at = rows.findIndex(row => row.classList.contains('is-picked'));
		const next = (at + by + rows.length) % rows.length;
		rows.forEach((row, index) => row.classList.toggle('is-picked', index === next));
		rows[next].scrollIntoView({ block: 'nearest' });
	}

	// Both belong to the palette, which the bar may not have: this file is read off disk beside
	// markup the extension renders, and a panel put up across a version change finds it missing.
	if (paletteSearch) {
		paletteSearch.addEventListener('input', () => {
			if (!palette.classList.contains('is-naming')) {
				drawPalette();
			}
		});
		paletteSearch.addEventListener('keydown', event => {
			if (palette.classList.contains('is-naming')) {
				if (event.key === 'Enter' && paletteSearch.value.trim()) {
					const run = naming;
					const written = paletteSearch.value.trim();
					closePalette();
					run(written);
				} else if (event.key !== 'Escape') {
					return;
				} else {
					closePalette();
				}
				event.preventDefault();
				event.stopPropagation();
				return;
			}
			if (event.key === 'Escape') { closePalette(); }
			else if (event.key === 'ArrowDown') { movePaletteChoice(1); }
			else if (event.key === 'ArrowUp') { movePaletteChoice(-1); }
			else if (event.key === 'Enter') {
				const picked = paletteList.querySelector('.palette-row.is-picked');
				const at = [...paletteList.querySelectorAll('.palette-row')].indexOf(picked);
				const entry = paletteMatches()[at];
				if (entry) { pickFromPalette(entry); }
			} else {
				return;
			}
			event.preventDefault();
			event.stopPropagation();
		});
	}

	/** The statement a new one should follow: the one picked out, else the last one there is. */
	function anchorForInsert() {
		const nodes = current ? current.blueprint.nodes : [];
		const steps = nodes.filter(node => node.kind === 'entry'
			|| node.inputs.some(pin => pin.kind === 'exec') || node.outputs.some(pin => pin.kind === 'exec'));
		const chosen = steps.filter(node => selection.has(node.id));
		if (chosen.length === 1) {
			return chosen[0].id;
		}
		// An empty function has only its entry, and the planner reads that as "first in the body".
		return steps.length ? steps[steps.length - 1].id : undefined;
	}

	function openStatementPalette(clientX, clientY, after, pin, before) {
		const anchor = after || anchorForInsert();
		if (!anchor) {
			return;
		}
		openPalette(clientX, clientY, current && current.templates ? current.templates.statements : [], {
			run: entry => vscode.postMessage({ type: 'insertTemplate', template: entry.id, after: anchor, ...(pin ? { pin } : {}), ...(before ? { before: true } : {}) }),
		});
	}

	/**
	 * What could read a name, each row showing the line it would write. Asked of the extension: what
	 * a row writes depends on which names are taken and whether this one can be set, and the row has
	 * to say exactly what will be written.
	 */
	let pendingReadings;
	function openReadingPalette(clientX, clientY, nodeId, pinId) {
		pendingReadings = { node: nodeId, pin: pinId, x: clientX, y: clientY };
		vscode.postMessage({ type: 'askReadings', node: nodeId, pin: pinId });
	}

	/** An execution output that leads somewhere other than "after the whole node". */
	function isInnerExecPin(nodeId, pinId) {
		const node = current && current.blueprint.nodes.find(candidate => candidate.id === nodeId);
		const pin = node && pinId && node.outputs.find(candidate => candidate.id === pinId);
		return !!pin && pin.kind === 'exec' && pin.id !== 'out' && pin.id !== 'completed';
	}

	function openMenu(clientX, clientY, nodeId, pinId) {
		const items = nodeId
			? [
				...(nodeIs(nodeId, 'lambda')
					? [{ label: 'Open This Function', shortcut: 'Double-click', run: () => vscode.postMessage({ type: 'drill', node: nodeId }) }]
					: []),
				{ label: 'Open in Code', shortcut: nodeIs(nodeId, 'lambda') ? 'Alt+Double-click' : 'Double-click', run: () => vscode.postMessage({ type: 'reveal', node: nodeId }) },
				...(nodeIsCall(nodeId)
					? [{ label: 'Add Argument', run: () => vscode.postMessage({ type: 'edit', edit: { op: 'addArgument', node: nodeId } }) }]
					: []),
				...(isArgumentPin(nodeId, pinId)
					? [{ label: 'Remove This Argument', run: () => vscode.postMessage({ type: 'edit', edit: { op: 'removeArgument', node: nodeId, pin: pinId } }) }]
					: []),
				...(isInnerExecPin(nodeId, pinId)
					? [
						{ label: 'Add Node Here...', run: () => openStatementPalette(clientX, clientY, nodeId, pinId) },
						{ label: 'Paste Here', run: () => pasteAfter(nodeId, pinId) },
					]
					: []),
				{ label: 'Add Node After...', shortcut: '+', run: () => openStatementPalette(clientX, clientY, nodeId) },
				{ label: 'Type a Statement After', run: () => {
					const element = nodesLayer.querySelector(`.node[data-node="${nodeId}"]`);
					const node = current.blueprint.nodes.find(candidate => candidate.id === nodeId);
					if (element && node) { insertAfter(node, element); }
				} },
				{ label: nodeHas(nodeId, 'note') ? 'Edit Comment' : 'Add Comment', run: () => {
					const element = nodesLayer.querySelector(`.node[data-node="${nodeId}"]`);
					const node = current.blueprint.nodes.find(candidate => candidate.id === nodeId);
					if (!element || !node) { return; }
					const existing = element.querySelector('.node-note');
					existing ? editNote(node, existing) : addNote(node, element);
				} },
				...(nodeIs(nodeId, 'branch') && nodeHas(nodeId, 'thenSpan') && !nodeHas(nodeId, 'elseSpan')
					? [{ label: 'Add Else', run: () => vscode.postMessage({ type: 'edit', edit: { op: 'addElse', node: nodeId } }) }]
					: []),
				...wrapItems(nodeId),
				...alignmentItems(),
				{ separator: true },
				{ label: 'Ring These Together', run: groupSelected },
				...(groupOf(nodeId) >= 0
					? [{ label: 'Take the Ring Away', run: () => vscode.postMessage({ type: 'group', at: groupOf(nodeId), title: '', nodes: [] }) }]
					: []),
				{ label: 'Collapse to Function', run: () => {
					// The statements picked out, not the values a box drawn round them also caught.
					const picked = selection.has(nodeId) ? statementSelection() : [];
					vscode.postMessage({ type: 'collapse', nodes: picked.length ? picked : [nodeId] });
				} },
				{ label: 'Toggle Breakpoint', shortcut: 'F9', run: () => vscode.postMessage({ type: 'toggleBreakpoint', nodes: selection.has(nodeId) ? [...selection] : [nodeId] }) },
				{ label: 'Copy', shortcut: 'Ctrl+C', run: copySelected },
				{ label: 'Paste After', shortcut: 'Ctrl+V', run: () => pasteAfter(nodeId) },
				{ label: 'Delete', shortcut: 'Del', run: removeSelected },
			]
			: [
				{ label: 'Add Node...', shortcut: 'A', run: () => openStatementPalette(clientX, clientY) },
				{ label: 'Ask AI to Change This Function...', run: askAi },
				...wrapItems(undefined),
				{ separator: true },
				{ label: 'Find...', shortcut: 'Ctrl+F', run: openFind },
				{ label: 'Frame All', shortcut: 'Home', run: () => frameAll() },
				{ label: 'Reset Zoom', shortcut: 'Ctrl+0', run: () => { view.scale = 1; applyView(); } },
				{
					label: document.body.classList.contains('is-mapless') ? 'Show the Minimap' : 'Hide the Minimap',
					shortcut: 'M',
					run: () => { document.body.classList.toggle('is-mapless'); drawMinimap(); },
				},
				{ separator: true },
				{ label: 'Rearrange', run: rearrangeAll },
				{ label: 'Show the Walkthrough', run: startTour },
			];

		menu.replaceChildren();
		for (const item of items) {
			if (item.separator) {
				menu.appendChild(document.createElement('hr'));
				continue;
			}
			const button = document.createElement('button');
			const label = document.createElement('span');
			label.textContent = item.label;
			button.appendChild(label);
			if (item.shortcut) {
				const shortcut = document.createElement('span');
				shortcut.className = 'shortcut';
				shortcut.textContent = item.shortcut;
				button.appendChild(shortcut);
			}
			button.addEventListener('click', () => {
				closeMenu();
				item.run();
			});
			menu.appendChild(button);
		}

		menu.style.display = 'block';
		menu.classList.add('is-open');
		// Its laid-out size, not its drawn one: it arrives from 0.95, and would be placed as if smaller.
		const rect = { width: menu.offsetWidth, height: menu.offsetHeight };
		placeAtPointer(menu, clientX, clientY, Math.min(clientX, window.innerWidth - rect.width - 8), Math.min(clientY, window.innerHeight - rect.height - 8));
	}

	/**
	 * Puts a menu at `left`/`top` and grows it out of the point that was clicked, which is its top
	 * left corner only until it is pushed back from an edge of the panel. A dropdown grows out of
	 * what opened it (`primitives-radix-dropdown-menu`).
	 * @param {HTMLElement} element
	 * @param {number} clientX @param {number} clientY @param {number} left @param {number} top
	 */
	function placeAtPointer(element, clientX, clientY, left, top) {
		element.style.left = `${left}px`;
		element.style.top = `${top}px`;
		element.style.transformOrigin = `${clientX - left}px ${clientY - top}px`;
	}

	function closeMenu() {
		menu.style.display = 'none';
		menu.classList.remove('is-open');
	}

	function askAi() {
		say('Say what to change in the Nexus AI panel', false);
		vscode.postMessage({ type: 'ask' });
	}

	function rearrangeAll() {
		places = new Map();
		// The extension forgets the knots with the positions; drawn on, they would stay where the old
		// layout had them while the boxes move, and dragging one would write it back.
		if (current) {
			current.reroutes = {};
		}
		vscode.postMessage({ type: 'rearrange' });
		render();
		frameAll();
	}

	// --- finding something ----------------------------------------------------------------------

	// The search itself is done where the drawing is made, so there is one set of rules for what a
	// word matches rather than a second copy here that drifts.
	const find = {
		panel: document.getElementById('find'),
		input: document.getElementById('find-input'),
		count: document.getElementById('find-count'),
		list: document.getElementById('find-list'),
	};
	let hits = [];
	let atHit = -1;

	function openFind() {
		document.body.classList.add('is-finding');
		find.input.focus();
		find.input.select();
		askFind();
	}

	function closeFind() {
		document.body.classList.remove('is-finding');
		hits = [];
		atHit = -1;
		renderHits();
		paintFound();
	}

	function askFind() {
		vscode.postMessage({ type: 'find', query: find.input.value });
	}

	/** An answer to a query nobody is typing any more is stale, and would fight what is on screen. */
	function showHits(query, found) {
		if (query !== find.input.value) {
			return;
		}
		hits = found;
		atHit = found.length ? 0 : -1;
		renderHits();
		paintFound();
		if (atHit >= 0) {
			bringIntoView(hits[atHit].node);
		}
	}

	function step(delta) {
		if (hits.length === 0) {
			return;
		}
		atHit = (atHit + delta + hits.length) % hits.length;
		renderHits();
		paintFound();
		bringIntoView(hits[atHit].node);
	}

	function goTo(index) {
		atHit = index;
		renderHits();
		paintFound();
		bringIntoView(hits[index].node);
	}

	function renderHits() {
		find.count.textContent = hits.length ? `${atHit + 1}/${hits.length}` : (find.input.value.trim() ? 'none' : '');
		find.list.replaceChildren();
		hits.forEach((hit, index) => {
			const row = document.createElement('li');
			row.className = `find-hit${index === atHit ? ' is-current' : ''}`;
			for (const [className, text] of [
				['find-hit-title', hit.title],
				['find-hit-part', hit.part],
				['find-hit-text', hit.text],
				['find-hit-line', String(hit.line)],
			]) {
				const part = document.createElement('span');
				part.className = className;
				part.textContent = text;
				row.appendChild(part);
			}
			row.title = `${hit.kind} on line ${hit.line}`;
			row.addEventListener('click', () => goTo(index));
			find.list.appendChild(row);
		});
	}

	function paintFound() {
		const found = new Set(hits.map(hit => hit.node));
		const here = atHit >= 0 ? hits[atHit].node : undefined;
		for (const element of nodesLayer.querySelectorAll('.node')) {
			element.classList.toggle('is-found', found.has(element.dataset.node));
			element.classList.toggle('is-found-current', element.dataset.node === here);
		}
		drawMinimap();
	}

	/**
	 * Puts a node on screen, and only if it is not already there: refining a query that keeps
	 * matching the same statement should leave the view exactly where the reader put it.
	 */
	function bringIntoView(nodeId) {
		const box = geometry.get(nodeId);
		if (!box) {
			return;
		}
		const rect = surface.getBoundingClientRect();
		const margin = 24;
		const left = view.x + box.x * view.scale;
		const top = view.y + box.y * view.scale;
		if (left >= margin && top >= margin
			&& left + box.width * view.scale <= rect.width - margin
			&& top + box.height * view.scale <= rect.height - margin) {
			return;
		}
		view.x = rect.width / 2 - (box.x + box.width / 2) * view.scale;
		view.y = rect.height / 2 - (box.y + box.height / 2) * view.scale;
		applyView();
	}

	find.input.addEventListener('input', askFind);
	find.input.addEventListener('keydown', event => {
		if (event.key === 'Enter') {
			event.preventDefault();
			step(event.shiftKey ? -1 : 1);
		} else if (event.key === 'Escape') {
			event.preventDefault();
			closeFind();
		}
	});
	document.getElementById('find-next').addEventListener('click', () => step(1));
	document.getElementById('find-prev').addEventListener('click', () => step(-1));
	document.getElementById('find-close').addEventListener('click', closeFind);

	// --- tidying up -----------------------------------------------------------------------------

	// Where the tidied nodes end up is worked out and remembered on the other side, because what is
	// remembered outlives the ids these nodes have today.
	function tidy(mode) {
		if (selection.size < 2) {
			say('Pick out two or more nodes first', true);
			return;
		}
		vscode.postMessage({ type: 'arrange', mode, nodes: [...selection] });
	}

	function moveTo(next) {
		const ids = Object.keys(next);
		for (const id of ids) {
			const point = next[id];
			places.set(id, point);
			const box = geometry.get(id);
			if (box) {
				geometry.set(id, { ...box, x: point.x, y: point.y });
			}
			const element = nodesLayer.querySelector(`.node[data-node="${id}"]`);
			if (element) {
				element.style.left = `${point.x}px`;
				element.style.top = `${point.y}px`;
			}
		}
		repaintWires(new Set(ids));
		drawMinimap();
	}

	// --- the minimap ----------------------------------------------------------------------------

	// At its widest a function here draws eight screens across. This is how a reader knows which of
	// the eight they are on, and it is the fastest way to get to another one.
	// --- a change, as a difference between two drawings ------------------------------------------

	// Three drawings of one function - as it is, as it would be, and both at once - all in one set of
	// names, so a box is carried from where it was to where it will be rather than destroyed and
	// rebuilt somewhere else. That matters more here than anywhere else on this canvas: measured over
	// this repository's own history, 63% of the nodes a change does not touch end up somewhere else
	// when the two sides are laid out on their own, a median of 548px away. A drawing where two
	// thirds of it jumped is a worse way of seeing a change than the text was.
	//
	// So the switch between states is staged, and only one kind of thing happens at a time: what is
	// leaving fades out, then what stays travels, then what is arriving fades in. Never overlapping -
	// the whole value of staging is that the reader knows in advance which kind of change they are
	// being shown. Going from one end state to the other goes through the middle for the same reason.

	/** @type {any} */
	let diff;
	let diffSide = 'both';
	let sliding = false;
	/**
	 * Why the last comparison ended, said instead of the node count by whatever is drawn next.
	 *
	 * Held for a few seconds rather than for one drawing. Answering often changes the file, which
	 * draws the canvas a second time a moment later - and with a one-shot the reason was replaced by
	 * "3 nodes" before anybody could have read it, which is the same disappearing act it was meant
	 * to fix.
	 */
	let ending;
	let endingUntil = 0;

	const FADE_MS = 140;
	/** How long the reason a comparison ended outlives it, whatever is drawn in the meantime. */
	const REASON_MS = 6000;

	// The mark a box wears in its corner and the one its row wears in the list: the same character in
	// both places, so a row and a box are plainly the same thing. A real minus rather than a hyphen,
	// because at 11px a hyphen beside a `+` reads as a smaller plus.
	// allow-any-unicode-next-line
	const DIFF_MARKS = { added: '+', removed: '\u2212', changed: '~', moved: '\u2195' };

	const diffChrome = {
		bar: document.getElementById('diff-bar'),
		label: document.getElementById('diff-label'),
		counts: document.getElementById('diff-counts'),
		accept: document.getElementById('diff-accept'),
		reject: document.getElementById('diff-reject'),
		list: document.getElementById('diff-list'),
		title: document.getElementById('diff-changes-title'),
		panel: document.getElementById('diff-changes'),
		fold: document.getElementById('diff-changes-fold'),
		buttons: {
			before: document.getElementById('diff-before'),
			both: document.getElementById('diff-both'),
			after: document.getElementById('diff-after'),
		},
	};

	// Animate UI's helpers (nexusMotion.js): the pill under Before, Both or After slides between them
	// as `primitives-animate-tabs` does, and one highlight slides under the rows of the menu, the
	// palette and the find list. None of it moves the drawing, which has its own rules (notes/diff.md).
	const motion = /** @type {any} */ (window).nexusMotion;
	const diffStates = document.getElementById('diff-states');
	const diffIndicator = motion && diffStates ? new motion.SlidingIndicator(diffStates, 'diff-state-indicator', 'tabs') : undefined;
	if (motion) {
		motion.highlight(menu, { item: 'button', className: 'menu-highlight' });
		motion.highlight(paletteList, { item: '.palette-row', current: '.palette-row.is-picked', className: 'pick-highlight' });
		motion.highlight(find.list, { item: '.find-hit', current: '.find-hit.is-current', className: 'pick-highlight' });
		motion.highlight(diffChrome.list, { item: '.diff-row-button', className: 'row-highlight' });
	}

	/**
	 * Motion driven from here is not covered by either reduce-motion switch: the media query and the
	 * workbench's own class both reach stylesheets, and this moves boxes frame by frame. So both are
	 * read out loud, and with either one on the states simply swap.
	 */
	function reducedMotion() {
		return document.body.classList.contains('vscode-reduce-motion')
			|| (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
	}

	function wait(ms) {
		return new Promise(done => setTimeout(done, ms));
	}

	function mix(from, to, t) {
		return from + (to - from) * t;
	}

	/**
	 * What `render` needs, made out of one of the three states.
	 *
	 * With motion off every state is laid out on the *middle* one's places instead of its own. That
	 * is the trade this canvas makes rather than cutting between two layouts: measured over this
	 * repository's history, 63% of the nodes a change does not touch sit somewhere else when the two
	 * sides are laid out on their own, so a cut moves two thirds of the drawing at once with nothing
	 * to explain it - which is the unreadable thing the travelling exists to avoid, arrived at by a
	 * different route. Laid out on the union nothing moves at all, and the price is a gap where
	 * something was taken away. The bar says so, because it is a promise being traded rather than
	 * kept quietly.
	 */
	function drawingOf(side) {
		const state = diff.states[side];
		return {
			type: 'render',
			blueprint: state.blueprint,
			layout: reducedMotion() ? diff.states.both.layout : state.layout,
			connected: state.connected,
			types: diff.types,
			families: diff.families,
			metrics: diff.metrics,
			places: {},
			groups: [],
			functions: [],
			active: 0,
			trail: [],
		};
	}

	function showDiff(drawing) {
		diff = drawing;
		diffSide = 'both';
		sliding = false;
		ending = undefined;
		endingUntil = 0;
		selection = new Set();
		hits = [];
		places = new Map();
		document.body.classList.remove('is-empty');
		document.body.classList.add('is-diffing');
		// The review is hidden while comparing and comes back already open, which is not a fold.
		diffChrome.panel.classList.remove('is-unfolding');
		review.panel.classList.remove('is-unfolding');
		current = drawingOf('both');
		// The chrome first. It is what switches the answer back on, and a drawing that threw would
		// otherwise leave both buttons dead over a comparison this side is still holding - which the
		// extension answers by refusing to draw anything at all. Nothing would get out of that.
		drawDiffChrome();
		render();
		frameChanged();
		say(reducedMotion() ? 'Motion is off, so all three are laid out alike and nothing moves.' : '', false);
	}

	/**
	 * Takes a comparison down and says why.
	 *
	 * The reason is left for the drawing that follows rather than written now: every one of these is
	 * followed by a fresh drawing of the file, and that ends by saying how many nodes it has - so
	 * "The file changed, so this comparison is out of date" was on screen for less than a frame and
	 * nobody ever read one.
	 */
	function endDiff(reason) {
		if (!diff) {
			return;
		}
		diff = undefined;
		sliding = false;
		document.body.classList.remove('is-diffing');
		ending = reason;
		endingUntil = Date.now() + REASON_MS;
		say(reason, false);
	}

	/** Which of the three a node and a wire belong to, so the classes say the same thing the list does. */
	function paintDiff() {
		if (!diff) {
			return;
		}
		const states = new Map(diff.nodes.map(node => [node.id, node.change]));
		for (const element of nodesLayer.querySelectorAll('.node')) {
			const change = states.get(element.dataset.node) || 'same';
			element.classList.add(`diff-${change}`);
			if (change !== 'same') {
				const badge = document.createElement('span');
				badge.className = 'diff-badge';
				badge.textContent = DIFF_MARKS[change];
				// The badge is a picture of the word beside it; a reader hearing the row does not need
				// it twice, and a reader seeing it has the word in the list.
				badge.setAttribute('aria-hidden', 'true');
				element.appendChild(badge);
			}
		}
		// A wire's own change, keyed the way the wire itself is: two pins and a kind. The paths are
		// drawn in the order the blueprint holds them, which is the order they were sent in.
		const wires = new Map(diff.wires.map(wire =>
			[`${wire.from.node}/${wire.from.pin}>${wire.to.node}/${wire.to.pin}/${wire.kind}`, wire.change]));
		current.blueprint.wires.forEach((wire, index) => {
			const path = wiresLayer.querySelector(`.wire[data-wire="${index}"]`);
			if (!path) {
				return;
			}
			const change = wires.get(`${wire.from.node}/${wire.from.pin}>${wire.to.node}/${wire.to.pin}/${wire.kind}`) || 'same';
			path.classList.add(`diff-${change}`);
		});
	}

	/** Opens on what changed rather than on the whole function: a difference is about its changes. */
	function frameChanged() {
		const wanted = new Set(diff.changes.map(change => change.node));
		const boxes = current.layout.boxes.filter(box => wanted.has(box.id));
		if (!boxes.length) {
			frameAll();
			return;
		}
		const rect = surface.getBoundingClientRect();
		let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
		for (const box of boxes) {
			minX = Math.min(minX, box.x);
			minY = Math.min(minY, box.y);
			maxX = Math.max(maxX, box.x + box.width);
			maxY = Math.max(maxY, box.y + box.height);
		}
		const margin = 60;
		view.scale = Math.max(MIN_SCALE, Math.min(1,
			(rect.width - margin * 2) / Math.max(1, maxX - minX),
			(rect.height - margin * 2) / Math.max(1, maxY - minY)));
		view.x = rect.width / 2 - ((minX + maxX) / 2) * view.scale;
		view.y = rect.height / 2 - ((minY + maxY) / 2) * view.scale;
		applyView();
	}

	function drawDiffChrome() {
		// Switched back on by every redraw. Without this the second comparison of a session finds a
		// dead bar: answering the first one switched both buttons off and nothing ever switched them
		// back, so Accept and Reject were there, looked pressable, and did nothing at all. The panel's
		// own pending bar has this bug written on it in the same words.
		diffChrome.accept.disabled = false;
		diffChrome.reject.disabled = false;
		diffChrome.label.textContent = diff.label;
		diffChrome.label.title = diff.label;
		const counts = diff.counts;
		const parts = [];
		for (const [name, mark] of Object.entries(DIFF_MARKS)) {
			if (counts[name]) {
				parts.push(`${mark}${counts[name]}`);
			}
		}
		diffChrome.counts.textContent = parts.join(' ');
		diffChrome.counts.title = spokenCounts(counts);
		diffChrome.counts.setAttribute('aria-label', spokenCounts(counts));
		diffChrome.title.textContent = diff.changes.length === 1 ? '1 change' : `${diff.changes.length} changes`;
		markDiffSide();

		diffChrome.list.replaceChildren();
		for (const change of diff.changes) {
			const row = document.createElement('li');
			row.className = `diff-row is-${change.change}`;
			const button = document.createElement('button');
			button.type = 'button';
			button.className = 'diff-row-button';
			const mark = document.createElement('span');
			mark.className = 'diff-row-mark';
			mark.textContent = DIFF_MARKS[change.change];
			mark.setAttribute('aria-hidden', 'true');
			const said = document.createElement('span');
			said.className = 'diff-row-said';
			said.textContent = change.said;
			const where = document.createElement('span');
			where.className = 'diff-row-line';
			where.textContent = `line ${change.line}`;
			button.append(mark, said, where);
			// The canvas is a pile of divs and says nothing useful when it is read out. The list is
			// the same information in sentences, and this is what a reader hears - and, because the
			// row is one line in a narrow panel and the interesting half of a rewiring is at the end
			// of it, what they get on hovering the half that did not fit.
			button.setAttribute('aria-label', `${change.said}, line ${change.line}`);
			button.title = change.said;
			button.addEventListener('click', () => {
				selection = new Set([change.node]);
				paintSelection();
				bringIntoView(change.node);
			});
			button.addEventListener('mouseenter', () => markNode(change.node, true));
			button.addEventListener('mouseleave', () => markNode(change.node, false));
			row.appendChild(button);
			diffChrome.list.appendChild(row);
		}
	}

	function spokenCounts(counts) {
		const said = [];
		const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
		if (counts.added) { said.push(plural(counts.added, 'node') + ' added'); }
		if (counts.removed) { said.push(plural(counts.removed, 'node') + ' removed'); }
		if (counts.changed) { said.push(plural(counts.changed, 'node') + ' changed'); }
		if (counts.moved) { said.push(plural(counts.moved, 'node') + ' moved'); }
		return said.length ? said.join(', ') : 'nothing changed';
	}

	function markDiffSide() {
		for (const [side, button] of Object.entries(diffChrome.buttons)) {
			const on = side === diffSide;
			button.classList.toggle('is-on', on);
			button.setAttribute('aria-checked', String(on));
			button.tabIndex = on ? 0 : -1;
		}
		diffIndicator?.moveTo(diffChrome.buttons[diffSide]);
	}

	/**
	 * Puts a state on screen, travelling to it rather than cutting.
	 *
	 * From one end to the other by way of the middle: going straight would have things leaving and
	 * arriving in the same movement, and the reader would have no way of telling which was which.
	 */
	async function goToDiffSide(next) {
		if (!diff || sliding || next === diffSide) {
			return;
		}
		const path = (diffSide === 'before' && next === 'after') || (diffSide === 'after' && next === 'before')
			? ['both', next]
			: [next];
		const mine = diff;
		sliding = true;
		try {
			for (const leg of path) {
				await travelTo(leg);
				// Answered, or the file moved: there is nothing left to travel to.
				if (diff !== mine) {
					return;
				}
			}
			markDiffSide();
		} finally {
			sliding = false;
		}
	}

	/**
	 * One leg of the journey. Everything it needs is taken before the first wait, and every wait is
	 * followed by a look to see whether the comparison is still there: a leg lasts the better part of
	 * a second, and in that time the change can be answered from the panel or the file can move under
	 * it - both of which end the comparison. Read afterwards, `diff` is nothing and the leg throws
	 * halfway through, leaving the canvas holding a drawing of two readings with no bar over it.
	 */
	async function travelTo(target) {
		const quiet = reducedMotion();
		const from = diff.states[diffSide];
		const to = diff.states[target];
		const union = diff.states.both;
		const slideMs = diff.slideMs;
		const mine = diff;
		const gone = () => diff !== mine;
		const staying = new Set(to.blueprint.nodes.map(node => node.id));

		// One: what is going, goes. Nothing moves while it does.
		if (!quiet) {
			let leaving = 0;
			for (const element of nodesLayer.querySelectorAll('.node')) {
				if (!staying.has(element.dataset.node)) {
					element.classList.add('is-leaving');
					leaving++;
				}
			}
			const here = new Set(to.blueprint.wires.map(wireKeyOf));
			from.blueprint.wires.forEach((wire, index) => {
				if (!here.has(wireKeyOf(wire))) {
					const path = wiresLayer.querySelector(`.wire[data-wire="${index}"]`);
					if (path) {
						path.classList.add('is-leaving');
						leaving++;
					}
				}
			});
			if (leaving) {
				await wait(FADE_MS);
				if (gone()) {
					return;
				}
			}
		}

		const was = new Set(from.blueprint.nodes.map(node => node.id));
		diffSide = target;
		current = drawingOf(target);
		render();
		// Rebuilt for where it is going, then put straight back to where it is coming from, in the same
		// task - because the first frame of the journey is a task away and the browser paints in
		// between. Sampled through a transition, the boxes appeared at their destination for one frame
		// and then jumped back to the start to travel: a flicker, on the one gesture whose whole job is
		// to make sure nothing appears anywhere without moving there.
		if (!quiet) {
			current.layout = from.layout;
			applyBoxes(from.layout.boxes);
			repaintAllWires();
		}
		markDiffSide();

		const arriving = [];
		for (const element of nodesLayer.querySelectorAll('.node')) {
			if (!was.has(element.dataset.node)) {
				element.classList.add('is-arriving');
				arriving.push(element);
			}
		}

		// Two: what stays, travels. The wires are redrawn every frame from the same places the boxes
		// are put at, so a wire cannot lag behind the box it is attached to.
		if (!quiet) {
			await slide(from.layout, to.layout, slideMs, gone);
			if (gone()) {
				return;
			}
		}
		current.layout = quiet ? union.layout : to.layout;
		applyBoxes(current.layout.boxes);
		repaintAllWires();

		// Three: what is arriving, arrives.
		if (arriving.length && !quiet) {
			await new Promise(done => requestAnimationFrame(() => done(undefined)));
			if (gone()) {
				return;
			}
		}
		for (const element of arriving) {
			element.classList.remove('is-arriving');
		}
		if (arriving.length && !quiet) {
			await wait(FADE_MS);
		}
		drawMinimap();
	}

	function wireKeyOf(wire) {
		return `${wire.from.node}/${wire.from.pin}>${wire.to.node}/${wire.to.pin}/${wire.kind}`;
	}

	/** Where every box is now, written onto the drawing and onto the elements showing it. */
	function applyBoxes(boxes) {
		geometry = new Map();
		for (const box of boxes) {
			geometry.set(box.id, { x: box.x, y: box.y, width: box.width, height: box.height });
			const element = nodesLayer.querySelector(`.node[data-node="${box.id}"]`);
			if (element) {
				element.style.left = `${box.x}px`;
				element.style.top = `${box.y}px`;
				element.style.width = `${box.width}px`;
			}
		}
	}

	function repaintAllWires() {
		for (const path of wiresLayer.querySelectorAll('.wire')) {
			setWirePath(path);
		}
	}

	/** A node's pins part of the way between two layouts, inputs and outputs each on their own. */
	function blendPins(from, to, t) {
		return to && { in: blendSide(from && from.in, to.in, t), out: blendSide(from && from.out, to.out, t) };
	}

	function blendSide(from, to, t) {
		const blended = {};
		for (const [id, place] of Object.entries(to || {})) {
			const was = from && from[id];
			blended[id] = was
				? { x: mix(was.x, place.x, t), y: mix(was.y, place.y, t), axis: place.axis }
				: place;
		}
		return blended;
	}

	/**
	 * Moves every box from where it is to where it is going, a frame at a time.
	 *
	 * `gone` is not a nicety. Each frame writes `current.layout` and rebuilds `geometry` out of the
	 * comparison's own names, and a frame that lands after the comparison has ended writes those over
	 * a drawing of the real file: no name matches, so every wire loses both its ends and collapses to
	 * the origin, and the minimap, dragging and selection all go with it. Accepting mid-travel was
	 * enough to do it.
	 */
	function slide(from, to, ms, gone) {
		const wasBox = new Map(from.boxes.map(box => [box.id, box]));
		const started = performance.now();
		return new Promise(done => {
			const frame = now => {
				if (gone()) {
					done(undefined);
					return;
				}
				const t = ms <= 0 ? 1 : Math.min(1, (now - started) / ms);
				// Out rather than in-and-out: what the eye has to follow is where a box ends up, and
				// easing out puts most of the movement at the start and lands it gently.
				const eased = 1 - Math.pow(1 - t, 3);
				const boxes = [];
				const pins = {};
				for (const box of to.boxes) {
					const before = wasBox.get(box.id) || box;
					boxes.push({
						id: box.id,
						x: mix(before.x, box.x, eased),
						y: mix(before.y, box.y, eased),
						width: mix(before.width, box.width, eased),
						height: mix(before.height, box.height, eased),
						depth: box.depth,
						note: box.note,
					});
					pins[box.id] = blendPins(from.pins[box.id], to.pins[box.id], eased);
				}
				current.layout = { boxes, pins, width: to.width, height: to.height };
				applyBoxes(boxes);
				repaintAllWires();
				if (t < 1) {
					requestAnimationFrame(frame);
				} else {
					done(undefined);
				}
			};
			requestAnimationFrame(frame);
		});
	}

	for (const [side, button] of Object.entries(diffChrome.buttons)) {
		button.addEventListener('click', () => void goToDiffSide(side));
	}
	diffChrome.accept.addEventListener('click', () => answerDiff(true));
	diffChrome.reject.addEventListener('click', () => answerDiff(false));
	diffChrome.fold.addEventListener('click', () => {
		const folded = diffChrome.panel.classList.toggle('is-folded');
		// Opened by the reader, so it opens as an accordion; see `is-unfolding` in canvas.css.
		diffChrome.panel.classList.toggle('is-unfolding', !folded);
		diffChrome.fold.textContent = folded ? '+' : '-';
		diffChrome.fold.title = folded ? 'Show the changes' : 'Hide the changes';
	});

	function answerDiff(accepted) {
		if (!diff) {
			return;
		}
		// Both are switched off the moment either is pressed. The answer is carried out by whoever
		// proposed the change, which takes a moment, and two answers to one change is the failure
		// this whole surface exists to avoid.
		diffChrome.accept.disabled = true;
		diffChrome.reject.disabled = true;
		vscode.postMessage({ type: 'diffSettle', accepted });
	}

	const minimap = /** @type {HTMLCanvasElement} */ (document.getElementById('minimap'));
	const paper = minimap.getContext('2d');
	/** How graph coordinates map onto the minimap's own pixels, kept for turning a click back. */
	let mapFit = { scale: 1, x: 0, y: 0 };

	function graphBounds() {
		let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
		for (const box of geometry.values()) {
			minX = Math.min(minX, box.x);
			minY = Math.min(minY, box.y);
			maxX = Math.max(maxX, box.x + box.width);
			maxY = Math.max(maxY, box.y + box.height);
		}
		return minX === Infinity ? undefined : { minX, minY, maxX, maxY };
	}

	function readColour(name, fallback) {
		return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
	}

	function drawMinimap() {
		paper.clearRect(0, 0, minimap.width, minimap.height);
		const bounds = graphBounds();
		if (!bounds || document.body.classList.contains('is-mapless')) {
			return;
		}

		const pad = 8;
		const scale = Math.min(
			(minimap.width - pad * 2) / Math.max(1, bounds.maxX - bounds.minX),
			(minimap.height - pad * 2) / Math.max(1, bounds.maxY - bounds.minY));
		mapFit = {
			scale,
			x: pad + ((minimap.width - pad * 2) - (bounds.maxX - bounds.minX) * scale) / 2 - bounds.minX * scale,
			y: pad + ((minimap.height - pad * 2) - (bounds.maxY - bounds.minY) * scale) / 2 - bounds.minY * scale,
		};

		const found = new Set(hits.map(hit => hit.node));
		const quiet = readColour('--vscode-descriptionForeground', '#888');
		const picked = readColour('--vscode-focusBorder', '#4488ff');
		const marked = readColour('--family-array', '#e3c04b');
		for (const [id, box] of geometry) {
			paper.fillStyle = found.has(id) ? marked : selection.has(id) ? picked : quiet;
			paper.fillRect(
				mapFit.x + box.x * scale, mapFit.y + box.y * scale,
				Math.max(2, box.width * scale), Math.max(2, box.height * scale));
		}

		// The part of the graph on screen, which is the whole reason to look down here.
		const rect = surface.getBoundingClientRect();
		paper.strokeStyle = readColour('--vscode-foreground', '#ddd');
		paper.lineWidth = 2;
		paper.strokeRect(
			mapFit.x + (-view.x / view.scale) * scale, mapFit.y + (-view.y / view.scale) * scale,
			(rect.width / view.scale) * scale, (rect.height / view.scale) * scale);
	}

	minimap.addEventListener('pointerdown', event => {
		event.preventDefault();
		event.stopPropagation();
		capture(minimap, event.pointerId);

		const go = moveEvent => {
			const rect = minimap.getBoundingClientRect();
			const onMap = {
				x: (moveEvent.clientX - rect.left) / rect.width * minimap.width,
				y: (moveEvent.clientY - rect.top) / rect.height * minimap.height,
			};
			const surfaceRect = surface.getBoundingClientRect();
			view.x = surfaceRect.width / 2 - ((onMap.x - mapFit.x) / mapFit.scale) * view.scale;
			view.y = surfaceRect.height / 2 - ((onMap.y - mapFit.y) / mapFit.scale) * view.scale;
			applyView();
		};
		const up = () => {
			minimap.removeEventListener('pointermove', go);
			minimap.removeEventListener('pointerup', up);
		};
		go(event);
		minimap.addEventListener('pointermove', go);
		minimap.addEventListener('pointerup', up);
	});

	// --- proposed changes -------------------------------------------------------------------------

	// Somebody - a model, usually - has asked for changes to this function. Each one has already
	// been put to the planner, so the list says up front which it would refuse and why. Nothing has
	// touched the file, and nothing does until the reader picks.
	const review = {
		panel: document.getElementById('review'),
		grip: document.getElementById('review-grip'),
		fold: document.getElementById('review-fold'),
		title: document.getElementById('review-title'),
		list: document.getElementById('review-list'),
		apply: document.getElementById('review-apply'),
		dismiss: document.getElementById('review-dismiss'),
		graph: document.getElementById('review-graph'),
		items: [],
		/** Where the reader dragged it last, so a new set does not jump back across the canvas. */
		at: undefined,
	};
	// The proposals are rows of a list like any menu's, under the same one highlight.
	motion?.highlight(review.list, { item: '.review-item', className: 'row-highlight' });

	function showReview(label, items) {
		// Somebody asked for something concrete; the introduction can wait for another opening.
		document.body.classList.remove('is-touring');
		review.panel.classList.remove('is-folded', 'is-unfolding');
		review.fold.textContent = '-';
		if (review.at) {
			review.panel.style.left = `${review.at.left}px`;
			review.panel.style.top = `${review.at.top}px`;
			review.panel.style.right = 'auto';
		}
		review.title.textContent = label;
		showItems(items);
		document.body.classList.add('is-reviewing');
	}

	function showItems(items) {
		review.items = items;
		review.list.replaceChildren();

		for (const item of items) {
			const row = document.createElement('label');
			row.className = `review-item${item.accepted ? '' : ' is-refused'}${item.done ? ` is-${item.done}` : ''}`;

			const tick = document.createElement('input');
			tick.type = 'checkbox';
			tick.checked = item.accepted && !item.done;
			tick.disabled = !item.accepted || !!item.done;
			tick.dataset.index = String(item.index);
			row.appendChild(tick);

			const body = document.createElement('span');
			body.className = 'review-body';

			const summary = document.createElement('span');
			summary.className = 'review-summary';
			summary.textContent = item.summary;
			body.appendChild(summary);

			// An added statement has nothing it replaces, so it is shown only as what will be there.
			if (item.accepted && item.before !== undefined) {
				const before = document.createElement('code');
				before.className = 'review-before';
				before.textContent = item.before;
				body.appendChild(before);
			}
			if (item.accepted && item.after !== undefined) {
				const after = document.createElement('code');
				after.className = 'review-after';
				after.textContent = item.after;
				body.appendChild(after);
			}
			if (item.reason) {
				const reason = document.createElement('span');
				reason.className = 'review-reason';
				reason.textContent = item.done === 'refused' ? `not applied: ${item.reason}` : `refused: ${item.reason}`;
				body.appendChild(reason);
			}
			if (item.done === 'applied') {
				const done = document.createElement('span');
				done.className = 'review-done';
				done.textContent = 'applied';
				body.appendChild(done);
			}

			row.appendChild(body);
			row.addEventListener('mouseenter', () => markNode(item.node, true));
			row.addEventListener('mouseleave', () => markNode(item.node, false));
			review.list.appendChild(row);
		}

		const usable = items.filter(item => item.accepted && !item.done).length;
		review.apply.disabled = usable === 0;
		review.apply.textContent = usable === 0 ? 'Nothing to apply' : `Apply ${usable}`;
		review.dismiss.textContent = items.some(item => item.done) ? 'Close' : 'Dismiss';
	}

	/** Points at the node a proposal is about while the pointer is on its row. */
	function markNode(nodeId, on) {
		if (!nodeId) {
			return;
		}
		const element = nodesLayer.querySelector(`.node[data-node="${nodeId}"]`);
		if (element) {
			element.classList.toggle('is-proposed', on);
		}
		lightWires(nodeId, on);
	}

	// The same set the Apply button would carry out, seen as a picture first. Saying yes to the
	// picture says yes to exactly this set, which is why it is read off the same ticks.
	review.graph.addEventListener('click', () => {
		vscode.postMessage({
			type: 'reviewAsGraph',
			indexes: [...review.list.querySelectorAll('input:checked')].map(box => Number(box.dataset.index)),
		});
	});

	review.apply.addEventListener('click', () => {
		const indexes = [...review.list.querySelectorAll('input:checked')].map(box => Number(box.dataset.index));
		if (indexes.length) {
			review.apply.disabled = true;
			review.apply.textContent = 'Applying...';
			vscode.postMessage({ type: 'applyChanges', indexes });
		}
	});

	review.dismiss.addEventListener('click', () => {
		document.body.classList.remove('is-reviewing');
		vscode.postMessage({ type: 'reviewDismissed' });
	});

	// The list covers the graph it is talking about, so it folds away to its title bar and can be
	// dragged wherever it is not in the way. Where it was put is kept for the next set.
	review.fold.addEventListener('click', () => {
		const folded = review.panel.classList.toggle('is-folded');
		// Opened by the reader, so it opens as an accordion; see `is-unfolding` in canvas.css.
		review.panel.classList.toggle('is-unfolding', !folded);
		review.fold.textContent = folded ? '+' : '-';
		review.fold.title = folded ? 'Expand' : 'Collapse';
	});

	review.grip.addEventListener('pointerdown', event => {
		if (event.button !== 0 || event.target === review.fold) {
			return;
		}
		event.preventDefault();
		capture(review.grip, event.pointerId);
		const box = review.panel.getBoundingClientRect();
		const start = { x: event.clientX, y: event.clientY, left: box.left, top: box.top };

		const move = moveEvent => {
			const left = Math.min(Math.max(6, start.left + moveEvent.clientX - start.x), window.innerWidth - box.width - 6);
			const top = Math.min(Math.max(36, start.top + moveEvent.clientY - start.y), window.innerHeight - 44);
			review.panel.style.left = `${left}px`;
			review.panel.style.top = `${top}px`;
			review.panel.style.right = 'auto';
			review.at = { left, top };
		};
		const up = () => {
			review.grip.removeEventListener('pointermove', move);
			review.grip.removeEventListener('pointerup', up);
		};
		review.grip.addEventListener('pointermove', move);
		review.grip.addEventListener('pointerup', up);
	});

	// --- the walkthrough ------------------------------------------------------------------------

	const tour = {
		card: document.getElementById('tour-card'),
		spot: document.getElementById('tour-spot'),
		step: document.getElementById('tour-step'),
		title: document.getElementById('tour-title'),
		body: document.getElementById('tour-body'),
		dots: document.getElementById('tour-dots'),
		back: document.getElementById('tour-back'),
		next: document.getElementById('tour-next'),
		skip: document.getElementById('tour-skip'),
		at: 0,
	};

	const tourRoot = document.getElementById('tour');

	const firstNode = () => nodesLayer.querySelector('.node');
	const nodeWithPin = () => nodesLayer.querySelector('.node:has(.pin.is-editable)') || firstNode();

	const STEPS = [
		{
			title: 'This graph is your code',
			body: 'Every box here is one statement of the function on the left. There is no second copy: change the graph and the file changes, change the file and the graph follows.',
		},
		{
			title: 'Choosing what to look at',
			body: 'This picks which function is drawn. Put the cursor in a function in the editor and the canvas follows it there by itself.',
			target: () => picker,
		},
		{
			title: 'Getting around',
			body: 'Drag with the <kbd>right</kbd> or <kbd>middle</kbd> button to move the view, and the wheel to zoom towards the pointer. <kbd>F</kbd> frames the whole graph. The map in the corner is the whole function - click or drag on it to go there, and <kbd>M</kbd> puts it away.',
			target: () => minimap,
		},
		{
			title: 'Finding a statement',
			body: '<kbd>Ctrl+F</kbd> looks through everything written on these nodes - titles, values, and the comments the code was written with. <kbd>Enter</kbd> walks the results, and the graph marks every one of them.',
		},
		{
			title: 'Moving nodes',
			body: 'Drag a node anywhere by its title. Drag on empty canvas to draw a box and pick out several at once. Where you put them is remembered, and it never changes the file.',
			target: firstNode,
		},
		{
			title: 'Tidying up',
			body: 'With several nodes picked out, <kbd>Q</kbd> straightens the wires between them and <kbd>Shift</kbd> + <kbd>W A S D</kbd> lines their edges up. Right-click for the rest. This only moves boxes; the code is untouched.',
			target: firstNode,
		},
		{
			title: 'Two kinds of wire',
			body: 'The plain arrows are execution: they say what runs next. The coloured lines are values, and the colour tells you what kind of value without reading a word. Hover a node to pick out its own wires.',
			target: firstNode,
		},
		{
			title: 'Pins',
			body: 'A hollow pin has nothing attached; a filled one is wired. An input nobody wired into shows the value it is using, in a box like a field.',
			target: nodeWithPin,
		},
		{
			title: 'Changing a value',
			body: 'Double-click a value and type over it, then press <kbd>Enter</kbd>. That rewrites exactly those characters in the file - nothing else moves, and one <kbd>Ctrl+Z</kbd> puts it back.',
			target: nodeWithPin,
		},
		{
			title: 'Adding and reordering',
			body: 'The <kbd>+</kbd> on a node adds a statement after it. To move a statement, hold <kbd>Shift</kbd> and drop a node onto the one it should follow.',
			target: firstNode,
		},
		{
			title: 'When it says no',
			body: 'An edit that would change what the code does - emptying a branch that has no braces, moving a value above what produces it - is refused, and the reason appears up here. Nothing half-done ever reaches the file.',
			target: () => status,
		},
		{
			title: 'Asking for a change',
			body: '<kbd>Ask AI</kbd> takes a sentence about what should change and answers with a list of changes to this function. Each one is put to the same check your own edits are, so the list tells you which it would refuse before you agree to anything - and nothing reaches the file until you do.',
			target: () => document.getElementById('ask'),
		},
		{
			title: 'Back to the text',
			body: 'Double-click a node to jump to its line in the editor. Right-click anywhere for the rest, including this walkthrough again.',
			target: firstNode,
		},
	];

	function startTour() {
		tour.at = 0;
		document.body.classList.add('is-touring');
		// The card and the ring travel between steps; the first one has nowhere to travel from, so
		// this one placement is made with the transitions off and they are given back a frame later.
		tourRoot.classList.add('is-placing');
		showStep();
		requestAnimationFrame(() => requestAnimationFrame(() => tourRoot.classList.remove('is-placing')));
	}

	function endTour() {
		document.body.classList.remove('is-touring');
		vscode.postMessage({ type: 'tourDone' });
	}

	function showStep() {
		const step = STEPS[tour.at];
		tour.step.textContent = `Step ${tour.at + 1} of ${STEPS.length}`;
		tour.title.textContent = step.title;
		tour.body.innerHTML = step.body;
		tour.back.disabled = tour.at === 0;
		tour.back.style.visibility = tour.at === 0 ? 'hidden' : 'visible';
		tour.next.textContent = tour.at === STEPS.length - 1 ? 'Done' : 'Next';

		tour.dots.replaceChildren();
		STEPS.forEach((_, index) => {
			const dot = document.createElement('span');
			dot.className = `tour-dot${index <= tour.at ? ' is-done' : ''}`;
			tour.dots.appendChild(dot);
		});

		turnCard();

		const target = step.target && step.target();
		if (target) {
			const rect = target.getBoundingClientRect();
			// The ring keeps its box while it is out of sight, so a step that brings it back travels
			// from wherever it last was rather than appearing out of the top left corner.
			tour.spot.classList.add('is-on');
			moveTo(tour.spot, rect.left - 4, rect.top - 4);
			tour.spot.style.width = `${rect.width + 8}px`;
			tour.spot.style.height = `${rect.height + 8}px`;
			place(tour.card, rect);
		} else {
			tour.spot.classList.remove('is-on');
			moveTo(tour.card, Math.max(16, (window.innerWidth - 330) / 2), Math.max(16, (window.innerHeight - 220) / 2));
		}
	}

	/**
	 * Where an element sits, as a transform. Left and top animate too, but they animate the layout
	 * rather than the compositor: the card is laid out again on every frame of a move it is making
	 * alongside the ring, and the two come apart.
	 */
	function moveTo(element, left, top) {
		element.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
	}

	/**
	 * Restarts the arrival of the words. Taking the class off and reading a layout value back is
	 * what makes the animation begin again rather than be left already finished.
	 */
	function turnCard() {
		tour.card.classList.remove('is-turning');
		void tour.card.offsetWidth;
		tour.card.classList.add('is-turning');
	}

	/** Puts the card beside what it is talking about, and inside the window. */
	function place(card, rect) {
		const width = 330;
		const height = card.offsetHeight || 220;
		const below = rect.bottom + 14;
		const top = below + height < window.innerHeight ? below : Math.max(12, rect.top - height - 14);
		moveTo(card, Math.min(Math.max(12, rect.left), window.innerWidth - width - 12), top);
	}

	tour.next.addEventListener('click', () => {
		if (tour.at === STEPS.length - 1) {
			endTour();
			return;
		}
		tour.at++;
		showStep();
	});
	tour.back.addEventListener('click', () => {
		tour.at = Math.max(0, tour.at - 1);
		showStep();
	});
	tour.skip.addEventListener('click', endTour);

	// --- wiring the chrome ----------------------------------------------------------------------

	picker.addEventListener('change', () => {
		vscode.postMessage({ type: 'pick', index: Number(picker.value) });
	});

	document.getElementById('ask').addEventListener('click', askAi);
	document.getElementById('rearrange').addEventListener('click', rearrangeAll);
	document.getElementById('help').addEventListener('click', startTour);
	document.addEventListener('pointerdown', event => {
		if (!menu.contains(event.target)) {
			closeMenu();
		}
		if (!palette.contains(event.target)) {
			closePalette();
		}
	}, true);

	document.addEventListener('keydown', event => {
		if (document.body.classList.contains('is-touring')) {
			if (event.key === 'Escape') { endTour(); }
			else if (event.key === 'Enter' || event.key === 'ArrowRight') { tour.next.click(); }
			else if (event.key === 'ArrowLeft') { tour.back.click(); }
			return;
		}
		// Ctrl+F belongs to the search box even while the search box has the focus, which is the one
		// key that has to be read before the field is allowed to swallow it.
		if ((event.ctrlKey || event.metaKey) && event.code === 'KeyF' && !event.altKey) {
			event.preventDefault();
			openFind();
			return;
		}
		// The function picker is a select, and typing a letter there jumps through it.
		if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement
			|| event.target instanceof HTMLTextAreaElement || event.target.isContentEditable) {
			return;
		}
		if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && ['KeyC', 'KeyV', 'KeyX', 'KeyD'].includes(event.code)) {
			event.preventDefault();
			if (event.code === 'KeyC') {
				copySelected();
			} else if (event.code === 'KeyV') {
				pasteAfter();
			} else if (selection.size === 0) {
				say(event.code === 'KeyX' ? 'Pick out a statement to cut' : 'Pick out a statement to duplicate', true);
			} else {
				vscode.postMessage({ type: event.code === 'KeyX' ? 'cut' : 'duplicate', nodes: [...selection] });
				if (event.code === 'KeyX') {
					selection = new Set();
					paintSelection();
				}
			}
			return;
		}
		// Undo is the file's: every change the canvas makes is an edit of the file, so taking one
		// back is taking that edit back, in the editor's own history.
		if ((event.ctrlKey || event.metaKey) && !event.altKey && (event.code === 'KeyZ' || event.code === 'KeyY')) {
			event.preventDefault();
			vscode.postMessage({ type: 'undo', redo: event.code === 'KeyY' || event.shiftKey });
			return;
		}
		// The one key that opens the palette, in the spirit of every graph editor that has one.
		if (event.code === 'KeyA' && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
			const at = surface.getBoundingClientRect();
			event.preventDefault();
			openStatementPalette(at.left + at.width / 2, at.top + at.height / 3);
			return;
		}
		// Alignment is read from the physical key rather than the character, because shift and alt
		// both change what character a key produces and neither changes which key was pressed.
		const held = event.ctrlKey || event.metaKey;
		if (event.shiftKey && !held) {
			const aligns = event.altKey
				? { KeyW: 'middle', KeyS: 'centre', KeyD: 'distributeHorizontally', KeyE: 'distributeVertically' }
				: { KeyW: 'top', KeyS: 'bottom', KeyA: 'left', KeyD: 'right' };
			const mode = aligns[event.code];
			if (mode) {
				event.preventDefault();
				tidy(mode);
				return;
			}
		}
		// A Mac keyboard's delete key is Backspace. Held down it repeats, and every repeat would take
		// the next statement out from under the reader, so only the press counts.
		if (event.key === 'Delete' || event.key === 'Backspace') {
			if (!event.repeat) {
				removeSelectedKnots();
				removeSelected();
			}
		} else if (event.code === 'KeyC' && !held && !event.altKey && !event.shiftKey) {
			groupSelected();
		} else if (event.key === 'Home' && !held) {
			frameAll();
		} else if (event.code === 'KeyV' && !held && !event.altKey && !event.shiftKey) {
			toggleVariables(!document.body.classList.contains('is-listing'));
		} else if (event.key === 'F9') {
			if (selection.size) {
				vscode.postMessage({ type: 'toggleBreakpoint', nodes: [...selection] });
			} else {
				say('Pick out a statement to stop on', true);
			}
		} else if (event.key === 'Escape') {
			closeMenu();
			closeFind();
			selection = new Set();
			knotSelection = new Set();
			paintSelection();
		} else if (event.code === 'KeyQ' && !held && !event.altKey) {
			tidy('straighten');
		} else if (event.code === 'KeyM' && !held && !event.altKey) {
			document.body.classList.toggle('is-mapless');
			drawMinimap();
		} else if ((event.key === 'f' || event.key === 'F') && !held && !event.altKey) {
			frameAll(true);
		} else if (event.key === 'F2' && selection.size === 1) {
			const id = [...selection][0];
			const node = current.blueprint.nodes.find(candidate => candidate.id === id);
			const title = nodesLayer.querySelector(`.node[data-node="${id}"] .node-title.is-editable`);
			if (node && title) {
				editTitle(node, title);
			} else {
				say('This node\'s name is not something written in the file that can be retyped', true);
			}
		} else if (event.key === 'PageDown' && selection.size === 1 && nodeIs([...selection][0], 'lambda')) {
			vscode.postMessage({ type: 'drill', node: [...selection][0] });
		} else if (event.key === 'PageUp' && current.trail && current.trail.length > 1) {
			vscode.postMessage({ type: 'climb', index: current.trail[current.trail.length - 2] });
		} else if (event.key === '0' && held) {
			view.scale = 1;
			applyView();
		} else if (event.key === 'a' && held) {
			event.preventDefault();
			selection = new Set(geometry.keys());
			paintSelection();
		}
	});

	resolveFamilies();
	// A theme change swaps every editor variable underneath us, so the families are worked out again.
	new MutationObserver(resolveFamilies).observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });

	applyView();
	vscode.postMessage({ type: 'ready' });
}());
