/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Where each node sits on the canvas.
//
// The reading order of the drawing is the reading order of the file: nodes go down the canvas in the
// order their statements appear, and what a branch or a loop contains is indented under it. A
// programmer opening a function should recognise it before reading a single wire.

import { Blueprint, BlueprintNode, Pin, Wire } from './model';

export interface Box {
	readonly id: string;
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
	/** How deeply this node is nested inside branches and loops. */
	readonly depth: number;
}

export interface Point {
	readonly x: number;
	readonly y: number;
}

export interface RoutedWire {
	readonly wire: Wire;
	readonly points: readonly Point[];
}

export interface Layout {
	readonly boxes: readonly Box[];
	readonly wires: readonly RoutedWire[];
	readonly width: number;
	readonly height: number;
}

const CHAR_WIDTH = 7.2;
const HEADER_HEIGHT = 26;
const PIN_HEIGHT = 20;
const PIN_PADDING = 8;
const MIN_WIDTH = 140;
const MAX_WIDTH = 380;
const COLUMN_INDENT = 44;
const ROW_GAP = 26;
const MARGIN = 24;

/** Exec pins run down the left and right edges; data pins sit between them, on their own rows. */
export function pinRows(node: BlueprintNode): number {
	return Math.max(node.inputs.length, node.outputs.length);
}

export function nodeSize(node: BlueprintNode): { width: number; height: number } {
	const widest = [node.title, ...longestPinPair(node)].reduce((most, text) => Math.max(most, text.length), 0);
	const width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(widest * CHAR_WIDTH) + 48));
	const body = pinRows(node) * PIN_HEIGHT + PIN_PADDING * 2;
	const codeLines = node.kind === 'code' && node.text ? node.text.split('\n').length : 0;
	return { width, height: HEADER_HEIGHT + body + codeLines * 16 };
}

/** The widest thing on any one row: an input label and the output label facing it. */
function longestPinPair(node: BlueprintNode): string[] {
	const rows: string[] = [];
	for (let index = 0; index < pinRows(node); index++) {
		rows.push(`${label(node.inputs[index])}  ${label(node.outputs[index])}`);
	}
	return rows;
}

function label(pin: Pin | undefined): string {
	return pin ? pin.name || pin.id : '';
}

/** Pins whose exec output opens a nested body rather than continuing the current one. */
const NESTING_PINS = new Set(['then', 'else', 'body', 'catch', 'finally']);

function opensNesting(pinId: string): boolean {
	return NESTING_PINS.has(pinId) || /^c\d+$/.test(pinId);
}

/**
 * How deep each node sits. Following exec wires from the entry, a node entered through a pin that
 * opens a body is one level below the node it came from; anything else stays on its parent's level.
 * A node reachable by several paths keeps the shallowest, which is what a reader expects where two
 * arms of a branch rejoin.
 */
function depths(blueprint: Blueprint): Map<string, number> {
	const outgoing = new Map<string, { pin: string; to: string }[]>();
	for (const wire of blueprint.wires) {
		if (wire.kind !== 'exec') {
			continue;
		}
		const list = outgoing.get(wire.from.node) ?? [];
		list.push({ pin: wire.from.pin, to: wire.to.node });
		outgoing.set(wire.from.node, list);
	}

	const depth = new Map<string, number>();
	const entry = blueprint.nodes.find(node => node.kind === 'entry');
	if (!entry) {
		return depth;
	}

	const queue: { id: string; depth: number }[] = [{ id: entry.id, depth: 0 }];
	while (queue.length) {
		const current = queue.shift()!;
		const known = depth.get(current.id);
		if (known !== undefined && known <= current.depth) {
			continue;
		}
		depth.set(current.id, current.depth);
		for (const edge of outgoing.get(current.id) ?? []) {
			queue.push({ id: edge.to, depth: current.depth + (opensNesting(edge.pin) ? 1 : 0) });
		}
	}
	return depth;
}

/** How far outside a box a wire runs before it turns. */
const GUTTER = 12;
/** Spacing between the corridors two overlapping wires descend in. */
const LANE_WIDTH = 8;

