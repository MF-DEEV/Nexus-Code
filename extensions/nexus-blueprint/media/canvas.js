/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// @ts-check
(function () {
	'use strict';

	const vscode = acquireVsCodeApi();
	const surface = document.getElementById('surface');
	const nodesLayer = document.getElementById('nodes');
	const wiresLayer = document.getElementById('wires');
	const picker = document.getElementById('functions');
	const status = document.getElementById('status');

	let current;
	let selected;

	picker.addEventListener('change', () => {
		vscode.postMessage({ type: 'pick', index: Number(picker.value) });
	});

	window.addEventListener('message', event => {
		const message = event.data;
		switch (message.type) {
			case 'render':
				current = message;
				draw(message);
				break;
			case 'empty':
				current = undefined;
				nodesLayer.replaceChildren();
				wiresLayer.replaceChildren();
				picker.replaceChildren();
				say(message.reason, false);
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
		const { blueprint, layout, functions, active } = message;

		picker.replaceChildren();
		functions.forEach((entry, index) => {
			const option = document.createElement('option');
			option.value = String(index);
			option.textContent = `${entry.name}  (line ${entry.startLine})`;
			picker.appendChild(option);
		});
		picker.value = String(active);

		const opaque = blueprint.nodes.filter(node => node.kind === 'code').length;
		say(opaque === 0
			? `${blueprint.nodes.length} nodes, fully drawn`
			: `${blueprint.nodes.length} nodes, ${opaque} shown as code`, false);

		const byId = new Map(blueprint.nodes.map(node => [node.id, node]));

		wiresLayer.replaceChildren();
		wiresLayer.setAttribute('width', String(layout.width));
		wiresLayer.setAttribute('height', String(layout.height));
		for (const routed of layout.wires) {
			const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
			path.setAttribute('d', routed.points.map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x} ${point.y}`).join(' '));
			path.setAttribute('class', `wire is-${routed.wire.kind}`);
			wiresLayer.appendChild(path);
		}

		nodesLayer.replaceChildren();
		nodesLayer.style.width = `${layout.width}px`;
		nodesLayer.style.height = `${layout.height}px`;
		for (const box of layout.boxes) {
			const node = byId.get(box.id);
			if (node) {
				nodesLayer.appendChild(renderNode(node, box));
			}
		}

		select(selected, false);
	}

	function renderNode(node, box) {
		const element = document.createElement('div');
		element.className = `node kind-${node.kind}`;
		element.dataset.node = node.id;
		element.style.left = `${box.x}px`;
		element.style.top = `${box.y}px`;
		element.style.width = `${box.width}px`;
		element.style.height = `${box.height}px`;

		const header = document.createElement('div');
		header.className = 'node-header';
		header.textContent = node.title;
		header.title = node.title;
		element.appendChild(header);

		const body = document.createElement('div');
		body.className = 'node-body';
		const rows = Math.max(node.inputs.length, node.outputs.length);
		for (let index = 0; index < rows; index++) {
			body.appendChild(pinRow(node, node.inputs[index], node.outputs[index]));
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

		const add = document.createElement('button');
		add.className = 'node-add';
		add.textContent = '+';
		add.title = 'Add a statement after this one';
		add.addEventListener('click', event => {
			event.stopPropagation();
			insertAfter(node, element);
		});
		header.appendChild(add);

		element.addEventListener('click', () => select(node.id, true));
		element.addEventListener('dblclick', () => vscode.postMessage({ type: 'reveal', node: node.id }));
		header.addEventListener('mousedown', event => startDrag(event, node, element));
		return element;
	}

	// Dragging one node onto another is how a statement is reordered: the model turns it into a
	// move, and refuses if the result would not parse.
	function startDrag(event, node, element) {
		if (event.button !== 0 || node.kind === 'entry' || event.target.classList.contains('node-add')) {
			return;
		}
		event.preventDefault();
		select(node.id, false);
		element.classList.add('is-dragging');

		let over;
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
			const under = document.elementFromPoint(moveEvent.clientX, moveEvent.clientY);
			const box = under && under.closest ? under.closest('.node') : undefined;
			mark(box && box !== element ? box : undefined);
		};

		const up = () => {
			document.removeEventListener('mousemove', move);
			document.removeEventListener('mouseup', up);
			element.classList.remove('is-dragging');
			const target = over;
			mark(undefined);
			if (target) {
				vscode.postMessage({ type: 'edit', edit: { op: 'move', node: node.id, after: target.dataset.node } });
			}
		};

		document.addEventListener('mousemove', move);
		document.addEventListener('mouseup', up);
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
			if (event.key === 'Enter') {
				finish(true);
			} else if (event.key === 'Escape') {
				finish(false);
			}
			event.stopPropagation();
		});
		field.addEventListener('blur', () => finish(false));
	}

	function pinRow(node, input, output) {
		const row = document.createElement('div');
		row.className = 'pin-row';
		row.appendChild(input ? pin(node, input, 'input') : document.createElement('span'));
		row.appendChild(output ? pin(node, output, 'output') : document.createElement('span'));
		return row;
	}

	function pin(node, model, side) {
		const element = document.createElement('span');
		// A single-line field cannot hold a multi-line expression without flattening it, and
		// flattening a template literal changes what the program prints. Those go to the text.
		const editable = model.kind === 'data' && !!model.span && side === 'input'
			&& typeof model.text === 'string' && !/[\r\n]/.test(model.text);
		element.className = `pin is-${side} is-${model.kind}${editable ? ' is-editable' : ''}`;

		const dot = document.createElement('span');
		dot.className = 'pin-dot';
		element.appendChild(dot);

		const text = document.createElement('span');
		text.textContent = model.name || model.id;
		text.title = model.name || model.id;
		element.appendChild(text);

		if (editable) {
			text.title = model.text;
			element.addEventListener('dblclick', event => {
				event.stopPropagation();
				editPin(node, model, text);
			});
		} else if (model.kind === 'data' && model.span && side === 'input') {
			element.title = 'Too long to edit here - double-click the node to open it in the text';
		}
		return element;
	}

	// Retyping a pin is the smallest real edit the canvas can make: the model turns it into a
	// replacement of exactly the bytes that expression occupies.
	function editPin(node, model, text) {
		// Seeded with the source, never with the label: the label is an abbreviation, and writing
		// an abbreviation back would replace the expression with a shortened copy of itself.
		const source = model.text;
		const field = document.createElement('input');
		field.className = 'pin-input';
		field.value = source;
		field.size = Math.max(6, source.length);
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
			if (event.key === 'Enter') {
				finish(true);
			} else if (event.key === 'Escape') {
				finish(false);
			}
			event.stopPropagation();
		});
		field.addEventListener('blur', () => finish(true));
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

	document.addEventListener('keydown', event => {
		if (event.key === 'Delete' && selected && current) {
			vscode.postMessage({ type: 'edit', edit: { op: 'remove', node: selected } });
		}
	});

	surface.addEventListener('click', event => {
		if (event.target === surface || event.target === nodesLayer) {
			select(undefined, false);
		}
	});

	vscode.postMessage({ type: 'ready' });
}());
