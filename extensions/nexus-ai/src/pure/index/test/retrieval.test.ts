/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { Hit, Passage, citationOf, describePassages, describeRung, describeSearchResult, languageOf, mergeHits, withinPath } from '../retrieval';

function hit(path: string, startLine: number, endLine: number, symbol = 'thing'): Hit {
	return { path, symbol, startLine, endLine };
}

suite('index/retrieval', () => {

	test('pieces of one neighbourhood become one passage, in the order they arrived', () => {
		// Chunking cuts a long function into pieces, so a question about it matches three of them.
		// Quoted separately they are three rows that are really one place, with the gaps missing.
		assert.deepStrictEqual(mergeHits([
			hit('src/a.ts', 40, 60),
			hit('src/b.ts', 10, 20),
			hit('src/a.ts', 62, 80),
			hit('src/a.ts', 200, 210),
		]).map(citationOf), [
			'src/a.ts:40-80',
			'src/b.ts:10-20',
			'src/a.ts:200-210',
		]);
	});

	test('the gap that counts as one neighbourhood is exactly the gap', () => {
		assert.deepStrictEqual({
			touching: mergeHits([hit('a.ts', 1, 10), hit('a.ts', 11, 20)]).length,
			withinTheGap: mergeHits([hit('a.ts', 1, 10), hit('a.ts', 18, 20)]).length,
			pastTheGap: mergeHits([hit('a.ts', 1, 10), hit('a.ts', 19, 20)]).length,
			overlapping: mergeHits([hit('a.ts', 1, 10), hit('a.ts', 5, 8)]).map(citationOf),
			otherFile: mergeHits([hit('a.ts', 1, 10), hit('b.ts', 11, 20)]).length,
		}, { touching: 1, withinTheGap: 1, pastTheGap: 2, overlapping: ['a.ts:1-10'], otherFile: 2 });
	});

	test('a citation is the one format used everywhere', () => {
		assert.deepStrictEqual({
			range: citationOf(hit('src/a.ts', 12, 40)),
			single: citationOf(hit('src/a.ts', 12, 12)),
		}, { range: 'src/a.ts:12-40', single: 'src/a.ts:12' });
	});

	test('a passage is fenced in its own language and labelled with where it came from', () => {
		const block = describePassages([{ hit: hit('src/fim.ts', 10, 11, 'buildFimPrompt'), text: 'const a = 1;' }], 1000);
		assert.deepStrictEqual(block.split('\n'), [
			'Passages found by searching this workspace, most relevant first. Cite anything you use as path:line.',
			'',
			'src/fim.ts:10-11  buildFimPrompt',
			'```typescript',
			'const a = 1;',
			'```',
		]);
	});

	test('a budget drops passages rather than the whole block', () => {
		// The assembler upstream drops a part whole when it does not fit, so one oversized block
		// would vanish and the reader would be told only that the search did not fit.
		const passages = Array.from({ length: 6 }, (_, at) => ({
			hit: hit('src/a.ts', at * 100, at * 100 + 5),
			text: 'x'.repeat(200),
		}));
		const block = describePassages(passages, 800);
		assert.deepStrictEqual({
			kept: (block.match(/```typescript/g) ?? []).length,
			withinBudget: block.length <= 800,
			nothingAtAll: describePassages([], 800),
		}, { kept: 2, withinBudget: true, nothingAtAll: '' });
	});

	test('where nothing matched literally, it says so rather than answering', () => {
		const block = describePassages([{ hit: hit('a.ts', 1, 2), text: 'x' }], 1000, false);
		assert.deepStrictEqual(block.split('\n')[0],
			'No passage matched the words of the question literally; these are the nearest by meaning. Say so if none of them answers it.');
	});

	// `@docs` hands passages over from installed packages under a heading of its own, and a guess at
	// meaning must still say it is a guess - that is the case where a model most needs telling.
	test('passages that are not the workspace\'s say what they are, and still say when they are only near', () => {
		const one = [{ hit: hit('zod/README.md', 1, 2), text: 'x' }];
		assert.deepStrictEqual([
			describePassages(one, 1000, true, 'From the docs.').split('\n')[0],
			describePassages(one, 1000, false, 'From the docs.').split('\n')[0],
		], [
			'From the docs.',
			'From the docs. No passage matched the words of the question literally; these are the nearest by meaning. Say so if none of them answers it.',
		]);
	});

	test('the reader is told which search they got', () => {
		assert.deepStrictEqual({
			full: describeRung('hybrid', 400, 400),
			building: describeRung('hybrid', 120, 400),
			lexical: describeRung('lexical', 400, 400),
			lexicalBuilding: describeRung('lexical', 120, 400),
			none: describeRung('none', 0, 0),
		}, {
			full: 'words and meaning',
			building: 'words and meaning, indexing 120/400',
			lexical: 'words only',
			lexicalBuilding: 'words only, indexing 120/400',
			none: 'not indexed',
		});
	});

	test('a fence knows its language, or says nothing rather than guessing', () => {
		assert.deepStrictEqual({
			ts: languageOf('a/b.ts'), py: languageOf('a.py'), md: languageOf('README.md'),
			unknown: languageOf('a.zzz'), none: languageOf('Makefile'),
		}, { ts: 'typescript', py: 'python', md: 'markdown', unknown: '', none: '' });
	});
});

suite('index/retrieval - what the agent is told when it searches', () => {

	function passage(path: string, startLine = 1, endLine = 2): Passage {
		return { hit: { path, symbol: 'thing', startLine, endLine }, text: 'const a = 1;' };
	}

	const asked = { query: 'where are expired sessions cleaned up?', budget: 8000 };

	// The rule the rest of the tools run on: a tool never returns nothing. An empty body reads to a
	// model as a fact about the workspace - "there is no such code" - and inventing a fact is the
	// failure this whole design is arranged around. Here it would be wrong twice, because an index
	// that has not been built yet has not looked.
	test('the three ways of finding nothing are three different answers, each naming what to do next', () => {
		const said = {
			notIndexed: describeSearchResult({ ...asked, passages: [], rung: 'none', literal: false }),
			nothingMatched: describeSearchResult({ ...asked, passages: [], rung: 'hybrid', literal: false }),
			wrongFolder: describeSearchResult({ ...asked, passages: [], rung: 'hybrid', literal: false, path: 'src/auth' }),
		};
		assert.deepStrictEqual({
			allDifferent: new Set(Object.values(said)).size,
			// Every one of them names the tool to reach for instead. A miss that only says "no" is a
			// step spent, and a small model spends the next one asking the same thing again.
			eachNamesTheWayOut: Object.values(said).every(one => one.includes('search_files')),
			notIndexedSaysSo: said.notIndexed.includes('not indexed yet'),
			// The folder is blamed once, not twice, and widening is offered.
			wrongFolderOffersToWiden: said.wrongFolder.includes('without a path'),
			folderNamedOnce: said.wrongFolder.split('src/auth').length - 1,
		}, {
			allDifferent: 3,
			eachNamesTheWayOut: true,
			notIndexedSaysSo: true,
			wrongFolderOffersToWiden: true,
			folderNamedOnce: 1,
		});
	});

	// Where the caveat sits is the whole of whether it works. A model reads a long result from the
	// top and acts on the first thing that looks like an answer, so a warning printed under twelve
	// passages is a warning nothing ever acts on.
	test('a search that ran on words alone says so above the passages, not below them', () => {
		const body = describeSearchResult({ ...asked, passages: [passage('src/a.ts')], rung: 'lexical', literal: true });
		assert.deepStrictEqual({
			saidAtAll: body.includes('only indexed by its words'),
			saidBeforeTheFirstPassage: body.indexOf('only indexed by its words') < body.indexOf('src/a.ts:1-2'),
			// And a full index says nothing at all: a caveat on every result is one nobody reads.
			silentWhenWhole: describeSearchResult({ ...asked, passages: [passage('src/a.ts')], rung: 'hybrid', literal: true })
				.includes('only indexed by its words'),
		}, { saidAtAll: true, saidBeforeTheFirstPassage: true, silentWhenWhole: false });
	});

	// Reciprocal rank fusion has no way to say "no" - the three-thousandth result still has a rank -
	// so passages nothing matched literally are labelled as guesses at meaning rather than handed
	// over as answers.
	test('passages nothing matched literally are offered as the nearest, not as the answer', () => {
		const body = describeSearchResult({ ...asked, passages: [passage('src/a.ts')], rung: 'hybrid', literal: false });
		assert.deepStrictEqual({
			hedged: body.startsWith('No passage matched the words'),
			tellsItToSayWhenNoneFit: body.includes('Say so if none of them answers'),
		}, { hedged: true, tellsItToSayWhenNoneFit: true });
	});

	// Cut at a passage, never mid-line. A result trimmed by character count ends inside a function
	// with an unclosed fence, and what a model does with an unclosed fence is quote it.
	test('a result too large for one step stops at a passage boundary and says it stopped', () => {
		const many = [0, 1, 2, 3, 4, 5].map(at => passage(`src/f${at}.ts`));
		const body = describeSearchResult({ ...asked, passages: many, rung: 'hybrid', literal: true, budget: 420 });
		assert.deepStrictEqual({
			fences: (body.match(/```/g) ?? []).length % 2,
			saysItStopped: body.includes('stopped here'),
			fewerThanAsked: (body.match(/^src\/f\d\.ts:/gm) ?? []).length < many.length,
		}, { fences: 0, saysItStopped: true, fewerThanAsked: true });
	});

	// The first passage can be the one that does not fit: `mergeHits` folds neighbouring hits
	// together across an eight-line gap, so one of them can span far more than a chunk. Stopping at
	// it returned a heading, an apology and no code whatever, while everything behind it would have
	// fitted - which is the failure `describePassages` avoided by skipping rather than stopping.
	test('one passage too large for the budget does not take the ones behind it with it', () => {
		const big = { hit: { path: 'src/big.ts', symbol: 'big', startLine: 1, endLine: 9 }, text: 'y'.repeat(900) };
		const body = describeSearchResult({
			...asked, rung: 'hybrid', literal: true, budget: 520,
			passages: [big, passage('src/a.ts'), passage('src/b.ts')],
		});
		assert.deepStrictEqual({
			keptTheOnesThatFit: (body.match(/^src\/[ab]\.ts:/gm) ?? []).length,
			droppedTheOversizedOne: !body.includes('src/big.ts'),
			saidSo: body.includes('stopped here'),
			// And the sentence that says it stopped is inside the budget it is explaining, which it
			// was not while it was appended after the last measurement.
			withinBudget: body.length <= 520,
		}, { keptTheOnesThatFit: 2, droppedTheOversizedOne: true, saidSo: true, withinBudget: true });
	});

	// `list_files` prints the workspace root as `.`, so a model has been shown that spelling by a
	// sibling tool - and read as a folder name it matched nothing, which the search then reported as
	// the whole workspace holding no such code.
	test('a scope that names the workspace root is the whole workspace, not an empty folder', () => {
		const hits = [hit('src/a.ts', 1, 2), hit('lib/b.ts', 1, 2)];
		assert.deepStrictEqual({
			dot: withinPath(hits, '.').length,
			slash: withinPath(hits, '/').length,
			dotSlash: withinPath(hits, './').length,
			// And a leading slash on a real folder still names that folder.
			leadingSlash: withinPath(hits, '/src').map(one => one.path),
		}, { dot: 2, slash: 2, dotSlash: 2, leadingSlash: ['src/a.ts'] });
	});

	// A folder, not a string prefix. `src/auth` taking in `src/authority.ts` would answer a search
	// the reader deliberately narrowed with a file they excluded, and say nothing about it.
	test('narrowing to a folder is a folder, not a prefix of the path', () => {
		const hits = [
			hit('src/auth/session.ts', 1, 2),
			hit('src/authority.ts', 1, 2),
			hit('src/auth', 1, 2),
			hit('test/src/auth/other.ts', 1, 2),
		];
		assert.deepStrictEqual({
			folder: withinPath(hits, 'src/auth').map(one => one.path),
			trailingSlash: withinPath(hits, 'src/auth/').map(one => one.path),
			noScope: withinPath(hits, '').length,
		}, {
			folder: ['src/auth/session.ts', 'src/auth'],
			trailingSlash: ['src/auth/session.ts', 'src/auth'],
			noScope: 4,
		});
	});
});
