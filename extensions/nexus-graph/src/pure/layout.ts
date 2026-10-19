/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

export interface LayoutNode {
	readonly id: string;
	readonly width: number;
	readonly height: number;
}

export interface LayoutEdge {
	readonly source: string;
	readonly target: string;
}

export interface LayoutOptions {
	readonly nodeGap: number;
	readonly rankGap: number;
	readonly componentGap: number;
	readonly targetWidth: number;
	readonly maxRowWidth: number;
}

export interface Point {
	readonly x: number;
	readonly y: number;
}

export interface LayoutResult {
	readonly positions: ReadonlyMap<string, Point>;
	readonly reversed: ReadonlySet<string>;
	readonly ranks: ReadonlyMap<string, number>;
	readonly width: number;
	readonly height: number;
}

export const DEFAULT_LAYOUT_OPTIONS: LayoutOptions = {
	nodeGap: 16,
	rankGap: 46,
	componentGap: 40,
	targetWidth: 900,
	maxRowWidth: 640,
};

const ORDERING_SWEEPS = 6;
const TRANSPOSE_PASSES = 3;
const COORDINATE_PASSES = 8;
const TRANSPOSE_NODE_LIMIT = 1500;
/**
 * How many channel-reserving virtual nodes a component may have. Wrapped ranks stretch a long edge
 * over many rows and each row is one more node: `src/vs/editor` (857 files) asked for 456,000 and
 * took fourteen seconds to lay out. Past this, a long edge is ordered as if it were short.
 */
const MAX_VIRTUAL_NODES = 50000;

const VIRTUAL_ID_PREFIX = '\u0000v';

export const EDGE_KEY_SEPARATOR = '\n';

export function edgeKey(source: string, target: string): string {
	return `${source}${EDGE_KEY_SEPARATOR}${target}`;
}

export function layeredLayout(nodes: readonly LayoutNode[], edges: readonly LayoutEdge[], options: LayoutOptions = DEFAULT_LAYOUT_OPTIONS): LayoutResult {
	const byId = new Map(nodes.map(node => [node.id, node]));
	const seen = new Set<string>();
	const clean: LayoutEdge[] = [];
	for (const edge of edges) {
		const key = edgeKey(edge.source, edge.target);
		if (edge.source === edge.target || !byId.has(edge.source) || !byId.has(edge.target) || seen.has(key)) {
			continue;
		}
		seen.add(key);
		clean.push(edge);
	}

	const reversed = breakCycles(nodes, clean);
	const acyclic = clean.map(edge => reversed.has(edgeKey(edge.source, edge.target))
		? { source: edge.target, target: edge.source }
		: edge);

	const positions = new Map<string, Point>();
	const ranks = new Map<string, number>();
	const shelves: PlacedComponent[] = [];

	for (const component of weaklyConnectedComponents(nodes, acyclic)) {
		shelves.push(layoutComponent(component, options, ranks));
	}

	const packed = packShelves(shelves, options);
	for (const shelf of packed.shelves) {
		for (const [id, point] of shelf.positions) {
			positions.set(id, { x: point.x + shelf.offsetX, y: point.y + shelf.offsetY });
		}
	}

	return { positions, reversed, ranks, width: packed.width, height: packed.height };
}

interface Component {
	readonly nodes: LayoutNode[];
	readonly edges: LayoutEdge[];
}

interface PlacedComponent {
	readonly positions: Map<string, Point>;
	readonly width: number;
	readonly height: number;
	offsetX: number;
	offsetY: number;
}

function buildAdjacency(edges: readonly LayoutEdge[]): { outgoing: Map<string, string[]>; incoming: Map<string, string[]> } {
	const outgoing = new Map<string, string[]>();
	const incoming = new Map<string, string[]>();
	for (const edge of edges) {
		const from = outgoing.get(edge.source);
		if (from) { from.push(edge.target); } else { outgoing.set(edge.source, [edge.target]); }
		const to = incoming.get(edge.target);
		if (to) { to.push(edge.source); } else { incoming.set(edge.target, [edge.source]); }
	}
	return { outgoing, incoming };
}

