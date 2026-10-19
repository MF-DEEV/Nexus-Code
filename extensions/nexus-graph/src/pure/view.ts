/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { aggregateByFolder, availableGroupDepth, groupOf, ROOT_GROUP } from './aggregate';
import { computeMetrics, findCycles, idsInCycles, importanceTier, isolatedIds, neighbourhood, SimpleEdge, SimpleGraph } from './analysis';
import { DependencyGraph } from './graph';
import { LANGUAGE_NAMES } from './languages';
import { DEFAULT_LAYOUT_OPTIONS, edgeKey, layeredLayout, LayoutNode } from './layout';
import { assignFolderSlots, NEUTRAL_SLOT, tallyFolders } from './palette';

export type ViewMode = 'files' | 'modules';

export type NodeKind = 'file' | 'module';

export const MIN_SURFACE_WIDTH = 320;
export const MAX_SURFACE_WIDTH = 1400;
export const DEFAULT_SURFACE_WIDTH = 280;
export const SURFACE_WIDTH_FACTOR = 1.2;

export function clampSurfaceWidth(surfaceWidth: number | undefined): number {
	const width = Number.isFinite(surfaceWidth) && (surfaceWidth ?? 0) > 0 ? surfaceWidth! : DEFAULT_SURFACE_WIDTH;
	return Math.round(Math.min(MAX_SURFACE_WIDTH, Math.max(MIN_SURFACE_WIDTH, width * SURFACE_WIDTH_FACTOR)));
}

export const MAX_FOCUS_DEPTH = 4;
export const MAX_GROUP_DEPTH = 3;

/**
 * How many boxes the panel draws at most. Past it the layout's transpose pass is already skipped
 * (`TRANSPOSE_NODE_LIMIT`) and a drag's shove runs over every box each frame, so a bigger view is
 * drawn a level up: folders instead of files.
 */
export const DEFAULT_MAX_DRAWN_NODES = 1500;

const TIER_FONT_SIZE = [11, 12, 13];
const TIER_HEIGHT = [24, 28, 32];
const TIER_PADDING = [10, 11, 13];
const CHARACTER_WIDTH_RATIO = 0.58;
const MIN_NODE_WIDTH = 46;
const MAX_NODE_WIDTH = 188;
const ELLIPSIS = '…';

export interface ViewRequest {
	readonly mode: ViewMode;
	readonly groupDepth: number;
	readonly focusId?: string;
	readonly focusDepth: number;
	readonly search: string;
	readonly showDetached: boolean;
	readonly scope?: string;
	readonly surfaceWidth?: number;
	/** The most boxes to draw; `DEFAULT_MAX_DRAWN_NODES` when absent. */
	readonly maxDrawn?: number;
}

export const PLACES_VERSION = 1;

export interface PlacedNodes {
	readonly version: number;
	readonly positions: Record<string, { x: number; y: number }>;
}

export function placesKey(request: Pick<ViewRequest, 'mode' | 'groupDepth' | 'scope'>): string {
	const grouping = request.mode === 'modules' ? clampGroupDepth(request.groupDepth) : 0;
	return `${request.mode}:${grouping}:${request.scope ?? ''}`;
}

export function readPlaces(stored: Record<string, PlacedNodes> | undefined, key: string): Record<string, { x: number; y: number }> {
	const entry = stored?.[key];
	if (!entry || entry.version !== PLACES_VERSION) {
		return {};
	}
	const positions: Record<string, { x: number; y: number }> = {};
	for (const [id, point] of Object.entries(entry.positions ?? {})) {
		if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) {
			positions[id] = { x: point.x, y: point.y };
		}
	}
	return positions;
}

export function writePlace(stored: Record<string, PlacedNodes> | undefined, key: string, id: string, point: { x: number; y: number }): Record<string, PlacedNodes> {
	const next = { ...(stored ?? {}) };
	const positions = { ...readPlaces(stored, key), [id]: { x: Math.round(point.x), y: Math.round(point.y) } };
	next[key] = { version: PLACES_VERSION, positions };
	return next;
}

export function clearPlaces(stored: Record<string, PlacedNodes> | undefined, key: string): Record<string, PlacedNodes> {
	const next = { ...(stored ?? {}) };
	delete next[key];
	return next;
}

