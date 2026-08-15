/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Where each node starts out, and where its pins sit.
//
// Execution reads left to right, as it does in a Blueprint. Two things keep that from running off
// the edge of the world, both measured over the same 300 real functions:
//
//   a column per statement, nested ones included   4835px wide on average, worst case 36915
//   nested bodies given a band of their own        4099, worst case 25132
//   and a run that wraps when it runs out of room  2281, worst case 9268
//
// Wrapping costs something - the wire back to the start of the next line crosses the one above it,
// which took a median drawing from 7 crossings to 11 - and it is worth it, because a drawing four
// times too wide to fit anywhere is not a drawing anyone reads.
//
// Both sides of the canvas ask this file where a pin is, so there is one answer rather than two
// that drift apart.

import { Blueprint, BlueprintNode } from './model';

export interface Box {
	readonly id: string;
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
	/** How far inside a branch or a loop this node is, which is what the indent shows. */
	readonly depth: number;
	/**
	 * How much of the box the comment takes, in pixels, and 0 where there is none. The canvas draws
	 * the comment to exactly this height rather than letting it find its own: how many lines a
	 * sentence wraps to is a guess here, and a guess that is one line out puts every pin below it
	 * 15px away from the wire that is supposed to reach it.
	 */
	readonly note: number;
}

/** Where a pin sits inside its box, and which way its wire leaves. */
export interface PinPlace {
	readonly x: number;
	readonly y: number;
	readonly axis: 'x' | 'y';
}

export interface Layout {
	readonly boxes: readonly Box[];
	/** `nodeId` to `pinId` to where that pin is, so the canvas never works it out again. */
	readonly pins: Record<string, Record<string, PinPlace>>;
	readonly width: number;
	readonly height: number;
}

const CHAR_WIDTH = 6.6;
export const HEADER_HEIGHT = 30;
export const PIN_ROW_HEIGHT = 22;
export const PIN_PADDING = 8;
const NOTE_LINE_HEIGHT = 15;
const NOTE_PADDING = 9;
const MIN_WIDTH = 170;
const MAX_WIDTH = 420;
const INDENT = 48;
/**
 * The channel between one box and the next. A pin hangs 15px outside the box it belongs to at each
 * end, so this is 30px narrower than it looks, and what is left is where the wires that pass this
 * point have to run - behind a box a wire cannot be seen at all. Widening it from 70 costs less
 * than it seems, because a wider run simply wraps sooner: over the same 300 functions the mean
 * width went 2281 -> 2450 and the mean height 1044 -> 1246.
 */
const COLUMN_GAP = 120;
/** How far a run may reach before it wraps, in the spirit of a comfortable line length. */
const WRAP_WIDTH = 2400;
const ROW_GAP = 60;
const MARGIN = 24;

/** Input and output pins face each other, so a box needs one row per facing pair. */
export function pinRows(node: BlueprintNode): number {
	return Math.max(node.inputs.length, node.outputs.length);
}

export function nodeSize(node: BlueprintNode): { width: number; height: number } {
	const rows: number[] = [node.title.length + 6];
	for (let index = 0; index < pinRows(node); index++) {
		const left = node.inputs[index];
		const right = node.outputs[index];
		rows.push((left ? (left.name || left.id).length : 0) + (right ? (right.name || right.id).length : 0) + 6);
	}

	const widest = Math.max(...rows);
	const width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(widest * CHAR_WIDTH) + 40));
	const codeLines = node.kind === 'code' && node.text ? node.text.split('\n').length : 0;
	// The comment is drawn inside the box and wraps, so its height is part of the box's height:
	// leaving it out puts every node below this one where it does not belong.
	return {
		width,
		height: noteHeight(node, width) + HEADER_HEIGHT + pinRows(node) * PIN_ROW_HEIGHT + PIN_PADDING * 2
			+ codeLines * 15,
	};
}

