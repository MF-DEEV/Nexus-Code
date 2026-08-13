/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Where each node starts out on the canvas.
//
// Execution runs left to right, as it does in a Blueprint: a node sits one column right of
// whatever runs before it, and what a branch or a loop contains hangs below the arm that opened
// it. This is only a starting arrangement - the canvas is free, and a node stays wherever the
// reader puts it.

import { Blueprint, BlueprintNode, Pin } from './model';

export interface Box {
	readonly id: string;
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

export interface Layout {
	readonly boxes: readonly Box[];
	readonly width: number;
	readonly height: number;
}

const CHAR_WIDTH = 6.6;
export const HEADER_HEIGHT = 30;
export const PIN_ROW_HEIGHT = 22;
export const PIN_PADDING = 6;
const MIN_WIDTH = 148;
const MAX_WIDTH = 420;
const COLUMN_GAP = 88;
const ROW_GAP = 34;

/** Input and output pins face each other, so a box needs one row per facing pair. */
export function pinRows(node: BlueprintNode): number {
	return Math.max(node.inputs.length, node.outputs.length);
}

export function nodeSize(node: BlueprintNode): { width: number; height: number } {
	const widest = Math.max(node.title.length + 4, ...rowLengths(node));
	const width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(widest * CHAR_WIDTH) + 44));
	const codeLines = node.kind === 'code' && node.text ? node.text.split('\n').length : 0;
	return { width, height: HEADER_HEIGHT + pinRows(node) * PIN_ROW_HEIGHT + PIN_PADDING * 2 + codeLines * 15 };
}

function rowLengths(node: BlueprintNode): number[] {
	const lengths: number[] = [];
	for (let index = 0; index < pinRows(node); index++) {
		lengths.push(label(node.inputs[index]).length + label(node.outputs[index]).length + 6);
	}
	return lengths;
}

function label(pin: Pin | undefined): string {
	return pin ? pin.name || pin.id : '';
}

/** Where a pin sits inside its box, measured from the box's own top-left corner. */
export function pinOffset(node: BlueprintNode, pinId: string, side: 'in' | 'out'): { x: number; y: number } {
	const pins = side === 'in' ? node.inputs : node.outputs;
	const index = Math.max(0, pins.findIndex(pin => pin.id === pinId));
	return {
		x: side === 'in' ? 0 : nodeSize(node).width,
		y: HEADER_HEIGHT + PIN_PADDING + index * PIN_ROW_HEIGHT + PIN_ROW_HEIGHT / 2,
	};
}

/** Pins whose execution output opens a nested body rather than continuing the current one. */
const NESTING_PINS = new Set(['then', 'else', 'body', 'catch', 'finally']);

function opensNesting(pinId: string): boolean {
	return NESTING_PINS.has(pinId) || /^c\d+$/.test(pinId);
}

/**
 * How far along the execution each node is. Following exec wires from the entry, everything moves
 * one column to the right of what runs before it, so the drawing reads the way the code runs.
 */
function columns(blueprint: Blueprint): Map<string, number> {
	const outgoing = new Map<string, { pin: string; to: string }[]>();
	for (const wire of blueprint.wires) {
		if (wire.kind !== 'exec') {
			continue;
		}
		const list = outgoing.get(wire.from.node) ?? [];
		list.push({ pin: wire.from.pin, to: wire.to.node });
		outgoing.set(wire.from.node, list);
	}

	const column = new Map<string, number>();
	const entry = blueprint.nodes.find(node => node.kind === 'entry');
	const queue: { id: string; column: number }[] = entry ? [{ id: entry.id, column: 0 }] : [];
	// Longest path, so a node never sits left of anything that reaches it.
	while (queue.length) {
		const current = queue.shift()!;
		const known = column.get(current.id);
		if (known !== undefined && known >= current.column) {
			continue;
		}
		column.set(current.id, current.column);
		for (const edge of outgoing.get(current.id) ?? []) {
			queue.push({ id: edge.to, column: current.column + 1 });
		}
	}

	// Anything the execution never reaches still has to go somewhere it can be read.
	let spare = 0;
	for (const node of blueprint.nodes) {
		if (!column.has(node.id)) {
			column.set(node.id, spare++);
		}
	}
	return column;
}

/** Which nodes hang below the arm that opened them rather than continuing the main line. */
function nested(blueprint: Blueprint): Set<string> {
	const inside = new Set<string>();
	for (const wire of blueprint.wires) {
		if (wire.kind === 'exec' && opensNesting(wire.from.pin)) {
			inside.add(wire.to.node);
		}
	}
	return inside;
}

export function layoutBlueprint(blueprint: Blueprint): Layout {
	const column = columns(blueprint);
	const inside = nested(blueprint);
	const sizes = new Map(blueprint.nodes.map(node => [node.id, nodeSize(node)]));

	const perColumn = new Map<number, BlueprintNode[]>();
	for (const node of blueprint.nodes) {
		const index = column.get(node.id) ?? 0;
		perColumn.set(index, [...(perColumn.get(index) ?? []), node]);
	}

	const ordered = [...perColumn.keys()].sort((a, b) => a - b);
	const columnX = new Map<number, number>();
	let x = 0;
	for (const index of ordered) {
		columnX.set(index, x);
		const widest = Math.max(...perColumn.get(index)!.map(node => sizes.get(node.id)!.width));
		x += widest + COLUMN_GAP;
	}

	const boxes: Box[] = [];
	const placed = new Map<string, Box>();
	let widest = 0;
	let tallest = 0;

	for (const index of ordered) {
		let y = 0;
		for (const node of perColumn.get(index)!) {
			const size = sizes.get(node.id)!;
			// A node lines up with whatever runs into it, then drops below anything already there.
			const source = blueprint.wires.find(wire => wire.kind === 'exec' && wire.to.node === node.id);
			const from = source && placed.get(source.from.node);
			const wanted = from ? from.y + (inside.has(node.id) ? from.height + ROW_GAP : 0) : 0;
			const top = Math.max(y, wanted);

			const box: Box = { id: node.id, x: columnX.get(index)!, y: top, width: size.width, height: size.height };
			boxes.push(box);
			placed.set(node.id, box);
			y = top + size.height + ROW_GAP;
			widest = Math.max(widest, box.x + box.width);
			tallest = Math.max(tallest, box.y + box.height);
		}
	}

	return { boxes, width: widest, height: tallest };
}