function breakCycles(nodes: readonly LayoutNode[], edges: readonly LayoutEdge[]): Set<string> {
	const { outgoing } = buildAdjacency(edges);
	const state = new Map<string, number>();
	const reversed = new Set<string>();

	for (const root of nodes) {
		if (state.get(root.id)) {
			continue;
		}
		state.set(root.id, 1);
		const stack: { id: string; next: number }[] = [{ id: root.id, next: 0 }];
		while (stack.length > 0) {
			const frame = stack[stack.length - 1];
			const children = outgoing.get(frame.id) ?? [];
			if (frame.next >= children.length) {
				state.set(frame.id, 2);
				stack.pop();
				continue;
			}
			const child = children[frame.next++];
			const childState = state.get(child) ?? 0;
			if (childState === 1) {
				reversed.add(edgeKey(frame.id, child));
			} else if (childState === 0) {
				state.set(child, 1);
				stack.push({ id: child, next: 0 });
			}
		}
	}
	return reversed;
}

function weaklyConnectedComponents(nodes: readonly LayoutNode[], edges: readonly LayoutEdge[]): Component[] {
	const neighbours = new Map<string, string[]>();
	for (const node of nodes) {
		neighbours.set(node.id, []);
	}
	for (const edge of edges) {
		neighbours.get(edge.source)?.push(edge.target);
		neighbours.get(edge.target)?.push(edge.source);
	}

	const byId = new Map(nodes.map(node => [node.id, node]));
	const assigned = new Map<string, number>();
	const groups: LayoutNode[][] = [];

	for (const node of nodes) {
		if (assigned.has(node.id)) {
			continue;
		}
		const index = groups.length;
		const members: LayoutNode[] = [];
		const queue = [node.id];
		assigned.set(node.id, index);
		while (queue.length > 0) {
			const current = queue.shift()!;
			const member = byId.get(current);
			if (member) {
				members.push(member);
			}
			for (const next of neighbours.get(current) ?? []) {
				if (!assigned.has(next)) {
					assigned.set(next, index);
					queue.push(next);
				}
			}
		}
		groups.push(members);
	}

	const componentEdges: LayoutEdge[][] = groups.map(() => []);
	for (const edge of edges) {
		const index = assigned.get(edge.source);
		if (index !== undefined) {
			componentEdges[index].push(edge);
		}
	}

	return groups.map((members, index) => ({ nodes: members, edges: componentEdges[index] }));
}

function assignRanks(nodes: readonly LayoutNode[], edges: readonly LayoutEdge[]): Map<string, number> {
	const { outgoing } = buildAdjacency(edges);
	const indegree = new Map<string, number>();
	for (const node of nodes) {
		indegree.set(node.id, 0);
	}
	for (const edge of edges) {
		indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1);
	}

	const rank = new Map<string, number>();
	const queue: string[] = [];
	for (const node of nodes) {
		rank.set(node.id, 0);
		if ((indegree.get(node.id) ?? 0) === 0) {
			queue.push(node.id);
		}
	}

	let head = 0;
	while (head < queue.length) {
		const current = queue[head++];
		const currentRank = rank.get(current) ?? 0;
		for (const next of outgoing.get(current) ?? []) {
			rank.set(next, Math.max(rank.get(next) ?? 0, currentRank + 1));
			const remaining = (indegree.get(next) ?? 0) - 1;
			indegree.set(next, remaining);
			if (remaining === 0) {
				queue.push(next);
			}
		}
	}
	return rank;
}

interface OrderingGraph {
	readonly layers: string[][];
	readonly widths: Map<string, number>;
	readonly upper: Map<string, string[]>;
	readonly lower: Map<string, string[]>;
}

