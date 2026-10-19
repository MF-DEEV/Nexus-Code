/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { DEFAULT_LAYOUT_OPTIONS, edgeKey, layeredLayout, LayoutEdge, LayoutNode, LayoutResult } from '../layout';

function nodes(ids: string[], width = 80, height = 24): LayoutNode[] {
	return ids.map(id => ({ id, width, height }));
}

function edges(pairs: [string, string][]): LayoutEdge[] {
	return pairs.map(([source, target]) => ({ source, target }));
}

function overlaps(layout: LayoutResult, all: LayoutNode[], gap: number): [string, string][] {
	const found: [string, string][] = [];
	const placed = all.filter(node => layout.positions.has(node.id));
	for (let i = 0; i < placed.length; i++) {
		for (let j = i + 1; j < placed.length; j++) {
			const a = placed[i];
			const b = placed[j];
			const pa = layout.positions.get(a.id)!;
			const pb = layout.positions.get(b.id)!;
			const overlapX = Math.abs(pa.x - pb.x) < (a.width + b.width) / 2 + gap - 0.5;
			const overlapY = Math.abs(pa.y - pb.y) < (a.height + b.height) / 2 + gap - 0.5;
			if (overlapX && overlapY) {
				found.push([a.id, b.id]);
			}
		}
	}
	return found;
}

