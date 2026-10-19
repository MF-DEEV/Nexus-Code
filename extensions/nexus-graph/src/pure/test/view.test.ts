/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { aggregateByFolder, availableGroupDepth, groupOf } from '../aggregate';
import { DependencyGraph } from '../graph';
import { assignFolderSlots, NEUTRAL_SLOT, tallyFolders } from '../palette';
import { buildViewModel, clampFocusDepth, clampGroupDepth, clearPlaces, DEFAULT_VIEW_REQUEST, describeNode, fitLabel, PLACES_VERSION, placesKey, readPlaces, suggestGroupDepth, ViewRequest, writePlace } from '../view';

function graph(pairs: [string, string][], extra: string[] = []): DependencyGraph {
	const ids = new Set<string>(extra);
	for (const [source, target] of pairs) {
		ids.add(source);
		ids.add(target);
	}
	return {
		nodes: [...ids].map(id => ({
			id,
			label: id.split('/').pop()!,
			folder: id.includes('/') ? id.slice(0, id.indexOf('/')) : '.',
		})),
		edges: pairs.map(([source, target]) => ({ source, target, kind: 'import' as const, specifier: `./${target}` })),
		truncated: false,
	};
}

const APP = graph([
	['src/main.tsx', 'src/components/Header.tsx'],
	['src/main.tsx', 'src/components/Footer.tsx'],
	['src/components/Header.tsx', 'src/lib/api.ts'],
	['src/components/Footer.tsx', 'src/lib/api.ts'],
	['src/lib/api.ts', 'src/lib/http.ts'],
	['test/api.test.ts', 'src/lib/api.ts'],
], ['tailwind.config.ts', 'postcss.config.js']);

function request(overrides: Partial<ViewRequest> = {}): ViewRequest {
	return { ...DEFAULT_VIEW_REQUEST, ...overrides };
}

suite('Nexus Graph - folder aggregation', () => {

	test('a path is grouped by as many leading directories as the depth asks for', () => {
		assert.deepStrictEqual([
			groupOf('src/components/Header.tsx', 1),
			groupOf('src/components/Header.tsx', 2),
			groupOf('src/components/Header.tsx', 3),
			groupOf('src/main.tsx', 2),
			groupOf('vite.config.ts', 1),
		], ['src', 'src/components', 'src/components', 'src', '.']);
	});

	test('module edges carry how many file dependencies they stand for, and internal ones stay internal', () => {
		const modules = aggregateByFolder(APP, 2);

		assert.deepStrictEqual({
			nodes: modules.nodes.map(node => [node.id, node.fileCount, node.internalEdges]),
			edges: modules.edges.map(edge => [edge.source, edge.target, edge.weight]),
		}, {
			nodes: [['.', 2, 0], ['src', 1, 0], ['src/components', 2, 0], ['src/lib', 2, 1], ['test', 1, 0]],
			edges: [
				['src', 'src/components', 2],
				['src/components', 'src/lib', 2],
				['test', 'src/lib', 1],
			],
		});
	});

	test('grouping deeper is only offered while it would actually split something', () => {
		assert.deepStrictEqual([
			availableGroupDepth(APP, 1),
			availableGroupDepth(APP, 2),
		], [true, false]);
	});
});

suite('Nexus Graph - folder palette', () => {

	test('the biggest folders take the numbered slots and the rest go neutral', () => {
		const slots = assignFolderSlots(tallyFolders([
			{ folder: 'src' }, { folder: 'src' }, { folder: 'src' },
			{ folder: 'test' }, { folder: 'test' },
			{ folder: 'docs' },
			{ folder: 'build' },
			{ folder: 'scripts' },
			{ folder: 'tools' },
		]));

		assert.deepStrictEqual(
			['src', 'test', 'build', 'docs', 'scripts', 'tools'].map(folder => slots.get(folder)),
			[0, 1, 2, 3, NEUTRAL_SLOT, NEUTRAL_SLOT],
		);
	});
});

