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
	const picker = document.getElementById('functions');
	const status = document.getElementById('status');
	const zoomLabel = document.getElementById('zoom');
	const empty = document.getElementById('empty');
	const rearrange = document.getElementById('rearrange');

	const GRID = 16;
	const MAJOR = 8;
	const MIN_SCALE = 0.15;
	const MAX_SCALE = 2.5;

	/** Graph coordinates of the viewport's top-left corner, and how magnified it is drawn. */
	const view = { x: 40, y: 40, scale: 1 };
	/** Where each node sits, in graph coordinates. The file says what the nodes are; this is only where. */
	let places = new Map();
	let current;
	let selected;
	/** Rebuilt on every render so dragging a node can repaint only the wires that touch it. */
	let geometry = new Map();

	// --- the view -----------------------------------------------------------------------------

	function applyView() {
		viewport.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.scale})`;
		const step = GRID * view.scale;
		const major = step * MAJOR;
		surface.style.backgroundSize = `${major}px ${major}px, ${major}px ${major}px, ${step}px ${step}px, ${step}px ${step}px`;
		surface.style.backgroundPosition = `${view.x}px ${view.y}px, ${view.x}px ${view.y}px, ${view.x}px ${view.y}px, ${view.x}px ${view.y}px`;
		zoomLabel.textContent = view.scale === 1 ? '1:1' : `${Math.round(view.scale * 100)}%`;
	}

	/** Capturing a pointer that is no longer down throws; losing the capture is not worth failing over. */
	function capture(element, pointerId) {
		try {
			element.setPointerCapture(pointerId);
		} catch {
			// The drag still works through the listeners below.
		}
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

	// Panning: the middle button, the right button, or a drag on empty canvas - all three are
	// what a hand reaches for, and none of them mean anything else here.
	surface.addEventListener('pointerdown', event => {
		const onNode = event.target.closest && event.target.closest('.node');
		if (onNode && event.button === 0) {
			return;
		}
		if (event.button === 0 && !onNode) {
			select(undefined);
		}
		event.preventDefault();
		surface.classList.add('is-panning');
		capture(surface, event.pointerId);
		const start = { x: event.clientX, y: event.clientY, viewX: view.x, viewY: view.y };

		const move = moveEvent => {
			view.x = start.viewX + (moveEvent.clientX - start.x);
			view.y = start.viewY + (moveEvent.clientY - start.y);
			applyView();
		};
		const up = () => {
			surface.removeEventListener('pointermove', move);
			surface.removeEventListener('pointerup', up);
			surface.classList.remove('is-panning');
		};
		surface.addEventListener('pointermove', move);
		surface.addEventListener('pointerup', up);
	});

	surface.addEventListener('contextmenu', event => event.preventDefault());

	function frameAll() {
		if (!current || !current.layout.boxes.length) {
			return;
		}
		const rect = surface.getBoundingClientRect();
		let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
		for (const box of current.layout.boxes) {
			const at = places.get(box.id) || box;
			minX = Math.min(minX, at.x);
			minY = Math.min(minY, at.y);
			maxX = Math.max(maxX, at.x + box.width);
			maxY = Math.max(maxY, at.y + box.height);
		}
		const margin = 48;
		const scale = Math.min(1, (rect.width - margin * 2) / Math.max(1, maxX - minX), (rect.height - margin * 2) / Math.max(1, maxY - minY));
		view.scale = Math.max(MIN_SCALE, scale);
		view.x = margin - minX * view.scale + Math.max(0, (rect.width - margin * 2 - (maxX - minX) * view.scale) / 2);
		view.y = margin - minY * view.scale;
		applyView();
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
				current = undefined;
				nodesLayer.replaceChildren();
				wiresLayer.replaceChildren();
				picker.replaceChildren();
				empty.textContent = message.reason;
				document.body.classList.add('is-empty');
				say('', false);
				break;
			case 'highlight':
				select(message.node, false);
				break;
			case 'refused':
				say(message.reason, true);
				break;
		}
	});

	function say(text, isRefusal) {
		status.textContent = text;
		status.classList.toggle('is-refusal', !!isRefusal);
	}

	function draw(message) {
		const first = !current || current.blueprint.name !== message.blueprint.name || current.blueprint.fileName !== message.blueprint.fileName;
		current = message;
		places = new Map(Object.entries(message.places || {}));

		picker.replaceChildren();
		message.functions.forEach((entry, index) => {
			const option = document.createElement('option');
			option.value = String(index);
			option.textContent = `${entry.name}  (line ${entry.startLine})`;
			picker.appendChild(option);
		});
		picker.value = String(message.active);

		const opaque = message.blueprint.nodes.filter(node => node.kind === 'code').length;
		say(opaque === 0 ? `${message.blueprint.nodes.length} nodes` : `${message.blueprint.nodes.length} nodes, ${opaque} shown as code`, false);

		render();
		if (first) {
			// Opened at its own size and parked on the entry, the way a graph opens. F frames it all.
			const entry = message.blueprint.nodes.find(node => node.kind === 'entry');
			const at = entry && geometry.get(entry.id);
			view.scale = 1;
			view.x = at ? 48 - at.x : 48;
			view.y = at ? 64 - at.y : 64;
			applyView();
		}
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
		for (const box of layout.boxes) {
			const node = byId.get(box.id);
			if (node) {
				nodesLayer.appendChild(renderNode(node, box));
			}
		}

		wiresLayer.replaceChildren();
		for (const wire of blueprint.wires) {
			const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
			path.setAttribute('class', 'wire');
			path.dataset.from = wire.from.node;
			path.dataset.to = wire.to.node;
			path.setAttribute('stroke', wireColor(wire));
			path.setAttribute('stroke-width', wire.kind === 'exec' ? '2.4' : '1.8');
			path.setAttribute('d', pathFor(wire, byId));
			wiresLayer.appendChild(path);
		}

		select(selected, false);
	}

	// A wire is the colour of what it carries, which is what lets a reader tell an object from a
	// number from across the canvas without reading a single label.
	function wireColor(wire) {
		if (wire.kind === 'exec') {
			return current.colors.pins.exec;
		}
		const source = current.types[`${wire.from.node}:${wire.from.pin}`];
		const target = current.types[`${wire.to.node}:${wire.to.pin}`];
		const type = source && source !== 'unknown' ? source : (target || 'object');
		return current.colors.pins[type] || current.colors.pins.object;
	}

	function anchor(nodeId, pinId, side, byId) {
		const node = byId.get(nodeId);
		const box = geometry.get(nodeId);
		if (!node || !box) {
			return { x: 0, y: 0 };
		}
		const pins = side === 'in' ? node.inputs : node.outputs;
		const index = Math.max(0, pins.findIndex(pin => pin.id === pinId));
		return {
			x: side === 'in' ? box.x : box.x + box.width,
			y: box.y + current.metrics.headerHeight + current.metrics.pinPadding + index * current.metrics.pinRowHeight + current.metrics.pinRowHeight / 2,
		};
	}

	function pathFor(wire, byId) {
		return spline(anchor(wire.from.node, wire.from.pin, 'out', byId), anchor(wire.to.node, wire.to.pin, 'in', byId));
	}

	// The graph editor's own spline: the tangent grows with the distance the wire has to cover and
	// pulls harder still when it has to double back, which is what gives a backward wire its loop.
	function spline(from, to) {
		const dx = to.x - from.x;
		const dy = to.y - from.y;
		const forward = dx >= 0;
		const h = Math.min(Math.abs(dx), forward ? 1000 : 200);
		const v = Math.min(Math.abs(dy), forward ? 1000 : 200);
		const tangent = (forward ? h + v : h * 2 + v * 1.5) / 3;
		return `M${from.x},${from.y} C${from.x + tangent},${from.y} ${to.x - tangent},${to.y} ${to.x},${to.y}`;
	}

	function repaintWires(nodeId) {
		const byId = new Map(current.blueprint.nodes.map(node => [node.id, node]));
		for (const path of wiresLayer.querySelectorAll('.wire')) {
			if (path.dataset.from === nodeId || path.dataset.to === nodeId) {
				const wire = current.blueprint.wires.find(candidate =>
					candidate.from.node === path.dataset.from && candidate.to.node === path.dataset.to);
				if (wire) {
					path.setAttribute('d', pathFor(wire, byId));
				}
			}
		}
	}

	function renderNode(node, box) {
		const at = placeOf(box);
		const element = document.createElement('div');
		element.className = `node kind-${node.kind}`;
		element.dataset.node = node.id;
		element.style.left = `${at.x}px`;
		element.style.top = `${at.y}px`;
		element.style.width = `${box.width}px`;
		element.style.setProperty('--header', current.colors.headers[node.kind] || '#3a3a3a');

		const header = document.createElement('div');
		header.className = 'node-header';
		header.appendChild(icon(node.kind));

		const title = document.createElement('span');
		title.className = 'node-title';
		title.textContent = node.title;
		title.title = node.title;
		header.appendChild(title);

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
		element.appendChild(header);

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
			if (!event.target.closest('.pin.is-editable')) {
				vscode.postMessage({ type: 'reveal', node: node.id });
			}
		});
		return element;
	}

	/** A small glyph per kind, in the spirit of the diamond, the f and the branch arrows. */
	function icon(kind) {
		const glyphs = {
			entry: 'M7,1 L13,7 L7,13 L1,7 Z',
			call: 'M5,12 L5,6 L3,6 L3,4.5 L5,4.5 L5,3.5 A2,2 0 0,1 8.5,2.2 L8,3.6 A1,1 0 0,0 6.6,4.5 L6.6,4.5 L9,4.5 L9,6 L6.6,6 L6.6,12 Z',
			set: 'M2,7 L6,11 L12,3 L10,2 L6,8 L4,6 Z',
			branch: 'M2,2 L7,2 L7,7 L12,7 M7,7 L7,12 L12,12',
			switch: 'M2,3 L12,3 M2,7 L12,7 M2,11 L12,11',
			loop: 'M3,7 A4,4 0 1,1 7,11 M7,11 L4,8 M7,11 L10,8',
			try: 'M7,1 L13,4 L13,8 A6,6 0 0,1 7,13 A6,6 0 0,1 1,8 L1,4 Z',
			jump: 'M2,7 L9,7 M6,4 L9,7 L6,10',
			return: 'M12,7 L4,7 M7,4 L4,7 L7,10',
			throw: 'M7,1 L13,13 L1,13 Z',
			code: 'M5,3 L2,7 L5,11 M9,3 L12,7 L9,11',
		};
		const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		svg.setAttribute('class', 'node-icon');
		svg.setAttribute('viewBox', '0 0 14 14');
		const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
		path.setAttribute('d', glyphs[kind] || glyphs.call);
		const outlined = kind === 'branch' || kind === 'switch' || kind === 'loop' || kind === 'jump' || kind === 'return' || kind === 'code';
		path.setAttribute('fill', outlined ? 'none' : 'rgba(255,255,255,0.92)');
		path.setAttribute('stroke', outlined ? 'rgba(255,255,255,0.92)' : 'none');
		path.setAttribute('stroke-width', '1.6');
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
		path.setAttribute('d', 'M1.2,1.2 L10.4,7 L1.2,12.8 Z');
		path.setAttribute('fill', connected ? 'var(--pin)' : 'none');
		path.setAttribute('stroke', 'var(--pin)');
		path.setAttribute('stroke-width', '1.8');
		path.setAttribute('stroke-linejoin', 'round');
		svg.appendChild(path);
		return svg;
	}

	function pin(node, model, side) {
		const element = document.createElement('span');
		const connected = current.connected[`${node.id}:${model.id}`];
		// A single-line field cannot hold a multi-line expression without flattening it, and
		// flattening a template literal changes what the program prints. Those go to the text.
		const editable = model.kind === 'data' && !!model.span && side === 'input'
			&& typeof model.text === 'string' && !/[\r\n]/.test(model.text);
		element.className = `pin is-${side} is-${model.kind}${connected ? ' is-connected' : ''}${editable ? ' is-editable' : ''}`;
		element.style.setProperty('--pin', current.colors.pins[current.types[`${node.id}:${model.id}`] || 'unknown']);

		element.appendChild(model.kind === 'exec' ? arrow(connected) : dot());

		const text = document.createElement('span');
		// An input nobody wired into is showing a value, which a Blueprint draws as a literal field.
		const literal = editable && !connected;
		text.className = literal ? 'pin-literal' : 'pin-label';
		text.textContent = model.name || model.id;
		text.title = model.text || model.name || model.id;
		element.appendChild(text);

		if (editable) {
			element.addEventListener('dblclick', event => {
				event.stopPropagation();
				editPin(node, model, text);
			});
			element.addEventListener('pointerdown', event => event.stopPropagation());
		} else if (model.kind === 'data' && model.span && side === 'input') {
			element.title = 'Too long to edit here - double-click the node to open it in the text';
		}
		return element;
	}

	// --- moving things ------------------------------------------------------------------------

	function startDrag(event, node, element) {
		if (event.button !== 0 || event.target.classList.contains('node-add')) {
			return;
		}
		event.preventDefault();
		event.stopPropagation();
		select(node.id, false);

		const box = geometry.get(node.id);
		const start = { x: event.clientX, y: event.clientY, nodeX: box.x, nodeY: box.y };
		let moved = false;
		let over;
		capture(element, event.pointerId);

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
			moved = true;
			element.classList.add('is-dragging');
			const x = Math.round((start.nodeX + dx) / 4) * 4;
			const y = Math.round((start.nodeY + dy) / 4) * 4;
			element.style.left = `${x}px`;
			element.style.top = `${y}px`;
			geometry.set(node.id, { ...box, x, y });
			repaintWires(node.id);

			// Holding over another node still means "put this statement after that one".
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
			const at = geometry.get(node.id);
			places.set(node.id, { x: at.x, y: at.y });
			vscode.postMessage({ type: 'place', node: node.id, x: at.x, y: at.y });
			if (target) {
				vscode.postMessage({ type: 'edit', edit: { op: 'move', node: node.id, after: target.dataset.node } });
			}
		};

		element.addEventListener('pointermove', move);
		element.addEventListener('pointerup', up);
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

	function select(id, reveal) {
		selected = id;
		for (const element of nodesLayer.querySelectorAll('.node')) {
			element.classList.toggle('is-selected', element.dataset.node === id);
		}
		if (reveal && id) {
			const element = nodesLayer.querySelector(`.node[data-node="${id}"]`);
			if (element) {
				element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
			}
		}
	}

	picker.addEventListener('change', () => {
		vscode.postMessage({ type: 'pick', index: Number(picker.value) });
	});

	rearrange.addEventListener('click', () => {
		places = new Map();
		vscode.postMessage({ type: 'rearrange' });
		render();
		frameAll();
	});

	document.addEventListener('keydown', event => {
		if (event.target instanceof HTMLInputElement) {
			return;
		}
		if (event.key === 'Delete' && selected) {
			vscode.postMessage({ type: 'edit', edit: { op: 'remove', node: selected } });
		} else if (event.key === 'f' || event.key === 'F') {
			frameAll();
		} else if (event.key === '0' && (event.ctrlKey || event.metaKey)) {
			view.scale = 1;
			applyView();
		}
	});

	applyView();
	vscode.postMessage({ type: 'ready' });
}());

