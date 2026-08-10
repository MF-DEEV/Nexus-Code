/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Querying and filtering the dependency graph. Everything here is pure so it can be unit
// tested, and so the same code serves the literal filter box and, later, a model-produced
// filter — a filter never carries node ids from outside, only terms resolved against the
// live graph.

import { DependencyGraph } from './graph';

/** The most neighbours a single expansion may pull in, in either direction. */
export const MAX_EXPAND_DEPTH = 2;

/** A filter matching more of the graph than this shows nothing useful, so it is refused. */
export const OVER_MATCH_RATIO = 0.6;

export interface GraphFilter {
	/** Substring terms matched against node ids, case-insensitively. */
	readonly include: readonly string[];
	readonly exclude?: readonly string[];
	readonly expand?: {
		readonly dependencies?: number;
		readonly dependents?: number;
	};
	readonly label: string;
}

export type FilterRefusal = 'no-terms' | 'no-matches' | 'over-match';

export interface ResolvedFilter {
	readonly ids: ReadonlySet<string>;
	/** Set when the filter must not be applied; ids is empty in that case. */
	readonly refused?: FilterRefusal;
	readonly label: string;
}

interface Adjacency {
	readonly outgoing: Map<string, string[]>;
	readonly incoming: Map<string, string[]>;
}

function buildAdjacency(graph: DependencyGraph): Adjacency {
	const outgoing = new Map<string, string[]>();
	const incoming = new Map<string, string[]>();
	for (const edge of graph.edges) {
		const from = outgoing.get(edge.source);
		if (from) { from.push(edge.target); } else { outgoing.set(edge.source, [edge.target]); }
		const to = incoming.get(edge.target);
		if (to) { to.push(edge.source); } else { incoming.set(edge.target, [edge.source]); }
	}
	return { outgoing, incoming };
}

function walk(adjacency: Map<string, string[]>, from: Iterable<string>, depth: number): Set<string> {
	const reached = new Set<string>();
	let frontier = [...from];
	for (let step = 0; step < depth && frontier.length > 0; step++) {
		const next: string[] = [];
		for (const id of frontier) {
			for (const neighbour of adjacency.get(id) ?? []) {
				if (!reached.has(neighbour)) {
					reached.add(neighbour);
					next.push(neighbour); // a cycle terminates here: an already reached node is not re-queued
				}
			}
		}
		frontier = next;
	}
	return reached;
}

/** Files the given ones import, up to `depth` hops away. Never includes the starting ids. */
export function dependencies(graph: DependencyGraph, from: Iterable<string>, depth: number): Set<string> {
	return walk(buildAdjacency(graph).outgoing, from, clampDepth(depth));
}

/** Files that import the given ones, up to `depth` hops away. Never includes the starting ids. */
export function dependents(graph: DependencyGraph, from: Iterable<string>, depth: number): Set<string> {
	return walk(buildAdjacency(graph).incoming, from, clampDepth(depth));
}

function clampDepth(depth: number): number {
	if (!Number.isFinite(depth) || depth <= 0) {
		return 0;
	}
	return Math.min(Math.floor(depth), MAX_EXPAND_DEPTH);
}

/** Node ids whose path contains any of the terms, case-insensitively. */
export function matchNodes(graph: DependencyGraph, terms: readonly string[]): Set<string> {
	const needles = terms.map(term => term.trim().toLowerCase()).filter(Boolean);
	const matched = new Set<string>();
	if (needles.length === 0) {
		return matched;
	}
	for (const node of graph.nodes) {
		const haystack = node.id.toLowerCase();
		if (needles.some(needle => haystack.includes(needle))) {
			matched.add(node.id);
		}
	}
	return matched;
}

/**
 * Turns a filter into the set of nodes to keep. Refuses rather than applying a filter that
 * would be meaningless: no terms at all, nothing matched, or so much matched that the filter
 * hides nothing. A term that matches nothing simply contributes nothing — a filter can never
 * name a node that does not exist.
 */
export function resolveFilter(graph: DependencyGraph, filter: GraphFilter): ResolvedFilter {
	const includeTerms = (filter.include ?? []).map(term => term.trim()).filter(Boolean);
	const excludeTerms = (filter.exclude ?? []).map(term => term.trim()).filter(Boolean);

	if (includeTerms.length === 0 && excludeTerms.length === 0) {
		return { ids: new Set(), refused: 'no-terms', label: filter.label };
	}

	// "everything except X" is a filter with no include terms.
	const base = includeTerms.length > 0
		? matchNodes(graph, includeTerms)
		: new Set(graph.nodes.map(node => node.id));

	const expand = filter.expand;
	if (expand && base.size > 0) {
		for (const id of dependencies(graph, base, expand.dependencies ?? 0)) {
			base.add(id);
		}
		for (const id of dependents(graph, base, expand.dependents ?? 0)) {
			base.add(id);
		}
	}

	for (const id of matchNodes(graph, excludeTerms)) {
		base.delete(id);
	}

	if (base.size === 0) {
		return { ids: new Set(), refused: 'no-matches', label: filter.label };
	}
	if (graph.nodes.length > 0 && base.size > graph.nodes.length * OVER_MATCH_RATIO && excludeTerms.length === 0) {
		return { ids: new Set(), refused: 'over-match', label: filter.label };
	}
	return { ids: base, label: filter.label };
}

