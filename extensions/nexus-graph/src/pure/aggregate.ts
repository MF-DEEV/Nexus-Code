/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { DependencyGraph } from './graph';
import { edgeKey } from './layout';

export const ROOT_GROUP = '.';

export interface ModuleNode {
	readonly id: string;
	readonly label: string;
	readonly fileCount: number;
	readonly internalEdges: number;
}

export interface ModuleEdge {
	readonly source: string;
	readonly target: string;
	readonly weight: number;
	/** Every file edge behind this one is an import of types alone. */
	readonly typeOnly: boolean;
}

export interface ModuleGraph {
	readonly nodes: ModuleNode[];
	readonly edges: ModuleEdge[];
}

export function groupOf(id: string, depth: number): string {
	const segments = id.split('/');
	if (segments.length <= 1) {
		return ROOT_GROUP;
	}
	const directories = segments.slice(0, -1);
	const taken = directories.slice(0, Math.max(1, depth));
	return taken.join('/');
}

export function aggregateByFolder(graph: DependencyGraph, depth: number): ModuleGraph {
	const groupById = new Map<string, string>();
	const fileCount = new Map<string, number>();
	for (const node of graph.nodes) {
		const group = groupOf(node.id, depth);
		groupById.set(node.id, group);
		fileCount.set(group, (fileCount.get(group) ?? 0) + 1);
	}

	const weights = new Map<string, ModuleEdge>();
	const internal = new Map<string, number>();
	for (const edge of graph.edges) {
		const source = groupById.get(edge.source);
		const target = groupById.get(edge.target);
		if (source === undefined || target === undefined) {
			continue;
		}
		if (source === target) {
			internal.set(source, (internal.get(source) ?? 0) + 1);
			continue;
		}
		const key = edgeKey(source, target);
		const existing = weights.get(key);
		weights.set(key, { source, target, weight: (existing?.weight ?? 0) + 1, typeOnly: (existing?.typeOnly ?? true) && edge.typeOnly === true });
	}

	const nodes: ModuleNode[] = [...fileCount.entries()]
		.sort((a, b) => a[0].localeCompare(b[0]))
		.map(([group, count]) => ({
			id: group,
			label: group === ROOT_GROUP ? 'root' : group.split('/').pop() ?? group,
			fileCount: count,
			internalEdges: internal.get(group) ?? 0,
		}));

	const edges: ModuleEdge[] = [...weights.values()]
		.sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target));

	return { nodes, edges };
}

export function filesInGroup(graph: DependencyGraph, group: string, depth: number): Set<string> {
	const ids = new Set<string>();
	for (const node of graph.nodes) {
		if (groupOf(node.id, depth) === group) {
			ids.add(node.id);
		}
	}
	return ids;
}

export function availableGroupDepth(graph: DependencyGraph, depth: number): boolean {
	const groups = new Set<string>();
	const deeper = new Set<string>();
	for (const node of graph.nodes) {
		groups.add(groupOf(node.id, depth));
		deeper.add(groupOf(node.id, depth + 1));
	}
	return deeper.size > groups.size;
}