function buildOrderingGraph(nodes: readonly LayoutNode[], edges: readonly LayoutEdge[], rank: Map<string, number>, baseRank: Map<string, number>, nodeGap: number): OrderingGraph {
	const widths = new Map<string, number>();
	for (const node of nodes) {
		widths.set(node.id, node.width);
	}

	const upper = new Map<string, string[]>();
	const lower = new Map<string, string[]>();
	const layerMembers = new Map<number, string[]>();

	const push = (map: Map<string, string[]>, key: string, value: string): void => {
		const existing = map.get(key);
		if (existing) { existing.push(value); } else { map.set(key, [value]); }
	};
	const addToLayer = (index: number, id: string): void => {
		const members = layerMembers.get(index);
		if (members) { members.push(id); } else { layerMembers.set(index, [id]); }
	};

	for (const node of nodes) {
		addToLayer(rank.get(node.id) ?? 0, node.id);
	}

	const isLong = (edge: LayoutEdge): boolean => {
		const from = rank.get(edge.source) ?? 0;
		const to = rank.get(edge.target) ?? 0;
		const baseSpan = (baseRank.get(edge.target) ?? 0) - (baseRank.get(edge.source) ?? 0);
		return to - from > 1 && baseSpan > 1;
	};
	let needed = 0;
	for (const edge of edges) {
		if (isLong(edge)) {
			needed += (rank.get(edge.target) ?? 0) - (rank.get(edge.source) ?? 0) - 1;
		}
	}
	const channels = needed <= MAX_VIRTUAL_NODES;

	let virtualCount = 0;
	for (const edge of edges) {
		const from = rank.get(edge.source) ?? 0;
		const to = rank.get(edge.target) ?? 0;
		if (!channels || !isLong(edge)) {
			push(lower, edge.source, edge.target);
			push(upper, edge.target, edge.source);
			continue;
		}
		let previous = edge.source;
		for (let level = from + 1; level < to; level++) {
			const virtualId = `${VIRTUAL_ID_PREFIX}${virtualCount++}`;
			widths.set(virtualId, Math.max(1, nodeGap / 2));
			addToLayer(level, virtualId);
			push(lower, previous, virtualId);
			push(upper, virtualId, previous);
			previous = virtualId;
		}
		push(lower, previous, edge.target);
		push(upper, edge.target, previous);
	}

	const maxRank = Math.max(0, ...layerMembers.keys());
	const layers: string[][] = [];
	for (let level = 0; level <= maxRank; level++) {
		layers.push(layerMembers.get(level) ?? []);
	}
	return { layers, widths, upper, lower };
}

function positionIndex(layer: readonly string[]): Map<string, number> {
	const index = new Map<string, number>();
	for (let i = 0; i < layer.length; i++) {
		index.set(layer[i], i);
	}
	return index;
}

function countCrossings(layers: readonly string[][], lower: Map<string, string[]>): number {
	let total = 0;
	for (let level = 0; level + 1 < layers.length; level++) {
		const upperIndex = positionIndex(layers[level]);
		const lowerIndex = positionIndex(layers[level + 1]);
		const size = layers[level + 1].length;
		if (size === 0) {
			continue;
		}
		const pairs: { from: number; to: number }[] = [];
		for (const id of layers[level]) {
			const from = upperIndex.get(id)!;
			for (const target of lower.get(id) ?? []) {
				const to = lowerIndex.get(target);
				if (to !== undefined) {
					pairs.push({ from, to });
				}
			}
		}
		pairs.sort((a, b) => a.from - b.from || a.to - b.to);

		let leaves = 1;
		while (leaves < size) {
			leaves *= 2;
		}
		const accumulator = new Array<number>(2 * leaves - 1).fill(0);
		const firstLeaf = leaves - 1;
		for (const pair of pairs) {
			let position = pair.to + firstLeaf;
			accumulator[position]++;
			while (position > 0) {
				if (position % 2 === 1) {
					total += accumulator[position + 1];
				}
				position = (position - 1) >> 1;
				accumulator[position]++;
			}
		}
	}
	return total;
}

function medianOf(values: number[]): number {
	if (values.length === 0) {
		return -1;
	}
	values.sort((a, b) => a - b);
	const middle = Math.floor(values.length / 2);
	if (values.length % 2 === 1) {
		return values[middle];
	}
	return (values[middle - 1] + values[middle]) / 2;
}

