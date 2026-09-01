/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { Hit, citationOf, describePassages, describeRung, languageOf, mergeHits } from '../retrieval';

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