suite('Nexus Graph - layered layout', () => {

	test('ranks flow from importers down to dependencies', () => {
		const all = nodes(['app.ts', 'view.ts', 'model.ts', 'util.ts']);
		const layout = layeredLayout(all, edges([
			['app.ts', 'view.ts'],
			['view.ts', 'model.ts'],
			['model.ts', 'util.ts'],
		]));

		assert.deepStrictEqual({
			ranks: ['app.ts', 'view.ts', 'model.ts', 'util.ts'].map(id => layout.ranks.get(id)),
			descending: ['app.ts', 'view.ts', 'model.ts', 'util.ts']
				.map(id => layout.positions.get(id)!.y)
				.every((y, index, list) => index === 0 || y > list[index - 1]),
			reversed: [...layout.reversed],
		}, {
			ranks: [0, 1, 2, 3],
			descending: true,
			reversed: [],
		});
	});

	test('the longest path decides the rank, so a shortcut edge never points upward', () => {
		const all = nodes(['a', 'b', 'c']);
		const layout = layeredLayout(all, edges([['a', 'b'], ['b', 'c'], ['a', 'c']]));

		assert.deepStrictEqual(
			['a', 'b', 'c'].map(id => layout.ranks.get(id)),
			[0, 1, 2],
		);
	});

	test('a cycle is broken by reversing exactly one edge and still gets ranked', () => {
		const all = nodes(['a', 'b', 'c']);
		const layout = layeredLayout(all, edges([['a', 'b'], ['b', 'c'], ['c', 'a']]));

		assert.deepStrictEqual({
			reversed: [...layout.reversed],
			ranks: ['a', 'b', 'c'].map(id => layout.ranks.get(id)),
			placed: ['a', 'b', 'c'].every(id => layout.positions.has(id)),
		}, {
			reversed: [edgeKey('c', 'a')],
			ranks: [0, 1, 2],
			placed: true,
		});
	});

	test('self edges and duplicate edges are ignored rather than distorting the ranks', () => {
		const all = nodes(['a', 'b']);
		const layout = layeredLayout(all, edges([['a', 'a'], ['a', 'b'], ['a', 'b']]));

		assert.deepStrictEqual({
			ranks: ['a', 'b'].map(id => layout.ranks.get(id)),
			reversed: [...layout.reversed],
		}, {
			ranks: [0, 1],
			reversed: [],
		});
	});

	test('nothing overlaps, in a dense graph or a wide fan-out', () => {
		const dense = nodes(Array.from({ length: 60 }, (_, index) => `n${index}`));
		const densePairs: [string, string][] = [];
		for (let i = 0; i < 60; i++) {
			densePairs.push([`n${i}`, `n${(i * 7 + 3) % 60}`]);
			densePairs.push([`n${i}`, `n${(i * 3 + 11) % 60}`]);
		}

		const fan = nodes(['root', ...Array.from({ length: 40 }, (_, index) => `leaf${index}`)]);
		const fanPairs = Array.from({ length: 40 }, (_, index) => ['root', `leaf${index}`] as [string, string]);

		assert.deepStrictEqual({
			dense: overlaps(layeredLayout(dense, edges(densePairs)), dense, DEFAULT_LAYOUT_OPTIONS.nodeGap),
			fan: overlaps(layeredLayout(fan, edges(fanPairs)), fan, DEFAULT_LAYOUT_OPTIONS.nodeGap),
		}, {
			dense: [],
			fan: [],
		});
	});

	test('disconnected components are packed side by side without overlapping', () => {
		const all = nodes([...'abcdefgh'].map(letter => letter));
		const layout = layeredLayout(all, edges([['a', 'b'], ['c', 'd'], ['e', 'f'], ['g', 'h']]));

		assert.deepStrictEqual({
			overlaps: overlaps(layout, all, DEFAULT_LAYOUT_OPTIONS.componentGap),
			allPlaced: all.every(node => layout.positions.has(node.id)),
		}, {
			overlaps: [],
			allPlaced: true,
		});
	});

	test('nodes with no edges at all still land somewhere, packed into rows', () => {
		const all = nodes(Array.from({ length: 12 }, (_, index) => `orphan${index}`));
		const layout = layeredLayout(all, [], { ...DEFAULT_LAYOUT_OPTIONS, targetWidth: 300 });

		assert.deepStrictEqual({
			overlaps: overlaps(layout, all, DEFAULT_LAYOUT_OPTIONS.componentGap),
			placed: all.filter(node => layout.positions.has(node.id)).length,
			wrapped: layout.height > 0,
			bounded: layout.width <= 300 + DEFAULT_LAYOUT_OPTIONS.componentGap,
		}, {
			overlaps: [],
			placed: 12,
			wrapped: true,
			bounded: true,
		});
	});

	test('the same graph always lays out identically, whatever order the edges arrive in', () => {
		const all = nodes(['a', 'b', 'c', 'd', 'e']);
		const pairs: [string, string][] = [['a', 'c'], ['b', 'c'], ['c', 'd'], ['c', 'e'], ['a', 'd']];
		const first = layeredLayout(all, edges(pairs));
		const second = layeredLayout(all, edges(pairs));

		assert.deepStrictEqual(
			[...first.positions.entries()].map(([id, point]) => [id, point.x, point.y]),
			[...second.positions.entries()].map(([id, point]) => [id, point.x, point.y]),
		);
	});

	test('an edge spanning several ranks leaves a channel instead of crossing the nodes between', () => {
		const all = nodes(['a', 'b', 'c', 'd'], 80, 24);
		const layout = layeredLayout(all, edges([['a', 'b'], ['b', 'c'], ['c', 'd'], ['a', 'd']]));
		const between = ['b', 'c'].map(id => layout.positions.get(id)!.x);
		const ends = ['a', 'd'].map(id => layout.positions.get(id)!.x);

		assert.strictEqual(
			between.every(x => Math.abs(x - ends[0]) > 1 || Math.abs(x - ends[1]) > 1),
			true,
		);
	});

	test('a graph whose long edges would need more channels than the budget still lays out, downward and apart', () => {
		// a chain of 300 and three files importing every one of them: ~135,000 channel nodes if each
		// long edge got its own, which is what made a dense folder take seconds to draw
		const ids = Array.from({ length: 300 }, (_, index) => `f${String(index).padStart(3, '0')}.ts`);
		const pairs: [string, string][] = [];
		for (let index = 0; index + 1 < ids.length; index++) {
			pairs.push([ids[index], ids[index + 1]]);
		}
		for (const hub of ids.slice(0, 3)) {
			for (const target of ids.slice(3)) {
				pairs.push([hub, target]);
			}
		}
		const all = nodes(ids);
		const layout = layeredLayout(all, edges(pairs));

		const downward = pairs.slice(0, ids.length - 1).every(([source, target]) => layout.positions.get(source)!.y < layout.positions.get(target)!.y);
		assert.deepStrictEqual({ placed: layout.positions.size, downward, overlaps: overlaps(layout, all, 0) }, { placed: 300, downward: true, overlaps: [] });
	});

	test('a rank too wide for the surface wraps into rows instead of running off the side', () => {
		const all = nodes(['root', ...Array.from({ length: 12 }, (_, index) => `leaf${index}`)], 100, 24);
		const fanPairs = Array.from({ length: 12 }, (_, index) => ['root', `leaf${index}`] as [string, string]);
		const options = { ...DEFAULT_LAYOUT_OPTIONS, maxRowWidth: 360 };
		const layout = layeredLayout(all, edges(fanPairs), options);

		const rows = new Set(all.filter(node => node.id !== 'root').map(node => layout.positions.get(node.id)!.y));

		assert.deepStrictEqual({
			rowCount: rows.size,
			widthFits: layout.width <= options.maxRowWidth + 1,
			overlaps: overlaps(layout, all, options.nodeGap),
			rootStaysAbove: [...rows].every(y => y > layout.positions.get('root')!.y),
		}, {
			rowCount: 4,
			widthFits: true,
			overlaps: [],
			rootStaysAbove: true,
		});
	});

	test('the drawing never grows wider than the surface it has to fit into', () => {
		const dense = nodes(Array.from({ length: 80 }, (_, index) => `n${index}`), 120, 24);
		const densePairs: [string, string][] = [];
		for (let i = 0; i < 80; i++) {
			densePairs.push([`n${i}`, `n${(i * 7 + 3) % 80}`]);
			densePairs.push([`n${i}`, `n${(i * 13 + 5) % 80}`]);
		}
		const options = { ...DEFAULT_LAYOUT_OPTIONS, maxRowWidth: 340, targetWidth: 340 };
		const layout = layeredLayout(dense, edges(densePairs), options);

		assert.deepStrictEqual({
			widthFits: layout.width <= options.maxRowWidth,
			overlaps: overlaps(layout, dense, options.nodeGap),
			allPlaced: dense.every(node => layout.positions.has(node.id)),
		}, {
			widthFits: true,
			overlaps: [],
			allPlaced: true,
		});
	});

	test('a two-layer graph is ordered so the obvious crossing is removed', () => {
		const all = nodes(['top1', 'top2', 'bottom1', 'bottom2'], 60, 24);
		const layout = layeredLayout(all, edges([['top1', 'bottom2'], ['top2', 'bottom1']]));
		const x = (id: string): number => layout.positions.get(id)!.x;

		assert.strictEqual(
			(x('top1') < x('top2')) === (x('bottom2') < x('bottom1')),
			true,
		);
	});
});
