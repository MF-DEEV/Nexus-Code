/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Tidying up by hand.
//
// The automatic arrangement puts every node somewhere sensible; a reader who then moves things
// around wants the same tools every node editor has, under the same keys - align the selection to
// an edge, space it out evenly, and straighten a wire that is running at a slight angle for no
// reason. None of this touches the file. It is where the boxes sit, and nothing more.
//
// Where an edge alignment lands is the far edge of the selection itself - align-top goes to the
// topmost node - so the result does not depend on the order things were clicked in, which is the
// one thing about the Unreal shortcuts nobody can ever remember.

import { NodePins } from './layout';
import { Wire } from './model';

export type ArrangeMode =
	| 'top' | 'bottom' | 'left' | 'right'
	/** Onto one horizontal line, by the middle of each box. */
	| 'middle'
	/** Onto one vertical line, by the centre of each box. */
	| 'centre'
	| 'distributeHorizontally' | 'distributeVertically'
	/** Move each node so the wire reaching it runs flat. */
	| 'straighten';

export interface Placed {
	readonly id: string;
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

export interface Point {
	readonly x: number;
	readonly y: number;
}

export interface ArrangeInput {
	/** Every node on the canvas, where it is now. */
	readonly boxes: readonly Placed[];
	/** `nodeId` to where each of its pins sits inside its box. */
	readonly pins: Record<string, NodePins>;
	readonly wires: readonly Wire[];
	readonly selection: readonly string[];
	readonly mode: ArrangeMode;
}

/** Two nodes is the least that can be aligned with each other; one is already aligned. */
const LEAST = 2;

/** The narrowest a spacing gesture will leave between two boxes, matching the layout's own. */
const LEAST_GAP = 120;

/**
 * Where the selected nodes should go. Only the ones that actually move are named, so a gesture
 * that changes nothing writes nothing.
 */
export function arrangeNodes(input: ArrangeInput): Record<string, Point> {
	const chosen = input.boxes.filter(box => input.selection.includes(box.id));
	if (chosen.length < LEAST) {
		return {};
	}
	const moved = input.mode === 'straighten' ? straighten(chosen, input) : align(chosen, input.mode);

	const before = new Map(chosen.map(box => [box.id, box]));
	const answer: Record<string, Point> = {};
	for (const [id, point] of Object.entries(moved)) {
		const was = before.get(id);
		if (was && (was.x !== point.x || was.y !== point.y)) {
			answer[id] = point;
		}
	}
	return answer;
}

function align(chosen: readonly Placed[], mode: ArrangeMode): Record<string, Point> {
	const answer: Record<string, Point> = {};
	switch (mode) {
		case 'top': {
			const edge = Math.min(...chosen.map(box => box.y));
			for (const box of chosen) { answer[box.id] = { x: box.x, y: edge }; }
			return answer;
		}
		case 'bottom': {
			const edge = Math.max(...chosen.map(box => box.y + box.height));
			for (const box of chosen) { answer[box.id] = { x: box.x, y: edge - box.height }; }
			return answer;
		}
		case 'left': {
			const edge = Math.min(...chosen.map(box => box.x));
			for (const box of chosen) { answer[box.id] = { x: edge, y: box.y }; }
			return answer;
		}
		case 'right': {
			const edge = Math.max(...chosen.map(box => box.x + box.width));
			for (const box of chosen) { answer[box.id] = { x: edge - box.width, y: box.y }; }
			return answer;
		}
		case 'middle': {
			const line = mean(chosen.map(box => box.y + box.height / 2));
			for (const box of chosen) { answer[box.id] = { x: box.x, y: Math.round(line - box.height / 2) }; }
			return answer;
		}
		case 'centre': {
			const line = mean(chosen.map(box => box.x + box.width / 2));
			for (const box of chosen) { answer[box.id] = { x: Math.round(line - box.width / 2), y: box.y }; }
			return answer;
		}
		case 'distributeHorizontally':
			return distribute(chosen, 'x');
		case 'distributeVertically':
			return distribute(chosen, 'y');
		default:
			return answer;
	}
}

function mean(values: readonly number[]): number {
	return values.reduce((total, value) => total + value, 0) / values.length;
}

/**
 * Even gaps between the boxes rather than between their centres: boxes are different sizes here,
 * and it is the space between them that a reader sees as regular.
 *
 * Where the boxes together are wider than the ground they stand on, an even share of what is left
 * is a negative one, and the answer would be a pile. The gap never goes below what the layout puts
 * between two boxes in the first place, and the last box moves out instead.
 */
function distribute(chosen: readonly Placed[], axis: 'x' | 'y'): Record<string, Point> {
	const size = axis === 'x' ? (box: Placed) => box.width : (box: Placed) => box.height;
	const order = [...chosen].sort((a, b) => a[axis] - b[axis] || a.id.localeCompare(b.id));
	const first = order[0];
	const last = order[order.length - 1];
	const span = (last[axis] + size(last)) - first[axis];
	const even = (span - order.reduce((total, box) => total + size(box), 0)) / (order.length - 1);
	const gap = Math.max(LEAST_GAP, even);

	const answer: Record<string, Point> = {};
	let at = first[axis];
	for (const box of order) {
		answer[box.id] = axis === 'x' ? { x: Math.round(at), y: box.y } : { x: box.x, y: Math.round(at) };
		at += size(box) + gap;
	}
	return answer;
}

/**
 * Straightening runs from the leftmost node rightwards: it stays put, and every node reached by a
 * wire from one already settled slides up or down until the two pins line up. Each node is settled
 * once, so a node feeding two others straightens the first wire and leaves the second alone -
 * which is the honest answer, since one box cannot be at two heights.
 */
function straighten(chosen: readonly Placed[], input: ArrangeInput): Record<string, Point> {
	const inSelection = new Set(chosen.map(box => box.id));
	const order = [...chosen].sort((a, b) => a.x - b.x || a.y - b.y || a.id.localeCompare(b.id));
	const at = new Map(order.map(box => [box.id, { x: box.x, y: box.y }]));
	const settled = new Set<string>([order[0].id]);

	const pinY = (nodeId: string, pinId: string, side: 'in' | 'out'): number | undefined => {
		const place = input.pins[nodeId]?.[side][pinId];
		const point = at.get(nodeId);
		return place && point ? point.y + place.y : undefined;
	};

	for (const box of order.slice(1)) {
		for (const wire of input.wires) {
			const other = wire.to.node === box.id ? wire.from : wire.from.node === box.id ? wire.to : undefined;
			if (!other || !inSelection.has(other.node) || !settled.has(other.node)) {
				continue;
			}
			const arriving = wire.to.node === box.id;
			const mine = arriving ? wire.to : wire.from;
			const anchored = pinY(other.node, other.pin, arriving ? 'out' : 'in');
			const moving = pinY(box.id, mine.pin, arriving ? 'in' : 'out');
			if (anchored === undefined || moving === undefined) {
				continue;
			}
			at.set(box.id, { x: box.x, y: Math.round(box.y + anchored - moving) });
			break;
		}
		settled.add(box.id);
	}
	return Object.fromEntries(at);
}