export interface ViewNode {
	readonly id: string;
	readonly label: string;
	readonly title: string;
	readonly folder: string;
	readonly slot: number;
	readonly tier: number;
	readonly fanIn: number;
	readonly fanOut: number;
	readonly fileCount: number;
	readonly inCycle: boolean;
	readonly isFocus: boolean;
	readonly kind: NodeKind;
	readonly external: boolean;
	readonly matched: boolean;
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
	readonly fontSize: number;
}

export interface ViewEdge {
	readonly id: string;
	readonly source: string;
	readonly target: string;
	readonly weight: number;
	readonly inCycle: boolean;
	readonly backward: boolean;
	/** Only types cross it: nothing of it is there at run time. */
	readonly typeOnly: boolean;
}

export interface DetachedNode {
	readonly id: string;
	readonly label: string;
	readonly title: string;
	readonly slot: number;
	readonly matched: boolean;
}

export interface LegendEntry {
	readonly folder: string;
	readonly slot: number;
	readonly count: number;
}

export interface ViewStats {
	readonly totalFiles: number;
	readonly totalDeps: number;
	readonly shownNodes: number;
	readonly shownEdges: number;
	readonly cycleCount: number;
	readonly detachedCount: number;
	readonly matchCount: number;
}

export interface ViewModel {
	readonly mode: ViewMode;
	readonly groupDepth: number;
	readonly canGroupDeeper: boolean;
	readonly focusId?: string;
	readonly focusDepth: number;
	readonly search: string;
	readonly scope?: string;
	readonly nodes: ViewNode[];
	readonly edges: ViewEdge[];
	readonly detached: DetachedNode[];
	readonly legend: LegendEntry[];
	readonly cycles: string[][];
	readonly stats: ViewStats;
	readonly truncated: boolean;
	/** Source files the analysis's safety limit left out. */
	readonly skippedFiles: number;
	/**
	 * Set when the view asked for had more boxes than are drawn at once and is shown a level up:
	 * `files` is how many it would have drawn. `collapsed` names the scope whose subfolders became boxes.
	 */
	readonly overflow?: { readonly files: number; readonly limit: number; readonly collapsed?: string };
	/** The languages the graph reads, for saying what an empty workspace lacks. */
	readonly languages: readonly string[];
	readonly width: number;
	readonly height: number;
}

export const DEFAULT_VIEW_REQUEST: ViewRequest = {
	mode: 'files',
	groupDepth: 1,
	focusDepth: 0,
	search: '',
	showDetached: false,
};

export const USEFUL_MODULE_COUNT = 4;

export function suggestGroupDepth(graph: DependencyGraph): number {
	let best = 1;
	let bestCount = -1;
	for (let depth = 1; depth <= MAX_GROUP_DEPTH; depth++) {
		const modules = aggregateByFolder(graph, depth);
		const connected = new Set<string>();
		for (const edge of modules.edges) {
			connected.add(edge.source);
			connected.add(edge.target);
		}
		if (connected.size >= USEFUL_MODULE_COUNT) {
			return depth;
		}
		if (connected.size > bestCount) {
			bestCount = connected.size;
			best = depth;
		}
	}
	return best;
}

export function clampFocusDepth(depth: number): number {
	if (!Number.isFinite(depth) || depth <= 0) {
		return 0;
	}
	return Math.min(Math.floor(depth), MAX_FOCUS_DEPTH);
}

export function clampGroupDepth(depth: number): number {
	if (!Number.isFinite(depth) || depth < 1) {
		return 1;
	}
	return Math.min(Math.floor(depth), MAX_GROUP_DEPTH);
}

export function measureLabel(label: string, fontSize: number): number {
	return label.length * fontSize * CHARACTER_WIDTH_RATIO;
}

export function fitLabel(label: string, fontSize: number, maxWidth: number): string {
	if (measureLabel(label, fontSize) <= maxWidth) {
		return label;
	}
	const maxCharacters = Math.max(1, Math.floor(maxWidth / (fontSize * CHARACTER_WIDTH_RATIO)) - 1);
	return `${label.slice(0, maxCharacters)}${ELLIPSIS}`;
}

interface Candidate {
	readonly id: string;
	readonly rawLabel: string;
	readonly title: string;
	readonly folder: string;
	readonly fileCount: number;
	readonly kind: NodeKind;
}

function moduleCandidate(id: string, fileCount: number): Candidate {
	return {
		id,
		rawLabel: id === ROOT_GROUP ? 'root' : id.split('/').pop() ?? id,
		title: id === ROOT_GROUP ? 'Workspace root' : id,
		folder: id,
		fileCount,
		kind: 'module',
	};
}