suite('Nexus Graph - view model', () => {

	test('depths are clamped to what the view supports', () => {
		assert.deepStrictEqual({
			focus: [-1, 0, 1, 4, 9, Number.NaN].map(clampFocusDepth),
			group: [0, 1, 3, 7, Number.NaN].map(clampGroupDepth),
		}, {
			focus: [0, 0, 1, 4, 4, 0],
			group: [1, 1, 3, 3, 1],
		});
	});

	test('the suggested grouping is the shallowest that leaves enough connected folders to read', () => {
		const flat = graph([['a.ts', 'b.ts']]);
		const wide = graph([
			['app/a.ts', 'core/b.ts'], ['core/b.ts', 'util/c.ts'], ['util/c.ts', 'data/d.ts'], ['data/d.ts', 'io/e.ts'],
		]);

		assert.deepStrictEqual([
			suggestGroupDepth(APP),
			suggestGroupDepth(flat),
			suggestGroupDepth(wide),
		], [2, 1, 1]);
	});

	test('a label too wide for a node is cut with an ellipsis rather than wrapped', () => {
		assert.deepStrictEqual({
			short: fitLabel('api.ts', 11, 160),
			long: fitLabel('ExtremelyLongComponentNameThatWillNeverFit.tsx', 11, 100),
		}, {
			short: 'api.ts',
			long: 'ExtremelyLongC…',
		});
	});

	test('files mode lays out every connected file and parks the unconnected ones', () => {
		const model = buildViewModel(APP, request());

		assert.deepStrictEqual({
			nodes: model.nodes.length,
			detached: model.detached.map(node => node.id),
			stats: model.stats,
			everyNodePlaced: model.nodes.every(node => Number.isFinite(node.x) && Number.isFinite(node.y)),
			sized: model.nodes.every(node => node.width > 0 && node.height > 0),
		}, {
			nodes: 6,
			detached: ['postcss.config.js', 'tailwind.config.ts'],
			stats: {
				totalFiles: 8,
				totalDeps: 6,
				shownNodes: 6,
				shownEdges: 6,
				cycleCount: 0,
				detachedCount: 2,
				matchCount: 0,
			},
			everyNodePlaced: true,
			sized: true,
		});
	});

	test('showing detached files puts them back on the canvas', () => {
		const model = buildViewModel(APP, request({ showDetached: true }));

		assert.deepStrictEqual({
			detached: model.detached,
			shown: model.stats.shownNodes,
		}, {
			detached: [],
			shown: 8,
		});
	});

	test('a graph made only of unconnected files still draws them all', () => {
		const model = buildViewModel(graph([], ['a.ts', 'b.ts', 'c.ts']), request());

		assert.deepStrictEqual({
			shown: model.stats.shownNodes,
			detached: model.detached.length,
		}, {
			shown: 3,
			detached: 0,
		});
	});

	test('importers sit above what they import', () => {
		const model = buildViewModel(APP, request());
		const y = (id: string): number => model.nodes.find(node => node.id === id)!.y;

		assert.strictEqual(
			y('src/main.tsx') < y('src/components/Header.tsx') && y('src/components/Header.tsx') < y('src/lib/api.ts') && y('src/lib/api.ts') < y('src/lib/http.ts'),
			true,
		);
	});

	test('modules mode collapses the graph to folders and weights the edges', () => {
		const model = buildViewModel(APP, request({ mode: 'modules', groupDepth: 2 }));

		assert.deepStrictEqual({
			nodes: model.nodes.map(node => [node.id, node.fileCount]).sort(),
			edges: model.edges.map(edge => [edge.source, edge.target, edge.weight]).sort(),
			detached: model.detached.map(node => node.id),
			canGroupDeeper: model.canGroupDeeper,
		}, {
			nodes: [['src', 1], ['src/components', 2], ['src/lib', 2], ['test', 1]],
			edges: [['src', 'src/components', 2], ['src/components', 'src/lib', 2], ['test', 'src/lib', 1]],
			detached: ['.'],
			canGroupDeeper: false,
		});
	});

	test('focusing narrows the view to a neighbourhood, and deeper focus widens it again', () => {
		const shallow = buildViewModel(APP, request({ focusId: 'src/lib/api.ts', focusDepth: 1 }));
		const deeper = buildViewModel(APP, request({ focusId: 'src/lib/api.ts', focusDepth: 2 }));

		assert.deepStrictEqual({
			shallow: shallow.nodes.map(node => node.id).sort(),
			deeper: deeper.nodes.map(node => node.id).sort(),
			focusFlagged: shallow.nodes.filter(node => node.isFocus).map(node => node.id),
		}, {
			shallow: ['src/components/Footer.tsx', 'src/components/Header.tsx', 'src/lib/api.ts', 'src/lib/http.ts', 'test/api.test.ts'],
			deeper: ['src/components/Footer.tsx', 'src/components/Header.tsx', 'src/lib/api.ts', 'src/lib/http.ts', 'src/main.tsx', 'test/api.test.ts'],
			focusFlagged: ['src/lib/api.ts'],
		});
	});

	test('focusing on a file in modules mode focuses the folder that holds it', () => {
		const model = buildViewModel(APP, request({ mode: 'modules', groupDepth: 2, focusId: 'src/lib/api.ts', focusDepth: 1 }));

		assert.deepStrictEqual({
			focusId: model.focusId,
			nodes: model.nodes.map(node => node.id).sort(),
		}, {
			focusId: 'src/lib',
			nodes: ['src/components', 'src/lib', 'test'],
		});
	});

	test('a focus on a file that is not in the graph is dropped instead of emptying the view', () => {
		const model = buildViewModel(APP, request({ focusId: 'nowhere/gone.ts', focusDepth: 1 }));

		assert.deepStrictEqual({
			focusId: model.focusId,
			shown: model.stats.shownNodes,
		}, {
			focusId: undefined,
			shown: 6,
		});
	});

	test('scoping shows the folder file by file and collapses everything outside into module chips', () => {
		const model = buildViewModel(APP, request({ scope: 'src/components' }));

		assert.deepStrictEqual({
			nodes: model.nodes.map(node => [node.id, node.kind, node.external]).sort(),
			edges: model.edges.map(edge => [edge.source, edge.target, edge.weight]).sort(),
			scope: model.scope,
		}, {
			nodes: [
				['src', 'module', true],
				['src/components/Footer.tsx', 'file', false],
				['src/components/Header.tsx', 'file', false],
				['src/lib', 'module', true],
			].sort(),
			edges: [
				['src', 'src/components/Footer.tsx', 1],
				['src', 'src/components/Header.tsx', 1],
				['src/components/Footer.tsx', 'src/lib', 1],
				['src/components/Header.tsx', 'src/lib', 1],
			].sort(),
			scope: 'src/components',
		});
	});

	test('an outside module chip carries how many files it stands for', () => {
		const model = buildViewModel(APP, request({ scope: 'src/components' }));

		assert.deepStrictEqual(
			model.nodes.filter(node => node.kind === 'module').map(node => [node.id, node.fileCount]).sort(),
			[['src', 1], ['src/lib', 2]],
		);
	});

	test('a scope naming no files is dropped rather than emptying the view', () => {
		const model = buildViewModel(APP, request({ scope: 'src/nowhere' }));

		assert.deepStrictEqual({
			scope: model.scope,
			shown: model.stats.shownNodes,
		}, {
			scope: undefined,
			shown: 6,
		});
	});

	test('a scope only applies to files mode, where drilling in means something', () => {
		const model = buildViewModel(APP, request({ mode: 'modules', groupDepth: 2, scope: 'src/components' }));

		assert.deepStrictEqual({
			scope: model.scope,
			external: model.nodes.filter(node => node.external).length,
		}, {
			scope: undefined,
			external: 0,
		});
	});

	test('search marks matches without hiding anything, and counts them', () => {
		const model = buildViewModel(APP, request({ search: 'api' }));

		assert.deepStrictEqual({
			matched: model.nodes.filter(node => node.matched).map(node => node.id).sort(),
			count: model.stats.matchCount,
			shown: model.stats.shownNodes,
		}, {
			matched: ['src/lib/api.ts', 'test/api.test.ts'],
			count: 2,
			shown: 6,
		});
	});

	test('a cycle is marked on both the nodes and the edges that close it', () => {
		const model = buildViewModel(graph([['a.ts', 'b.ts'], ['b.ts', 'a.ts'], ['a.ts', 'c.ts']]), request());

		assert.deepStrictEqual({
			cycles: model.cycles,
			cycleNodes: model.nodes.filter(node => node.inCycle).map(node => node.id).sort(),
			cycleEdges: model.edges.filter(edge => edge.inCycle).map(edge => [edge.source, edge.target]).sort(),
			backward: model.edges.filter(edge => edge.backward).map(edge => [edge.source, edge.target]),
		}, {
			cycles: [['a.ts', 'b.ts']],
			cycleNodes: ['a.ts', 'b.ts'],
			cycleEdges: [['a.ts', 'b.ts'], ['b.ts', 'a.ts']],
			backward: [['b.ts', 'a.ts']],
		});
	});

	test('the legend ranks coloured folders first and keeps the neutral remainder', () => {
		const model = buildViewModel(APP, request());

		assert.deepStrictEqual(
			model.legend.map(entry => [entry.folder, entry.slot, entry.count]),
			[['src', 0, 5], ['.', 1, 2], ['test', 2, 1]],
		);
	});

	test('fan-in drives the node tier, so a widely imported file is drawn larger', () => {
		const hub = graph(Array.from({ length: 9 }, (_, index) => [`caller${index}.ts`, 'hub.ts'] as [string, string]));
		const model = buildViewModel(hub, request());

		assert.deepStrictEqual({
			hub: model.nodes.find(node => node.id === 'hub.ts')!.tier,
			caller: model.nodes.find(node => node.id === 'caller0.ts')!.tier,
		}, {
			hub: 2,
			caller: 0,
		});
	});

	test('describing a node reports both directions and the cycle it sits in', () => {
		const cyclic = graph([['a.ts', 'b.ts'], ['b.ts', 'a.ts'], ['a.ts', 'c.ts'], ['d.ts', 'a.ts']]);

		assert.deepStrictEqual(describeNode(cyclic, 'a.ts'), {
			id: 'a.ts',
			label: 'a.ts',
			folder: '.',
			fanIn: 2,
			fanOut: 2,
			imports: ['b.ts', 'c.ts'],
			importedBy: ['b.ts', 'd.ts'],
			cycleWith: ['b.ts'],
			typeOnly: { imports: [], importedBy: [] },
		});
	});

	test('imports of types alone are marked, and a cycle made of them is no cycle', () => {
		const typed: DependencyGraph = {
			...graph([['a.ts', 'b.ts'], ['b.ts', 'a.ts'], ['b.ts', 'c.ts']]),
			edges: [
				{ source: 'a.ts', target: 'b.ts', kind: 'import', specifier: './b' },
				{ source: 'b.ts', target: 'a.ts', kind: 'import', specifier: './a', typeOnly: true },
				{ source: 'b.ts', target: 'c.ts', kind: 'import', specifier: './c', typeOnly: true },
			],
		};
		const model = buildViewModel(typed, request());

		assert.deepStrictEqual({
			edges: model.edges.map(edge => `${edge.source} -> ${edge.target}${edge.typeOnly ? ' (types)' : ''}`),
			cycles: model.cycles,
			describedCycle: describeNode(typed, 'b.ts')?.cycleWith,
			describedTypes: describeNode(typed, 'b.ts')?.typeOnly,
		}, {
			edges: ['a.ts -> b.ts', 'b.ts -> a.ts (types)', 'b.ts -> c.ts (types)'],
			cycles: [],
			describedCycle: [],
			describedTypes: { imports: ['a.ts', 'c.ts'], importedBy: [] },
		});
	});

	test('more files than are drawn at once go up to folders, and say how many there were', () => {
		const model = buildViewModel(APP, request({ maxDrawn: 4 }));

		assert.deepStrictEqual({
			mode: model.mode,
			nodes: model.nodes.map(node => node.id).sort(),
			overflow: model.overflow,
		}, {
			mode: 'modules',
			nodes: ['src', 'test'],
			overflow: { files: 6, limit: 4, collapsed: undefined },
		});
	});

	test('a folder of too many files keeps its own files and draws each subfolder as one box', () => {
		const model = buildViewModel(APP, request({ scope: 'src', maxDrawn: 3 }));

		assert.deepStrictEqual({
			mode: model.mode,
			nodes: model.nodes.map(node => `${node.id}${node.kind === 'module' ? ` (${node.fileCount}${node.external ? ', outside' : ''})` : ''}`).sort(),
			edges: model.edges.map(edge => `${edge.source} -> ${edge.target}`).sort(),
			overflow: model.overflow,
		}, {
			mode: 'files',
			nodes: ['src/components (2)', 'src/lib (2)', 'src/main.tsx', 'test (1, outside)'],
			edges: ['src/components -> src/lib', 'src/main.tsx -> src/components', 'test -> src/lib'],
			overflow: { files: 5, limit: 3, collapsed: 'src' },
		});
	});

	test('a focused view is not taken up to folders, since focus is already the way to narrow it', () => {
		const model = buildViewModel(APP, request({ maxDrawn: 2, focusId: 'src/lib/http.ts', focusDepth: 1 }));
		assert.deepStrictEqual({ mode: model.mode, overflow: model.overflow }, { mode: 'files', overflow: undefined });
	});

	test('moved nodes are remembered per view, and a stale stamp is ignored rather than half applied', () => {
		const key = placesKey({ mode: 'files', groupDepth: 2, scope: 'src/lib' });
		const other = placesKey({ mode: 'modules', groupDepth: 2 });
		const stored = writePlace(writePlace(undefined, key, 'src/lib/api.ts', { x: 10.4, y: 20.6 }), other, 'src', { x: 5, y: 5 });

		assert.deepStrictEqual({
			key,
			other,
			kept: readPlaces(stored, key),
			otherView: readPlaces(stored, other),
			unknownView: readPlaces(stored, 'files:0:'),
			stale: readPlaces({ [key]: { version: PLACES_VERSION + 1, positions: { 'src/lib/api.ts': { x: 1, y: 2 } } } }, key),
			cleared: readPlaces(clearPlaces(stored, key), key),
			clearingLeavesOthers: readPlaces(clearPlaces(stored, key), other),
		}, {
			key: 'files:0:src/lib',
			other: 'modules:2:',
			kept: { 'src/lib/api.ts': { x: 10, y: 21 } },
			otherView: { src: { x: 5, y: 5 } },
			unknownView: {},
			stale: {},
			cleared: {},
			clearingLeavesOthers: { src: { x: 5, y: 5 } },
		});
	});

	test('a position that is not a real point is dropped instead of moving a node to nowhere', () => {
		const key = placesKey({ mode: 'files', groupDepth: 1 });
		const corrupt = { [key]: { version: PLACES_VERSION, positions: { good: { x: 1, y: 2 }, bad: { x: Number.NaN, y: 0 } } } };

		assert.deepStrictEqual(readPlaces(corrupt, key), { good: { x: 1, y: 2 } });
	});

	test('describing a file the graph does not have returns nothing', () => {
		assert.strictEqual(describeNode(APP, 'src/missing.ts'), undefined);
	});

	test('a folder of too many files with no subfolders to fold draws them all, and claims no folding', () => {
		const model = buildViewModel(APP, request({ scope: 'src/components', maxDrawn: 1 }));
		assert.deepStrictEqual({ mode: model.mode, overflow: model.overflow, files: model.nodes.filter(node => node.kind === 'file').length }, { mode: 'files', overflow: undefined, files: 2 });
	});
});