function reorderLayer(layer: string[], adjacent: Map<string, string[]>, fixedIndex: Map<string, number>): string[] {
	const entries = layer.map((id, index) => ({
		id,
		index,
		median: medianOf((adjacent.get(id) ?? []).map(other => fixedIndex.get(other)).filter((value): value is number => value !== undefined)),
	}));

	const movable = entries.filter(entry => entry.median >= 0).sort((a, b) => a.median - b.median || a.index - b.index);
	const anchored = new Map(entries.filter(entry => entry.median < 0).map(entry => [entry.index, entry.id]));

	const result: string[] = [];
	let next = 0;
	for (let slot = 0; slot < entries.length; slot++) {
		const held = anchored.get(slot);
		if (held !== undefined) {
			result.push(held);
		} else {
			result.push(movable[next++].id);
		}
	}
	return result;
}

function transposeLayers(layers: string[][], upper: Map<string, string[]>, lower: Map<string, string[]>): void {
	// Each layer's positions, made once and kept true through every swap: rebuilding a neighbour
	// layer's index for every pair compared made a dense graph of 250 files take twenty seconds.
	const indexes = layers.map(positionIndex);
	for (let pass = 0; pass < TRANSPOSE_PASSES; pass++) {
		let improved = false;
		for (let level = 0; level < layers.length; level++) {
			const layer = layers[level];
			for (let i = 0; i + 1 < layer.length; i++) {
				const left = layer[i];
				const right = layer[i + 1];
				if (crossingsBetween(left, right, indexes, level, upper, lower) > crossingsBetween(right, left, indexes, level, upper, lower)) {
					layer[i] = right;
					layer[i + 1] = left;
					indexes[level].set(right, i);
					indexes[level].set(left, i + 1);
					improved = true;
				}
			}
		}
		if (!improved) {
			return;
		}
	}
}

function crossingsBetween(left: string, right: string, indexes: readonly Map<string, number>[], level: number, upper: Map<string, string[]>, lower: Map<string, string[]>): number {
	let crossings = 0;
	for (const [adjacent, offset] of [[upper, -1], [lower, 1]] as const) {
		const index = indexes[level + offset];
		if (!index) {
			continue;
		}
		const rightNeighbours = adjacent.get(right);
		if (!rightNeighbours) {
			continue;
		}
		for (const leftId of adjacent.get(left) ?? []) {
			const leftPosition = index.get(leftId);
			if (leftPosition === undefined) {
				continue;
			}
			for (const rightId of rightNeighbours) {
				const rightPosition = index.get(rightId);
				if (rightPosition !== undefined && leftPosition > rightPosition) {
					crossings++;
				}
			}
		}
	}
	return crossings;
}

function orderLayers(graph: OrderingGraph, nodeCount: number): string[][] {
	let layers = graph.layers.map(layer => [...layer]);
	let best = layers.map(layer => [...layer]);
	let bestCrossings = countCrossings(layers, graph.lower);

	for (let sweep = 0; sweep < ORDERING_SWEEPS && bestCrossings > 0; sweep++) {
		const downward = sweep % 2 === 0;
		if (downward) {
			for (let level = 1; level < layers.length; level++) {
				layers[level] = reorderLayer(layers[level], graph.upper, positionIndex(layers[level - 1]));
			}
		} else {
			for (let level = layers.length - 2; level >= 0; level--) {
				layers[level] = reorderLayer(layers[level], graph.lower, positionIndex(layers[level + 1]));
			}
		}
		if (nodeCount <= TRANSPOSE_NODE_LIMIT) {
			transposeLayers(layers, graph.upper, graph.lower);
		}
		const crossings = countCrossings(layers, graph.lower);
		if (crossings < bestCrossings) {
			bestCrossings = crossings;
			best = layers.map(layer => [...layer]);
		} else {
			layers = best.map(layer => [...layer]);
		}
	}
	return best;
}

