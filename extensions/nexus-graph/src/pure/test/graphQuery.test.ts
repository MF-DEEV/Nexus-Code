/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { DependencyGraph } from '../graph';
import { buildGraphDigest, buildVocabulary, dependencies, dependents, matchNodes, parseLiteralQuery, resolveFilter } from '../graphQuery';

function graph(edges: [string, string][], extraNodes: string[] = []): DependencyGraph {
	const ids = new Set<string>(extraNodes);
	for (const [source, target] of edges) {
		ids.add(source);
		ids.add(target);
	}
	return {
		nodes: [...ids].map(id => ({
			id,
			label: id.split('/').pop()!,
			folder: id.includes('/') ? id.slice(0, id.indexOf('/')) : '.',
		})),
		edges: edges.map(([source, target]) => ({ source, target, kind: 'import' as const, specifier: `./${target}` })),
		truncated: false,
	};
}

// a -> b -> c -> d, plus an unrelated island
const CHAIN = graph([['src/a.ts', 'src/b.ts'], ['src/b.ts', 'src/c.ts'], ['src/c.ts', 'src/d.ts']], ['test/island.ts']);

suite('Nexus Graph - graph queries', () => {

	test('dependencies and dependents walk the requested number of hops and exclude the start', () => {
		assert.deepStrictEqual({
			depsDepth1: [...dependencies(CHAIN, ['src/a.ts'], 1)].sort(),
			depsDepth2: [...dependencies(CHAIN, ['src/a.ts'], 2)].sort(),
			dependentsDepth1: [...dependents(CHAIN, ['src/d.ts'], 1)].sort(),
			dependentsDepth2: [...dependents(CHAIN, ['src/d.ts'], 2)].sort(),
			depthZero: [...dependencies(CHAIN, ['src/a.ts'], 0)],
		}, {
			depsDepth1: ['src/b.ts'],
			depsDepth2: ['src/b.ts', 'src/c.ts'],
			dependentsDepth1: ['src/c.ts'],
			dependentsDepth2: ['src/b.ts', 'src/c.ts'],
			depthZero: [],
		});
	});

	test('depth is clamped and a cycle terminates', () => {
		const cyclic = graph([['a.ts', 'b.ts'], ['b.ts', 'c.ts'], ['c.ts', 'a.ts']]);

		assert.deepStrictEqual({
			hugeDepth: [...dependencies(cyclic, ['a.ts'], 99)].sort(),
			negativeDepth: [...dependencies(cyclic, ['a.ts'], -1)],
		}, {
			hugeDepth: ['b.ts', 'c.ts'],
			negativeDepth: [],
		});
	});

	test('terms match anywhere in the path, case-insensitively', () => {
		assert.deepStrictEqual({
			byFolder: [...matchNodes(CHAIN, ['src/'])].sort(),
			byBasename: [...matchNodes(CHAIN, ['island'])],
			mixedCase: [...matchNodes(CHAIN, ['SRC/A'])],
			noTerms: [...matchNodes(CHAIN, [])],
			blankTerm: [...matchNodes(CHAIN, ['   '])],
		}, {
			byFolder: ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'],
			byBasename: ['test/island.ts'],
			mixedCase: ['src/a.ts'],
			noTerms: [],
			blankTerm: [],
		});
	});

	test('a filter is refused rather than applied when it would be meaningless', () => {
		const wide = graph([['src/a.ts', 'src/b.ts'], ['src/c.ts', 'src/d.ts']], ['src/e.ts']);

		assert.deepStrictEqual({
			noTerms: resolveFilter(wide, { include: [], label: 'x' }).refused,
			blankTerms: resolveFilter(wide, { include: ['  ', ''], label: 'x' }).refused,
			nothingMatched: resolveFilter(wide, { include: ['nowhere'], label: 'x' }).refused,
			everything: resolveFilter(wide, { include: ['src/'], label: 'x' }).refused,
			reasonable: resolveFilter(wide, { include: ['a.ts'], label: 'x' }).refused,
		}, {
			noTerms: 'no-terms',
			blankTerms: 'no-terms',
			nothingMatched: 'no-matches',
			everything: 'over-match',
			reasonable: undefined,
		});
	});

	test('a term that matches nothing contributes nothing instead of failing the whole filter', () => {
		const resolved = resolveFilter(CHAIN, { include: ['island', 'this-file-does-not-exist'], label: 'x' });

		assert.deepStrictEqual([...resolved.ids], ['test/island.ts']);
	});

	test('expansion pulls in neighbours and exclusion beats inclusion', () => {
		assert.deepStrictEqual({
			expanded: [...resolveFilter(CHAIN, { include: ['src/a'], expand: { dependencies: 2 }, label: 'x' }).ids].sort(),
			excluded: [...resolveFilter(CHAIN, { include: ['src/a'], exclude: ['a.ts'], label: 'x' }).ids].sort(),
			expandedThenExcluded: [...resolveFilter(CHAIN, { include: ['src/a'], expand: { dependencies: 2 }, exclude: ['c.ts'], label: 'x' }).ids].sort(),
		}, {
			expanded: ['src/a.ts', 'src/b.ts', 'src/c.ts'],
			excluded: [],
			expandedThenExcluded: ['src/a.ts', 'src/b.ts'],
		});
	});

	test('exclude-only keeps everything else and is never treated as over-matching', () => {
		const resolved = resolveFilter(CHAIN, { include: [], exclude: ['island'], label: 'everything but the island' });

		assert.deepStrictEqual({
			ids: [...resolved.ids].sort(),
			refused: resolved.refused,
		}, {
			ids: ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'],
			refused: undefined,
		});
	});

	test('the literal grammar covers include, exclude, folder and the three expansions', () => {
		assert.deepStrictEqual({
			plain: parseLiteralQuery('auth'),
			excluded: parseLiteralQuery('auth -test'),
			folder: parseLiteralQuery('folder:src'),
			bothDirections: parseLiteralQuery('auth +2'),
			dependenciesOnly: parseLiteralQuery('auth >2'),
			dependentsOnly: parseLiteralQuery('auth <1'),
		}, {
			plain: { include: ['auth'], exclude: [], expand: { dependencies: 0, dependents: 0 }, label: 'auth' },
			excluded: { include: ['auth'], exclude: ['test'], expand: { dependencies: 0, dependents: 0 }, label: 'auth -test' },
			folder: { include: ['src/'], exclude: [], expand: { dependencies: 0, dependents: 0 }, label: 'folder:src' },
			bothDirections: { include: ['auth'], exclude: [], expand: { dependencies: 2, dependents: 2 }, label: 'auth +2' },
			dependenciesOnly: { include: ['auth'], exclude: [], expand: { dependencies: 2, dependents: 0 }, label: 'auth >2' },
			dependentsOnly: { include: ['auth'], exclude: [], expand: { dependencies: 0, dependents: 1 }, label: 'auth <1' },
		});
	});

	test('the literal grammar rejects input it cannot mean', () => {
		assert.deepStrictEqual({
			empty: parseLiteralQuery('   '),
			onlyADash: parseLiteralQuery('-'),
			garbageDepth: parseLiteralQuery('auth +abc'),
			emptyFolder: parseLiteralQuery('folder:'),
		}, {
			empty: undefined,
			onlyADash: undefined,
			garbageDepth: undefined,
			emptyFolder: undefined,
		});
	});

	test('vocabulary lists folders and basenames and honours its budget', () => {
		const vocabulary = buildVocabulary(CHAIN, 1000);
		const tiny = buildVocabulary(CHAIN, 20);

		assert.deepStrictEqual({
			hasFolders: vocabulary.includes('Folders: src, test'),
			hasBasenames: vocabulary.includes('a, b, c, d, island'),
			noExtensions: !vocabulary.includes('.ts'),
			budgeted: tiny.length <= 20,
		}, {
			hasFolders: true,
			hasBasenames: true,
			noExtensions: true,
			budgeted: true,
		});
	});

	test('the digest is deterministic, describes the focus file, and honours its budget', () => {
		const first = buildGraphDigest(CHAIN, 'src/b.ts', 1000);
		const second = buildGraphDigest(CHAIN, 'src/b.ts', 1000);

		assert.deepStrictEqual({
			deterministic: first === second,
			counts: first.startsWith('5 files, 3 dependencies'),
			imports: first.includes('Imports (1): src/c.ts'),
			importedBy: first.includes('Imported by (1): src/a.ts'),
			unknownFocusOmitted: !buildGraphDigest(CHAIN, 'nope.ts', 1000).includes('Focus:'),
			budgeted: buildGraphDigest(CHAIN, 'src/b.ts', 30).length <= 30,
		}, {
			deterministic: true,
			counts: true,
			imports: true,
			importedBy: true,
			unknownFocusOmitted: true,
			budgeted: true,
		});
	});
});
