/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { DependencyGraph } from './graph';

export interface NodeMetrics {
	readonly fanIn: number;
	readonly fanOut: number;
}

export interface SimpleEdge {
	readonly source: string;
	readonly target: string;
}

export interface SimpleGraph {
	readonly nodes: readonly { readonly id: string }[];
	readonly edges: readonly SimpleEdge[];
}

export const IMPORTANT_FAN_IN = 8;
export const NOTABLE_FAN_IN = 3;

export function computeMetrics(graph: SimpleGraph): Map<string, NodeMetrics> {
	const fanIn = new Map<string, number>();
	const fanOut = new Map<string, number>();
	for (const node of graph.nodes) {
		fanIn.set(node.id, 0);
		fanOut.set(node.id, 0);
	}
	for (const edge of graph.edges) {
		if (edge.source === edge.target) {
			continue;
		}
		if (fanOut.has(edge.source)) {
			fanOut.set(edge.source, fanOut.get(edge.source)! + 1);
		}
		if (fanIn.has(edge.target)) {
			fanIn.set(edge.target, fanIn.get(edge.target)! + 1);
		}
	}
	const metrics = new Map<string, NodeMetrics>();
	for (const node of graph.nodes) {
		metrics.set(node.id, { fanIn: fanIn.get(node.id) ?? 0, fanOut: fanOut.get(node.id) ?? 0 });
	}
	return metrics;
}

export function importanceTier(fanIn: number): number {
	if (fanIn >= IMPORTANT_FAN_IN) {
		return 2;
	}
	return fanIn >= NOTABLE_FAN_IN ? 1 : 0;
}

export function findCycles(graph: SimpleGraph): string[][] {
	const outgoing = new Map<string, string[]>();
	for (const node of graph.nodes) {
		outgoing.set(node.id, []);
	}
	for (const edge of graph.edges) {
		if (edge.source !== edge.target) {
			outgoing.get(edge.source)?.push(edge.target);
		}
	}

	const index = new Map<string, number>();
	const lowLink = new Map<string, number>();
	const onStack = new Set<string>();
	const stack: string[] = [];
	const cycles: string[][] = [];
	let counter = 0;

	for (const root of graph.nodes) {
		if (index.has(root.id)) {
			continue;
		}
		index.set(root.id, counter);
		lowLink.set(root.id, counter);
		counter++;
		stack.push(root.id);
		onStack.add(root.id);
		const work: { id: string; next: number }[] = [{ id: root.id, next: 0 }];

		while (work.length > 0) {
			const frame = work[work.length - 1];
			const children = outgoing.get(frame.id) ?? [];
			if (frame.next < children.length) {
				const child = children[frame.next++];
				if (!index.has(child)) {
					index.set(child, counter);
					lowLink.set(child, counter);
					counter++;
					stack.push(child);
					onStack.add(child);
					work.push({ id: child, next: 0 });
				} else if (onStack.has(child)) {
					lowLink.set(frame.id, Math.min(lowLink.get(frame.id)!, index.get(child)!));
				}
				continue;
			}

			work.pop();
			const parent = work[work.length - 1];
			if (parent) {
				lowLink.set(parent.id, Math.min(lowLink.get(parent.id)!, lowLink.get(frame.id)!));
			}
			if (lowLink.get(frame.id) === index.get(frame.id)) {
				const component: string[] = [];
				for (; ;) {
					const popped = stack.pop()!;
					onStack.delete(popped);
					component.push(popped);
					if (popped === frame.id) {
						break;
					}
				}
				if (component.length > 1) {
					cycles.push(component.sort());
				}
			}
		}
	}

	return cycles.sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
}

export function idsInCycles(cycles: readonly string[][]): Set<string> {
	const ids = new Set<string>();
	for (const cycle of cycles) {
		for (const id of cycle) {
			ids.add(id);
		}
	}
	return ids;
}

export function isolatedIds(graph: SimpleGraph): Set<string> {
	const connected = new Set<string>();
	for (const edge of graph.edges) {
		connected.add(edge.source);
		connected.add(edge.target);
	}
	const isolated = new Set<string>();
	for (const node of graph.nodes) {
		if (!connected.has(node.id)) {
			isolated.add(node.id);
		}
	}
	return isolated;
}

export function neighbourhood(graph: SimpleGraph, focusId: string, depth: number): Set<string> {
	const reached = new Set<string>([focusId]);
	if (depth <= 0) {
		return reached;
	}
	const outgoing = new Map<string, string[]>();
	const incoming = new Map<string, string[]>();
	for (const edge of graph.edges) {
		const from = outgoing.get(edge.source);
		if (from) { from.push(edge.target); } else { outgoing.set(edge.source, [edge.target]); }
		const to = incoming.get(edge.target);
		if (to) { to.push(edge.source); } else { incoming.set(edge.target, [edge.source]); }
	}

	let frontier = [focusId];
	for (let step = 0; step < depth && frontier.length > 0; step++) {
		const next: string[] = [];
		for (const id of frontier) {
			for (const neighbour of [...(outgoing.get(id) ?? []), ...(incoming.get(id) ?? [])]) {
				if (!reached.has(neighbour)) {
					reached.add(neighbour);
					next.push(neighbour);
				}
			}
		}
		frontier = next;
	}
	return reached;
}

export function entryPoints(graph: DependencyGraph): string[] {
	const metrics = computeMetrics(graph);
	return graph.nodes
		.filter(node => {
			const value = metrics.get(node.id);
			return value !== undefined && value.fanIn === 0 && value.fanOut > 0;
		})
		.map(node => node.id)
		.sort();
}