/**
 * A wire leaves its box on the right, runs down a corridor clear of everything it passes, crosses
 * back through the gap beside the target row, and arrives at the target pin from the left. Routed
 * rather than drawn straight because a straight line between two pins passes through every box in
 * between, and a drawing you cannot follow is worse than no drawing.
 */
function route(from: Point, to: Point, fromBox: Box, toBox: Box, corridorX: number): Point[] {
	const arriveX = toBox.x - GUTTER;
	const descending = toBox.y > fromBox.y;
	// The crossing runs through the empty band beside the target, never over a box.
	const crossY = descending ? toBox.y - ROW_GAP / 2 : toBox.y + toBox.height + ROW_GAP / 2;

	return [
		from,
		{ x: corridorX, y: from.y },
		{ x: corridorX, y: crossY },
		{ x: arriveX, y: crossY },
		{ x: arriveX, y: to.y },
		to,
	];
}

/** Far enough right of everything the wire passes that its descent crosses nothing. */
function corridorFor(boxes: readonly Box[], fromY: number, toY: number, lane: number): number {
	const top = Math.min(fromY, toY);
	const bottom = Math.max(fromY, toY);
	let rightmost = 0;
	for (const box of boxes) {
		if (box.y < bottom + ROW_GAP && top - ROW_GAP < box.y + box.height) {
			rightmost = Math.max(rightmost, box.x + box.width);
		}
	}
	return rightmost + GUTTER + lane * LANE_WIDTH;
}

function pinPoint(box: Box, node: BlueprintNode, pinId: string, side: 'in' | 'out'): Point {
	const pins = side === 'in' ? node.inputs : node.outputs;
	const index = Math.max(0, pins.findIndex(pin => pin.id === pinId));
	return {
		x: side === 'in' ? box.x : box.x + box.width,
		y: box.y + HEADER_HEIGHT + PIN_PADDING + index * PIN_HEIGHT + PIN_HEIGHT / 2,
	};
}

export function layoutBlueprint(blueprint: Blueprint): Layout {
	const depth = depths(blueprint);
	const boxes: Box[] = [];
	let y = MARGIN;
	let widest = 0;

	for (const node of blueprint.nodes) {
		const size = nodeSize(node);
		const level = depth.get(node.id) ?? 0;
		const box: Box = {
			id: node.id,
			x: MARGIN + level * COLUMN_INDENT,
			y,
			width: size.width,
			height: size.height,
			depth: level,
		};
		boxes.push(box);
		y += size.height + ROW_GAP;
		widest = Math.max(widest, box.x + box.width);
	}

	const byId = new Map(boxes.map(box => [box.id, box]));
	const nodesById = new Map(blueprint.nodes.map(node => [node.id, node]));
	const wires: RoutedWire[] = [];
	// Wires sharing a stretch of canvas get their own corridor, so two of them never sit on top of
	// each other and become one line the reader cannot separate.
	const lanes: { top: number; bottom: number }[] = [];
	let furthest = widest;

	for (const wire of blueprint.wires) {
		const fromBox = byId.get(wire.from.node);
		const toBox = byId.get(wire.to.node);
		const fromNode = nodesById.get(wire.from.node);
		const toNode = nodesById.get(wire.to.node);
		if (!fromBox || !toBox || !fromNode || !toNode) {
			continue;
		}
		const from = pinPoint(fromBox, fromNode, wire.from.pin, 'out');
		const to = pinPoint(toBox, toNode, wire.to.pin, 'in');
		const top = Math.min(from.y, to.y);
		const bottom = Math.max(from.y, to.y);

		let lane = lanes.findIndex(taken => taken.bottom <= top || bottom <= taken.top);
		if (lane < 0) {
			lane = lanes.length;
			lanes.push({ top, bottom });
		} else {
			lanes[lane] = { top: Math.min(lanes[lane].top, top), bottom: Math.max(lanes[lane].bottom, bottom) };
		}

		const corridorX = corridorFor(boxes, from.y, to.y, lane);
		furthest = Math.max(furthest, corridorX);
		wires.push({ wire, points: route(from, to, fromBox, toBox, corridorX) });
	}

	return { boxes, wires, width: furthest + GUTTER + MARGIN, height: y + MARGIN };
}