function assignCoordinates(layers: readonly string[][], graph: OrderingGraph, nodeGap: number): Map<string, number> {
	const x = new Map<string, number>();
	for (const layer of layers) {
		let cursor = 0;
		for (const id of layer) {
			const width = graph.widths.get(id) ?? 1;
			x.set(id, cursor + width / 2);
			cursor += width + nodeGap;
		}
	}

	for (let pass = 0; pass < COORDINATE_PASSES; pass++) {
		const downward = pass % 2 === 0;
		const order = downward
			? layers.map((_, index) => index).slice(1)
			: layers.map((_, index) => index).slice(0, -1).reverse();

		for (const level of order) {
			const adjacent = downward ? graph.upper : graph.lower;
			const desired = new Map<string, number>();
			for (const id of layers[level]) {
				const positions = (adjacent.get(id) ?? []).map(other => x.get(other)).filter((value): value is number => value !== undefined);
				const median = medianOf(positions);
				if (positions.length > 0) {
					desired.set(id, median);
				}
			}
			relaxLayer(layers[level], x, graph.widths, desired, nodeGap);
		}
	}

	return x;
}

function relaxLayer(layer: readonly string[], x: Map<string, number>, widths: Map<string, number>, desired: Map<string, number>, gap: number): void {
	for (const id of layer) {
		const target = desired.get(id);
		if (target !== undefined) {
			x.set(id, target);
		}
	}
	for (let i = 1; i < layer.length; i++) {
		const previous = layer[i - 1];
		const current = layer[i];
		const minimum = x.get(previous)! + (widths.get(previous) ?? 1) / 2 + gap + (widths.get(current) ?? 1) / 2;
		if (x.get(current)! < minimum) {
			x.set(current, minimum);
		}
	}
	for (let i = layer.length - 2; i >= 0; i--) {
		const next = layer[i + 1];
		const current = layer[i];
		const maximum = x.get(next)! - (widths.get(next) ?? 1) / 2 - gap - (widths.get(current) ?? 1) / 2;
		if (x.get(current)! > maximum) {
			x.set(current, maximum);
		}
	}

	let drift = 0;
	let anchored = 0;
	for (const id of layer) {
		const target = desired.get(id);
		if (target !== undefined) {
			drift += target - x.get(id)!;
			anchored++;
		}
	}
	if (anchored > 0) {
		const shift = drift / anchored;
		for (const id of layer) {
			x.set(id, x.get(id)! + shift);
		}
	}
}

function wrapWideRanks(nodes: readonly LayoutNode[], rank: Map<string, number>, options: LayoutOptions): Map<string, number> {
	const widthById = new Map(nodes.map(node => [node.id, node.width]));
	const members = new Map<number, string[]>();
	for (const node of nodes) {
		const level = rank.get(node.id) ?? 0;
		const existing = members.get(level);
		if (existing) { existing.push(node.id); } else { members.set(level, [node.id]); }
	}

	const wrapped = new Map<string, number>();
	let next = 0;
	for (const level of [...members.keys()].sort((a, b) => a - b)) {
		const row = [...members.get(level)!].sort();
		let used = 0;
		let rowsUsed = 0;
		for (const id of row) {
			const width = widthById.get(id) ?? 1;
			if (used > 0 && used + options.nodeGap + width > options.maxRowWidth) {
				rowsUsed++;
				used = 0;
			}
			wrapped.set(id, next + rowsUsed);
			used += (used > 0 ? options.nodeGap : 0) + width;
		}
		next += rowsUsed + 1;
	}
	return wrapped;
}

function layerExtent(layer: readonly string[], x: Map<string, number>, widths: Map<string, number>): { min: number; max: number } {
	let min = Number.POSITIVE_INFINITY;
	let max = Number.NEGATIVE_INFINITY;
	for (const id of layer) {
		const half = (widths.get(id) ?? 1) / 2;
		min = Math.min(min, (x.get(id) ?? 0) - half);
		max = Math.max(max, (x.get(id) ?? 0) + half);
	}
	return { min, max };
}