const LITERAL_TOKEN = /^(?<sign>[-+<>])?(?<term>.*)$/;

/**
 * The filter box grammar, which works with no model at all:
 *   auth          include
 *   -test         exclude
 *   folder:src    include, restricted to a path prefix
 *   +2            expand both directions by 2
 *   >2            expand to dependencies
 *   <2            expand to dependents
 */
export function parseLiteralQuery(text: string): GraphFilter | undefined {
	const include: string[] = [];
	const exclude: string[] = [];
	let dependenciesDepth = 0;
	let dependentsDepth = 0;

	for (const token of text.trim().split(/\s+/).filter(Boolean)) {
		const groups = LITERAL_TOKEN.exec(token)?.groups;
		const sign = groups?.sign;
		const term = groups?.term ?? '';

		if (sign === '+' || sign === '>' || sign === '<') {
			const depth = term === '' ? 1 : Number(term);
			if (!Number.isFinite(depth) || depth <= 0) {
				return undefined; // '+abc' is not a depth, and guessing would surprise the user
			}
			if (sign !== '<') { dependenciesDepth = Math.max(dependenciesDepth, depth); }
			if (sign !== '>') { dependentsDepth = Math.max(dependentsDepth, depth); }
			continue;
		}
		if (sign === '-') {
			if (term) { exclude.push(term); }
			continue;
		}
		if (token.startsWith('folder:')) {
			const folder = token.slice('folder:'.length);
			if (folder) { include.push(folder.endsWith('/') ? folder : `${folder}/`); }
			continue;
		}
		include.push(token);
	}

	if (include.length === 0 && exclude.length === 0) {
		return undefined;
	}

	return {
		include,
		exclude,
		expand: { dependencies: dependenciesDepth, dependents: dependentsDepth },
		label: text.trim(),
	};
}

/**
 * A compact list of the words a filter may sensibly use — folder prefixes first, then basenames.
 * Given to a model so it proposes terms that exist instead of inventing file names.
 */
export function buildVocabulary(graph: DependencyGraph, budget: number): string {
	const folders = new Set<string>();
	for (const node of graph.nodes) {
		const segments = node.id.split('/');
		for (let depth = 1; depth <= Math.min(2, segments.length - 1); depth++) {
			folders.add(segments.slice(0, depth).join('/'));
		}
	}
	const basenames = new Set(graph.nodes.map(node => node.label.replace(/\.[^.]+$/, '')));

	const lines = [`Folders: ${[...folders].sort().join(', ')}`, `Files: ${[...basenames].sort().join(', ')}`];
	return truncate(lines.join('\n'), budget);
}

/**
 * What the graph looks like around one file, for a model that cannot be handed the whole thing.
 * Deterministic: same graph and focus always produce the same text.
 */
export function buildGraphDigest(graph: DependencyGraph, focusId: string | undefined, budget: number): string {
	const lines: string[] = [`${graph.nodes.length} files, ${graph.edges.length} dependencies${graph.truncated ? ' (truncated)' : ''}`];

	if (focusId && graph.nodes.some(node => node.id === focusId)) {
		const imports = [...dependencies(graph, [focusId], 1)].sort();
		const importedBy = [...dependents(graph, [focusId], 1)].sort();
		lines.push(`Focus: ${focusId}`);
		lines.push(`Imports (${imports.length}): ${imports.join(', ') || 'none'}`);
		lines.push(`Imported by (${importedBy.length}): ${importedBy.join(', ') || 'none'}`);
	}

	const byFolder = new Map<string, number>();
	for (const node of graph.nodes) {
		byFolder.set(node.folder, (byFolder.get(node.folder) ?? 0) + 1);
	}
	const folders = [...byFolder.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
	lines.push(`Folders: ${folders.map(([folder, count]) => `${folder} (${count})`).join(', ')}`);

	return truncate(lines.join('\n'), budget);
}

function truncate(text: string, budget: number): string {
	if (budget <= 0 || text.length <= budget) {
		return text;
	}
	return `${text.slice(0, Math.max(0, budget - 3))}...`;
}
