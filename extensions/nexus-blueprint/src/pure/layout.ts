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
const COLUMN_INDENT = 16;
const ROW_GAP = 20;
const MARGIN = 24;
/** How far a wire steps sideways off a pin before it turns. */
const STUB = 8;
/** How far right of every box the shared descent runs. */
const TRUNK_MARGIN = 12;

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

/**
 * How deep each node sits, read off the spans rather than the wires: a statement inside a branch
 * has its span inside the branch's span, and nodes arrive in source order, so one stack is enough.
 * The entry node is never a container - its span covers the function, which would indent everything.
 */
function depths(blueprint: Blueprint): Map<string, number> {
	const depth = new Map<string, number>();
	const enclosing: BlueprintNode[] = [];

	for (const node of blueprint.nodes) {
		if (node.kind === 'entry') {
			depth.set(node.id, 0);
			continue;
		}
		while (enclosing.length) {
			const top = enclosing[enclosing.length - 1];
			if (top.span.start <= node.span.start && node.span.end <= top.span.end) {
				break;
			}
			enclosing.pop();
		}
		depth.set(node.id, enclosing.length);
		enclosing.push(node);
	}
	return depth;
}


/**
 * One node per row means no two boxes share a band of the canvas, so every gap between rows is
 * empty and every horizontal run drawn in one touches nothing. A wire steps off its pin onto a
 * riser, drops into the gap, crosses to a single shared trunk, descends, and comes back in through
 * the gap beside its target. Because every wire meets that trunk at an endpoint and trunk segments
 * are collinear, wires meet without crossing.
 *
 * Each output pin gets its own riser, ordered so that pins lower down the box use the nearer
 * channel; a wire leaving a higher pin therefore passes outside the runs leaving the pins beneath
 * it rather than through them.
 */
function route(from: Point, to: Point, fromBox: Box, toBox: Box, rank: number, trunkX: number): Point[] {
	const riserX = Math.min(fromBox.x + fromBox.width + STUB * (1 + rank), trunkX);
	const descending = toBox.y >= fromBox.y;
	const leaveY = descending ? fromBox.y + fromBox.height + ROW_GAP / 2 : fromBox.y - ROW_GAP / 2;
	const arriveY = descending ? toBox.y - ROW_GAP / 2 : toBox.y + toBox.height + ROW_GAP / 2;
	const arriveX = toBox.x - STUB;

	// The row immediately below needs no trunk at all: the two gaps are the same one.
	if (Math.abs(leaveY - arriveY) < 0.001) {
		return [from, { x: riserX, y: from.y }, { x: riserX, y: leaveY }, { x: arriveX, y: leaveY }, { x: arriveX, y: to.y }, to];
	}

	return [
		from,
		{ x: riserX, y: from.y },
		{ x: riserX, y: leaveY },
		{ x: trunkX, y: leaveY },
		{ x: trunkX, y: arriveY },
		{ x: arriveX, y: arriveY },
		{ x: arriveX, y: to.y },
		to,
	];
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
	const trunkX = widest + TRUNK_MARGIN;

	for (const wire of blueprint.wires) {
		const fromBox = byId.get(wire.from.node);
		const toBox = byId.get(wire.to.node);
		const fromNode = nodesById.get(wire.from.node);
		const toNode = nodesById.get(wire.to.node);
		if (!fromBox || !toBox || !fromNode || !toNode) {
			continue;
		}
		const outputIndex = fromNode.outputs.findIndex(pin => pin.id === wire.from.pin);
		const rank = fromNode.outputs.length - 1 - Math.max(0, outputIndex);
		wires.push({
			wire,
			points: route(
				pinPoint(fromBox, fromNode, wire.from.pin, 'out'),
				pinPoint(toBox, toNode, wire.to.pin, 'in'),
				fromBox,
				toBox,
				rank,
				trunkX,
			),
		});
	}

	return { boxes, wires, width: trunkX + MARGIN, height: y + MARGIN };
}