function clampLayersToBand(allLayers: readonly string[][], x: Map<string, number>, widths: Map<string, number>, maxWidth: number, gap: number, realIds: ReadonlySet<string>): void {
	const layers = allLayers.map(layer => layer.filter(id => realIds.has(id)));
	let globalMin = Number.POSITIVE_INFINITY;
	for (const layer of layers) {
		if (layer.length > 0) {
			globalMin = Math.min(globalMin, layerExtent(layer, x, widths).min);
		}
	}
	if (!Number.isFinite(globalMin)) {
		return;
	}
	for (const [id, value] of x) {
		x.set(id, value - globalMin);
	}

	for (const layer of layers) {
		if (layer.length === 0) {
			continue;
		}
		const extent = layerExtent(layer, x, widths);
		if (extent.max - extent.min > maxWidth) {
			const packed = layer.reduce((total, id) => total + (widths.get(id) ?? 1), 0) + gap * (layer.length - 1);
			let cursor = Math.max(0, (maxWidth - packed) / 2);
			for (const id of layer) {
				const width = widths.get(id) ?? 1;
				x.set(id, cursor + width / 2);
				cursor += width + gap;
			}
			continue;
		}
		let shift = 0;
		if (extent.min < 0) {
			shift = -extent.min;
		} else if (extent.max > maxWidth) {
			shift = maxWidth - extent.max;
		}
		if (shift !== 0) {
			for (const id of layer) {
				x.set(id, (x.get(id) ?? 0) + shift);
			}
		}
	}
}

function layoutComponent(component: Component, options: LayoutOptions, ranksOut: Map<string, number>): PlacedComponent {
	const baseRank = assignRanks(component.nodes, component.edges);
	const rank = wrapWideRanks(component.nodes, baseRank, options);
	for (const [id, value] of rank) {
		ranksOut.set(id, value);
	}

	const ordering = buildOrderingGraph(component.nodes, component.edges, rank, baseRank, options.nodeGap);
	const layers = orderLayers(ordering, component.nodes.length);
	const x = assignCoordinates(layers, ordering, options.nodeGap);
	clampLayersToBand(layers, x, ordering.widths, options.maxRowWidth, options.nodeGap, new Set(component.nodes.map(node => node.id)));

	const heightByNode = new Map(component.nodes.map(node => [node.id, node.height]));
	const layerHeights = layers.map(layer => Math.max(0, ...layer.map(id => heightByNode.get(id) ?? 0)));
	const layerCenters: number[] = [];
	let cursor = 0;
	for (const height of layerHeights) {
		layerCenters.push(cursor + height / 2);
		cursor += height + options.rankGap;
	}
	const height = Math.max(0, cursor - options.rankGap);

	const positions = new Map<string, Point>();
	let minX = Number.POSITIVE_INFINITY;
	let maxX = Number.NEGATIVE_INFINITY;
	for (let level = 0; level < layers.length; level++) {
		for (const id of layers[level]) {
			if (!heightByNode.has(id)) {
				continue;
			}
			const center = x.get(id) ?? 0;
			const half = (ordering.widths.get(id) ?? 1) / 2;
			minX = Math.min(minX, center - half);
			maxX = Math.max(maxX, center + half);
			positions.set(id, { x: center, y: layerCenters[level] });
		}
	}
	if (!Number.isFinite(minX)) {
		minX = 0;
		maxX = 0;
	}
	for (const [id, point] of positions) {
		positions.set(id, { x: point.x - minX, y: point.y });
	}

	return { positions, width: Math.max(0, maxX - minX), height, offsetX: 0, offsetY: 0 };
}

function packShelves(components: PlacedComponent[], options: LayoutOptions): { shelves: PlacedComponent[]; width: number; height: number } {
	const ordered = [...components].sort((a, b) => b.height * b.width - a.height * a.width || b.height - a.height);
	const widest = Math.max(0, ...ordered.map(component => component.width));
	const targetWidth = Math.max(widest, options.targetWidth);

	let cursorX = 0;
	let cursorY = 0;
	let shelfHeight = 0;
	let width = 0;

	for (const component of ordered) {
		if (cursorX > 0 && cursorX + component.width > targetWidth) {
			cursorX = 0;
			cursorY += shelfHeight + options.componentGap;
			shelfHeight = 0;
		}
		component.offsetX = cursorX;
		component.offsetY = cursorY;
		cursorX += component.width + options.componentGap;
		shelfHeight = Math.max(shelfHeight, component.height);
		width = Math.max(width, component.offsetX + component.width);
	}

	return { shelves: ordered, width, height: cursorY + shelfHeight };
}