/**
 * Everything the panel draws for one view. `overflowing` is the second pass of a view that had too
 * many boxes (see `overflow`): a scope's subfolders are drawn whole, and nothing is tried again.
 */
export function buildViewModel(graph: DependencyGraph, request: ViewRequest, overflowing = false): ViewModel {
	const mode = request.mode;
	const groupDepth = clampGroupDepth(request.groupDepth);
	const focusDepth = clampFocusDepth(request.focusDepth);
	const search = request.search.trim();

	const scope = resolveScope(request.scope, mode, graph);
	const maxDrawn = request.maxDrawn !== undefined && request.maxDrawn >= 1 ? Math.floor(request.maxDrawn) : DEFAULT_MAX_DRAWN_NODES;
	const surface = buildSurface(graph, mode, groupDepth, scope, overflowing);
	const candidates = surface.candidates;
	let edges: SimpleEdge[] = surface.edges;
	const weightByEdge = surface.weights;
	const inScope = surface.inScope;

	const universe: SimpleGraph = { nodes: candidates, edges };
	// A cycle of imports of types alone breaks nothing at run time, so it is not one.
	const cycles = findCycles({ nodes: candidates, edges: edges.filter(edge => surface.runtime.has(edgeKey(edge.source, edge.target))) });
	const cycleIds = idsInCycles(cycles);
	const cycleEdgeKeys = buildCycleEdgeKeys(cycles, edges);

	const focusId = resolveFocus(request.focusId, candidates, mode, groupDepth);

	let visible = new Set(candidates.map(candidate => candidate.id));
	if (focusId && focusDepth > 0) {
		const reached = neighbourhood(universe, focusId, focusDepth);
		visible = new Set([...visible].filter(id => reached.has(id)));
		if (visible.size === 0) {
			visible = reached;
		}
	}

	const detachedAll = isolatedIds({ nodes: candidates.filter(candidate => visible.has(candidate.id)), edges: edges.filter(edge => visible.has(edge.source) && visible.has(edge.target)) });
	const connectedCount = visible.size - detachedAll.size;
	const keepDetachedOnCanvas = request.showDetached || connectedCount === 0;

	const drawnIds = new Set([...visible].filter(id => keepDetachedOnCanvas || !detachedAll.has(id)));
	if (mode === 'files' && drawnIds.size > maxDrawn && !(focusId && focusDepth > 0) && !overflowing) {
		// Too many files to draw: the whole workspace goes up to folders; a folder of too many keeps
		// the files directly in it and draws each of its subfolders as one box.
		const next: ViewRequest = scope === undefined ? { ...request, mode: 'modules', scope: undefined } : request;
		const model = buildViewModel(graph, next, true);
		if (scope !== undefined && !model.nodes.some(node => node.kind === 'module' && !node.external)) {
			return model; // nothing below the scope to fold: its files are drawn, all of them
		}
		const files = candidates.filter(candidate => candidate.kind === 'file' && drawnIds.has(candidate.id)).length;
		return { ...model, overflow: { files, limit: maxDrawn, collapsed: scope } };
	}
	const drawnCandidates = candidates.filter(candidate => drawnIds.has(candidate.id));
	edges = edges.filter(edge => drawnIds.has(edge.source) && drawnIds.has(edge.target));

	const metrics = computeMetrics(universe);
	const slots = assignFolderSlots(tallyFolders(candidates));
	const needle = search.toLowerCase();
	const matches = (id: string): boolean => needle.length > 0 && id.toLowerCase().includes(needle);

	const layoutNodes: LayoutNode[] = [];
	const sizing = new Map<string, { label: string; width: number; height: number; fontSize: number; tier: number }>();
	for (const candidate of drawnCandidates) {
		const fanIn = metrics.get(candidate.id)?.fanIn ?? 0;
		const tier = candidate.kind === 'module' ? moduleTier(candidate.fileCount) : importanceTier(fanIn);
		const fontSize = TIER_FONT_SIZE[tier];
		const height = TIER_HEIGHT[tier];
		const padding = TIER_PADDING[tier];
		const suffix = candidate.kind === 'module' ? `  ${candidate.fileCount}` : '';
		const label = fitLabel(`${candidate.rawLabel}${suffix}`, fontSize, MAX_NODE_WIDTH - padding * 2);
		const width = Math.min(MAX_NODE_WIDTH, Math.max(MIN_NODE_WIDTH, Math.round(measureLabel(label, fontSize) + padding * 2)));
		sizing.set(candidate.id, { label, width, height, fontSize, tier });
		layoutNodes.push({ id: candidate.id, width, height });
	}

	const maxRowWidth = clampSurfaceWidth(request.surfaceWidth);
	const layout = layeredLayout(layoutNodes, edges, { ...DEFAULT_LAYOUT_OPTIONS, targetWidth: maxRowWidth, maxRowWidth });

	const nodes: ViewNode[] = drawnCandidates.map(candidate => {
		const size = sizing.get(candidate.id)!;
		const point = layout.positions.get(candidate.id) ?? { x: 0, y: 0 };
		const metric = metrics.get(candidate.id);
		return {
			id: candidate.id,
			label: size.label,
			title: candidate.title,
			folder: candidate.folder,
			slot: slots.get(candidate.folder) ?? NEUTRAL_SLOT,
			tier: size.tier,
			fanIn: metric?.fanIn ?? 0,
			fanOut: metric?.fanOut ?? 0,
			fileCount: candidate.fileCount,
			inCycle: cycleIds.has(candidate.id),
			isFocus: candidate.id === focusId,
			kind: candidate.kind,
			// a subfolder of the scope drawn whole is inside it; only folders beyond the scope are outside
			external: inScope !== undefined && candidate.kind === 'module' && !(scope !== undefined && scope !== ROOT_GROUP && candidate.id.startsWith(`${scope}/`)),
			matched: matches(candidate.id),
			x: Math.round(point.x),
			y: Math.round(point.y),
			width: size.width,
			height: size.height,
			fontSize: size.fontSize,
		};
	});

	const viewEdges: ViewEdge[] = edges.map(edge => {
		const key = edgeKey(edge.source, edge.target);
		return {
			id: key,
			source: edge.source,
			target: edge.target,
			weight: weightByEdge.get(key) ?? 1,
			inCycle: cycleEdgeKeys.has(key),
			backward: layout.reversed.has(key),
			typeOnly: !surface.runtime.has(key),
		};
	});

	const detached: DetachedNode[] = keepDetachedOnCanvas
		? []
		: candidates
			.filter(candidate => detachedAll.has(candidate.id) && visible.has(candidate.id))
			.sort((a, b) => a.id.localeCompare(b.id))
			.map(candidate => ({
				id: candidate.id,
				label: candidate.rawLabel,
				title: candidate.title,
				slot: slots.get(candidate.folder) ?? NEUTRAL_SLOT,
				matched: matches(candidate.id),
			}));

	const legend = buildLegend(candidates, slots);
	const matchCount = needle.length > 0 ? candidates.filter(candidate => matches(candidate.id)).length : 0;

	return {
		mode,
		groupDepth,
		canGroupDeeper: mode === 'modules' && groupDepth < MAX_GROUP_DEPTH && availableGroupDepth(graph, groupDepth),
		focusId,
		focusDepth,
		search,
		scope,
		nodes,
		edges: viewEdges,
		detached,
		legend,
		cycles,
		stats: {
			totalFiles: graph.nodes.length,
			totalDeps: graph.edges.length,
			shownNodes: nodes.length,
			shownEdges: viewEdges.length,
			cycleCount: cycles.length,
			detachedCount: detachedAll.size,
			matchCount,
		},
		truncated: graph.truncated,
		skippedFiles: graph.skippedFiles ?? 0,
		languages: LANGUAGE_NAMES,
		width: Math.max(1, Math.round(layout.width)),
		height: Math.max(1, Math.round(layout.height)),
	};
}

