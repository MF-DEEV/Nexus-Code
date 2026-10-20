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

import { Blueprint, BlueprintNode, isValueNode } from './model';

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

/**
 * Where each of one node's pins is, its inputs apart from its outputs. A wire leaves an output and
 * arrives at an input, so that is always known; kept in one map, an output sharing an id with an
 * input took its place, and the wire into that input was drawn from the other side of the box.
 */
export interface NodePins {
	readonly in: Record<string, PinPlace>;
	readonly out: Record<string, PinPlace>;
}

export interface Layout {
	readonly boxes: readonly Box[];
	/** `nodeId` to where its pins are, so the canvas never works it out again. */
	readonly pins: Record<string, NodePins>;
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
/**
 * A node that only works a value out is mostly operator and pin, and forcing it to the width of a
 * statement box makes a run of arithmetic take several times the room it needs. This is the floor
 * for those, and the wider of the two still wins wherever a title or a pin name asks for it.
 */
const MIN_VALUE_WIDTH = 96;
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
/** Between one column of worked-out values and the next. Narrower than a statement channel: these
 * wires run one box at most, where a statement's can run the length of the drawing. */
const VALUE_GAP = 44;
const VALUE_ROW_GAP = 14;

/** Input and output pins face each other, so a box needs one row per facing pair. */
export function pinRows(node: BlueprintNode): number {
	return Math.max(node.inputs.length, node.outputs.length);
}

/**
 * What a pin says on the canvas. A data pin with no name says nothing, and takes up nothing; one
 * that is for something other than the value it shows says both, as a Blueprint pin does.
 */
export function pinText(pin: BlueprintNode['inputs'][number]): string {
	if (pin.kind === 'exec') {
		return pin.name || pin.id;
	}
	return pin.role ? `${pin.role} ${pin.name}` : pin.name;
}

export function nodeSize(node: BlueprintNode): { width: number; height: number } {
	const rows: number[] = [node.title.length + 6];
	for (let index = 0; index < pinRows(node); index++) {
		const left = node.inputs[index];
		const right = node.outputs[index];
		rows.push((left ? pinText(left).length : 0) + (right ? pinText(right).length : 0) + 6);
	}

	// Folded rather than spread: an array literal of a hundred thousand numbers is a node with as
	// many rows, and spreading that many arguments runs the stack out.
	const widest = rows.reduce((most, row) => Math.max(most, row), 0);
	const floor = isValueNode(node) ? MIN_VALUE_WIDTH : MIN_WIDTH;
	const width = Math.min(MAX_WIDTH, Math.max(floor, Math.round(widest * CHAR_WIDTH) + 40));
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
	const pins = side === 'in' ? node.inputs : node.outputs;
	return placeAt(node, Math.max(0, pins.findIndex(pin => pin.id === pinId)), side, nodeSize(node).width);
}

function placeAt(node: BlueprintNode, index: number, side: 'in' | 'out', width: number): PinPlace {
	return {
		x: side === 'in' ? 0 : width,
		y: noteHeight(node, width) + HEADER_HEIGHT + PIN_PADDING + index * PIN_ROW_HEIGHT + PIN_ROW_HEIGHT / 2,
		axis: 'x',
	};
}

/**
 * Where every pin on one side of a node is, as pinOffset would say, in one pass: asked pin by pin,
 * each answer measured the whole box again and searched for its own row, which on a node of a
 * hundred thousand pins is a hundred thousand squared.
 */
function placesOf(node: BlueprintNode, side: 'in' | 'out', width: number): Record<string, PinPlace> {
	const places: Record<string, PinPlace> = {};
	(side === 'in' ? node.inputs : node.outputs).forEach((pin, index) => {
		if (!Object.prototype.hasOwnProperty.call(places, pin.id)) {
			places[pin.id] = placeAt(node, index, side, width);
		}
	});
	return places;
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
		// A worked-out value is written inside the statement that reads it, so by span alone it
		// looks like a statement nested in one. It is not a step, it has no place in this order,
		// and it is laid out beside the node that reads it rather than under it.
		if (isValueNode(node)) {
			continue;
		}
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

/** A statement together with everything worked out to feed it, placed relative to the cluster. */
interface Cluster {
	readonly parts: readonly { node: BlueprintNode; dx: number; dy: number }[];
	readonly width: number;
	readonly height: number;
}

/**
 * Which value nodes wire into each node, in the order of the pins they arrive at. Reading them in
 * pin order is what keeps a column beside a box in the same order as the rows it reaches.
 */
function feedersOf(blueprint: Blueprint): Map<string, BlueprintNode[]> {
	const byId = new Map(blueprint.nodes.map(node => [node.id, node]));
	const pinOrder = new Map<string, number>();
	for (const node of blueprint.nodes) {
		node.inputs.forEach((pin, index) => pinOrder.set(`${node.id}:${pin.id}`, index));
	}

	const feeders = new Map<string, { node: BlueprintNode; at: number }[]>();
	for (const wire of blueprint.wires) {
		const from = byId.get(wire.from.node);
		if (wire.kind !== 'data' || !from || !isValueNode(from)) {
			continue;
		}
		const into = feeders.get(wire.to.node) ?? [];
		into.push({ node: from, at: pinOrder.get(`${wire.to.node}:${wire.to.pin}`) ?? 0 });
		feeders.set(wire.to.node, into);
	}
	return new Map([...feeders].map(([id, into]) =>
		[id, into.sort((left, right) => left.at - right.at).map(each => each.node)]));
}

/**
 * A statement and the values feeding it, drawn as Unreal draws them: what is worked out sits to
 * the left of whatever reads it, one column per step back, so the eye follows the data rightwards
 * into the node and then the execution onwards. Each value node has exactly one reader - it stands
 * for one expression written in one place - so no node can be claimed by two clusters.
 */
function clusterOf(node: BlueprintNode, feeders: Map<string, BlueprintNode[]>, taken: Set<string>): Cluster {
	const columns: BlueprintNode[][] = [];
	let frontier: BlueprintNode[] = [node];
	for (; ;) {
		const column: BlueprintNode[] = [];
		for (const reader of frontier) {
			for (const feeder of feeders.get(reader.id) ?? []) {
				if (!taken.has(feeder.id)) {
					taken.add(feeder.id);
					column.push(feeder);
				}
			}
		}
		if (!column.length) {
			break;
		}
		columns.push(column);
		frontier = column;
	}

	const size = nodeSize(node);
	const widths = columns.map(column => column.reduce((most, each) => Math.max(most, nodeSize(each).width), 0));
	const dx = widths.reduce((total, width) => total + width + VALUE_GAP, 0);

	const parts: { node: BlueprintNode; dx: number; dy: number }[] = [{ node, dx, dy: 0 }];
	let tallest = size.height;
	let right = dx;
	for (let index = 0; index < columns.length; index++) {
		right -= VALUE_GAP;
		let y = 0;
		for (const each of columns[index]) {
			const part = nodeSize(each);
			parts.push({ node: each, dx: right - part.width, dy: y });
			y += part.height + VALUE_ROW_GAP;
		}
		tallest = Math.max(tallest, y - VALUE_ROW_GAP);
		right -= widths[index];
	}

	return { parts, width: dx + size.width, height: tallest };
}

/**
 * A run of statements laid across, with whatever any of them contains given a band of its own
 * below, starting under the statement that opened it.
 */
export function layoutBlueprint(blueprint: Blueprint): Layout {
	const boxes: Box[] = [];
	const pins: Record<string, NodePins> = {};
	let widest = 0;

	const feeders = feedersOf(blueprint);
	const taken = new Set<string>();

	// The run itself: one statement after another, straight across - and wrapping to a new line
	// when it runs out of room, the way a paragraph does. Without wrapping, a run of thirty
	// statements is thirty columns, which is how this reached 36915px at its worst.
	const run = (items: readonly Item[], left: number, top: number, depth: number): Band => {
		let x = left;
		let y = top;
		let bottom = top;
		const placed: { item: Item; x: number }[] = [];
		for (const item of items) {
			const cluster = clusterOf(item.node, feeders, taken);
			if (x > left && x + cluster.width > left + WRAP_WIDTH) {
				x = left;
				y = bottom + ROW_GAP;
			}
			let statementX = x;
			for (const part of cluster.parts) {
				const size = nodeSize(part.node);
				boxes.push({
					id: part.node.id,
					x: x + part.dx,
					y: y + part.dy,
					width: size.width,
					height: size.height,
					depth,
					note: noteHeight(part.node, size.width),
				});
				pins[part.node.id] = {
					in: placesOf(part.node, 'in', size.width),
					out: placesOf(part.node, 'out', size.width),
				};
				if (part.node === item.node) {
					statementX = x + part.dx;
				}
			}
			widest = Math.max(widest, x + cluster.width);
			bottom = Math.max(bottom, y + cluster.height);
			placed.push({ item, x: statementX });
			x += cluster.width + COLUMN_GAP;
		}
		return { placed, next: 0, bottom, depth };
	};

	// Then whatever any of them contains, each under the statement that opened it and each in its
	// own band, so no two nested bodies can ever land on top of one another. Walked with a stack
	// of its own rather than by recursion, because an `else if` is a body inside the one before
	// and generated code chains thousands of them, which is as many bands deep.
	const open: Band[] = [run(tree(blueprint), MARGIN, MARGIN, 0)];
	let bottom = MARGIN;
	while (open.length) {
		const band = open[open.length - 1];
		if (band.next < band.placed.length) {
			const { item, x } = band.placed[band.next++];
			if (item.children.length) {
				open.push(run(item.children, x + INDENT, band.bottom + ROW_GAP, band.depth + 1));
			}
			continue;
		}
		open.pop();
		if (open.length) {
			open[open.length - 1].bottom = band.bottom;
		} else {
			bottom = band.bottom;
		}
	}
	return { boxes, pins, width: widest + MARGIN, height: bottom + MARGIN };
}

/** A run laid out, with how many of its statements have had their bodies placed under it. */
interface Band {
	readonly placed: readonly { item: Item; x: number }[];
	next: number;
	/** The lowest edge anything in this band, or under it so far, reaches. */
	bottom: number;
	readonly depth: number;
}