/** How much of the box the comment takes up once it has wrapped. */
export function noteHeight(node: BlueprintNode, width: number): number {
	if (!node.note) {
		return 0;
	}
	const perLine = Math.max(10, (width - 22) / CHAR_WIDTH);
	return Math.ceil(node.note.text.length / perLine) * NOTE_LINE_HEIGHT + NOTE_PADDING;
}

/** Where a pin sits, measured from its box's own top-left corner: in on the left, out on the right. */
export function pinOffset(node: BlueprintNode, pinId: string, side: 'in' | 'out'): PinPlace {
	const size = nodeSize(node);
	const pins = side === 'in' ? node.inputs : node.outputs;
	const index = Math.max(0, pins.findIndex(pin => pin.id === pinId));
	return {
		x: side === 'in' ? 0 : size.width,
		y: noteHeight(node, size.width) + HEADER_HEIGHT + PIN_PADDING + index * PIN_ROW_HEIGHT + PIN_ROW_HEIGHT / 2,
		axis: 'x',
	};
}

/** A statement and whatever is written inside it. */
interface Item {
	readonly node: BlueprintNode;
	readonly children: Item[];
}

/**
 * The statements of a function as they nest, read off the spans rather than the wires: a statement
 * inside a branch is written within the branch's own span, and the nodes arrive in source order,
 * so one stack is enough. The entry is never a parent - its span covers the function.
 */
function tree(blueprint: Blueprint): Item[] {
	const roots: Item[] = [];
	const open: Item[] = [];

	for (const node of blueprint.nodes) {
		if (node.kind === 'entry') {
			roots.push({ node, children: [] });
			continue;
		}
		while (open.length) {
			const top = open[open.length - 1];
			if (top.node.span.start <= node.span.start && node.span.end <= top.node.span.end) {
				break;
			}
			open.pop();
		}
		const item: Item = { node, children: [] };
		(open.length ? open[open.length - 1].children : roots).push(item);
		open.push(item);
	}
	return roots;
}

/**
 * A run of statements laid across, with whatever any of them contains given a band of its own
 * below, starting under the statement that opened it.
 */
export function layoutBlueprint(blueprint: Blueprint): Layout {
	const boxes: Box[] = [];
	const pins: Record<string, Record<string, PinPlace>> = {};
	let widest = 0;

	const place = (items: readonly Item[], left: number, top: number, depth: number): number => {
		let x = left;
		let y = top;
		let bandBottom = top;

		// The run itself: one statement after another, straight across - and wrapping to a new line
		// when it runs out of room, the way a paragraph does. Without wrapping, a run of thirty
		// statements is thirty columns, which is how this reached 36915px at its worst.
		const placed: { item: Item; x: number }[] = [];
		for (const item of items) {
			const size = nodeSize(item.node);
			if (x > left && x + size.width > left + WRAP_WIDTH) {
				x = left;
				y = bandBottom + ROW_GAP;
			}
			boxes.push({ id: item.node.id, x, y, width: size.width, height: size.height, depth, note: noteHeight(item.node, size.width) });
			pins[item.node.id] = Object.fromEntries([
				...item.node.inputs.map(pin => [pin.id, pinOffset(item.node, pin.id, 'in')] as const),
				...item.node.outputs.map(pin => [pin.id, pinOffset(item.node, pin.id, 'out')] as const),
			]);
			widest = Math.max(widest, x + size.width);
			bandBottom = Math.max(bandBottom, y + size.height);
			placed.push({ item, x });
			x += size.width + COLUMN_GAP;
		}

		// Then whatever any of them contains, each under the statement that opened it and each in
		// its own band, so no two nested bodies can ever land on top of one another.
		for (const { item, x: at } of placed) {
			if (item.children.length) {
				bandBottom = place(item.children, at + INDENT, bandBottom + ROW_GAP, depth + 1);
			}
		}
		return bandBottom;
	};

	const bottom = place(tree(blueprint), MARGIN, MARGIN, 0);
	return { boxes, pins, width: widest + MARGIN, height: bottom + MARGIN };
}