function moduleTier(fileCount: number): number {
	if (fileCount >= 25) {
		return 2;
	}
	return fileCount >= 8 ? 1 : 0;
}

function resolveScope(scope: string | undefined, mode: ViewMode, graph: DependencyGraph): string | undefined {
	if (!scope || mode !== 'files') {
		return undefined;
	}
	return idsUnderScope(graph.nodes, scope).size > 0 ? scope : undefined;
}

function idsUnderScope(nodes: readonly { readonly id: string }[], scope: string): Set<string> {
	const ids = new Set<string>();
	for (const node of nodes) {
		const inRoot = scope === ROOT_GROUP && !node.id.includes('/');
		if (inRoot || node.id.startsWith(`${scope}/`)) {
			ids.add(node.id);
		}
	}
	return ids;
}

interface Surface {
	readonly candidates: Candidate[];
	readonly edges: SimpleEdge[];
	readonly weights: Map<string, number>;
	/** Keys of the edges at least one import crosses at run time; the rest carry only types. */
	readonly runtime: Set<string>;
	readonly inScope?: Set<string>;
}

/**
 * The boxes and wires of a view before layout. `collapseScope` draws the scope's subfolders as one
 * box each instead of their files, for a folder with more files than are drawn at once.
 */
function buildSurface(graph: DependencyGraph, mode: ViewMode, groupDepth: number, scope: string | undefined, collapseScope: boolean): Surface {
	const weights = new Map<string, number>();
	const edges: SimpleEdge[] = [];
	const runtime = new Set<string>();
	const addEdge = (source: string, target: string, weight: number, typeOnly: boolean | undefined): void => {
		if (source === target) {
			return;
		}
		const key = edgeKey(source, target);
		if (!typeOnly) {
			runtime.add(key);
		}
		if (weights.has(key)) {
			weights.set(key, weights.get(key)! + weight);
			return;
		}
		weights.set(key, weight);
		edges.push({ source, target });
	};

	if (mode === 'modules') {
		const modules = aggregateByFolder(graph, groupDepth);
		const candidates = modules.nodes.map(node => moduleCandidate(node.id, node.fileCount));
		for (const edge of modules.edges) {
			addEdge(edge.source, edge.target, edge.weight, edge.typeOnly);
		}
		return { candidates, edges, weights, runtime };
	}

	if (!scope) {
		const candidates = graph.nodes.map(node => ({
			id: node.id,
			rawLabel: node.label,
			title: node.id,
			folder: groupOf(node.id, groupDepth),
			fileCount: 1,
			kind: 'file' as const,
		}));
		for (const edge of graph.edges) {
			addEdge(edge.source, edge.target, 1, edge.typeOnly);
		}
		return { candidates, edges, weights, runtime };
	}

	const inScope = idsUnderScope(graph.nodes, scope);
	const outsideDepth = scope === ROOT_GROUP ? 1 : scope.split('/').length;
	// In the root scope a node can carry a top-level folder's name (a Go package at the root with
	// packages below it): it joins that folder's chip rather than be drawn twice under one id.
	const folded = new Set<string>();
	for (const node of graph.nodes) {
		const group = inScope.has(node.id) ? undefined : groupOf(node.id, outsideDepth);
		if (group !== undefined && inScope.has(group)) {
			folded.add(group);
		}
	}
	for (const id of folded) {
		inScope.delete(id);
	}
	const outsideOf = (id: string): string => folded.has(id) ? id : groupOf(id, outsideDepth);
	// Collapsed, a file deeper than the scope's own level is drawn as the subfolder it is in.
	const insideDepth = (scope === ROOT_GROUP ? 0 : scope.split('/').length) + 1;
	const boxes = new Set<string>();
	if (collapseScope) {
		for (const id of inScope) {
			if (id.split('/').length > insideDepth) {
				boxes.add(id.split('/').slice(0, insideDepth).join('/'));
			}
		}
	}
	// A node whose id is a subfolder's (a Go package with packages below it) goes into that folder's
	// box: two elements of one id cannot be drawn, and Cytoscape would silently drop the second.
	const insideOf = (id: string): string => boxes.has(id) ? id : collapseScope && id.split('/').length > insideDepth ? id.split('/').slice(0, insideDepth).join('/') : id;
	const insideFiles = new Map<string, number>();
	for (const id of inScope) {
		const box = insideOf(id);
		if (box !== id || boxes.has(id)) {
			insideFiles.set(box, (insideFiles.get(box) ?? 0) + 1);
		}
	}
	const outsideFiles = new Map<string, number>();
	for (const node of graph.nodes) {
		if (!inScope.has(node.id)) {
			const group = outsideOf(node.id);
			outsideFiles.set(group, (outsideFiles.get(group) ?? 0) + 1);
		}
	}

	const usedOutside = new Set<string>();
	for (const edge of graph.edges) {
		const sourceIn = inScope.has(edge.source);
		const targetIn = inScope.has(edge.target);
		if (!sourceIn && !targetIn) {
			continue;
		}
		const source = sourceIn ? insideOf(edge.source) : outsideOf(edge.source);
		const target = targetIn ? insideOf(edge.target) : outsideOf(edge.target);
		if (!sourceIn) { usedOutside.add(source); }
		if (!targetIn) { usedOutside.add(target); }
		addEdge(source, target, 1, edge.typeOnly);
	}

	const candidates: Candidate[] = graph.nodes
		.filter(node => inScope.has(node.id) && insideOf(node.id) === node.id && !boxes.has(node.id))
		.map(node => ({
			id: node.id,
			rawLabel: node.label,
			title: node.id,
			folder: groupOf(node.id, groupDepth),
			fileCount: 1,
			kind: 'file' as const,
		}));
	for (const [box, count] of [...insideFiles].sort((a, b) => a[0].localeCompare(b[0]))) {
		candidates.push({ ...moduleCandidate(box, count), folder: groupOf(`${box}/x`, groupDepth) });
	}
	for (const group of [...usedOutside].sort()) {
		candidates.push(moduleCandidate(group, outsideFiles.get(group) ?? 0));
	}

	return { candidates, edges, weights, runtime, inScope };
}

function resolveFocus(focusId: string | undefined, candidates: readonly Candidate[], mode: ViewMode, groupDepth: number): string | undefined {
	if (!focusId) {
		return undefined;
	}
	const wanted = mode === 'modules' ? groupOf(focusId, groupDepth) : focusId;
	return candidates.some(candidate => candidate.id === wanted) ? wanted : undefined;
}

function buildCycleEdgeKeys(cycles: readonly string[][], edges: readonly SimpleEdge[]): Set<string> {
	const componentOf = new Map<string, number>();
	cycles.forEach((cycle, index) => {
		for (const id of cycle) {
			componentOf.set(id, index);
		}
	});
	const keys = new Set<string>();
	for (const edge of edges) {
		const source = componentOf.get(edge.source);
		if (source !== undefined && source === componentOf.get(edge.target)) {
			keys.add(edgeKey(edge.source, edge.target));
		}
	}
	return keys;
}

function buildLegend(candidates: readonly Candidate[], slots: ReadonlyMap<string, number>): LegendEntry[] {
	const counts = new Map<string, number>();
	for (const candidate of candidates) {
		counts.set(candidate.folder, (counts.get(candidate.folder) ?? 0) + 1);
	}
	return [...counts.entries()]
		.map(([folder, count]) => ({ folder, count, slot: slots.get(folder) ?? NEUTRAL_SLOT }))
		.sort((a, b) => {
			const left = a.slot === NEUTRAL_SLOT ? Number.MAX_SAFE_INTEGER : a.slot;
			const right = b.slot === NEUTRAL_SLOT ? Number.MAX_SAFE_INTEGER : b.slot;
			return left - right || b.count - a.count || a.folder.localeCompare(b.folder);
		});
}

export interface NodeDescription {
	readonly id: string;
	readonly label: string;
	readonly folder: string;
	readonly fanIn: number;
	readonly fanOut: number;
	readonly imports: string[];
	readonly importedBy: string[];
	readonly cycleWith: string[];
	/** Of `imports` and of `importedBy`, those the edge to which carries types alone. */
	readonly typeOnly: { readonly imports: string[]; readonly importedBy: string[] };
}

export function describeNode(graph: DependencyGraph, id: string): NodeDescription | undefined {
	const node = graph.nodes.find(candidate => candidate.id === id);
	if (!node) {
		return undefined;
	}
	const imports = graph.edges.filter(edge => edge.source === id).map(edge => edge.target).sort();
	const importedBy = graph.edges.filter(edge => edge.target === id).map(edge => edge.source).sort();
	const typeOnly = {
		imports: graph.edges.filter(edge => edge.typeOnly && edge.source === id).map(edge => edge.target).sort(),
		importedBy: graph.edges.filter(edge => edge.typeOnly && edge.target === id).map(edge => edge.source).sort(),
	};
	const cycle = findCycles({ nodes: graph.nodes, edges: graph.edges.filter(edge => !edge.typeOnly) }).find(members => members.includes(id));
	return {
		id,
		label: node.label,
		folder: node.folder,
		fanIn: importedBy.length,
		fanOut: imports.length,
		imports,
		importedBy,
		cycleWith: cycle ? cycle.filter(member => member !== id) : [],
		typeOnly,
	};
}
