/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { Bm25Doc, FIELD_B, FIELD_WEIGHT, K1, buildBm25, parseBm25, searchBm25, serializeBm25 } from '../bm25';
import { tokenizeCode, tokenizePath } from '../tokenize';

function round(value: number, places = 6): number {
	return Number(value.toFixed(places));
}

/**
 * The formula, written out again with no shared code but the constants.
 *
 * The point of this is not to check the arithmetic - it is the same arithmetic - but to check
 * everything around it: the packing of three frequencies into one word, the posting offsets, the
 * per-field lengths, and the term ordering. Those are where an inverted index actually goes wrong,
 * and they are invisible to an assertion about which document came first.
 */
function reference(docs: readonly Bm25Doc[], query: string): { id: number; score: number }[] {
	const fields = docs.map(doc => [tokenizePath(doc.path), tokenizeCode(doc.symbol), tokenizeCode(doc.content)]);
	const averages = [0, 1, 2].map(field => {
		const total = fields.reduce((sum, one) => sum + one[field].length, 0);
		return total > 0 ? total / docs.length : 1;
	});

	const scored: { id: number; score: number }[] = [];
	for (let id = 0; id < docs.length; id++) {
		let score = 0;
		for (const term of new Set(tokenizeCode(query))) {
			const df = fields.filter(one => one.some(field => field.includes(term))).length;
			if (df === 0) {
				continue;
			}
			let combined = 0;
			for (let field = 0; field < 3; field++) {
				const tf = fields[id][field].filter(one => one === term).length;
				if (tf === 0) {
					continue;
				}
				const normalised = 1 - FIELD_B[field] + FIELD_B[field] * fields[id][field].length / averages[field];
				combined += FIELD_WEIGHT[field] * tf / normalised;
			}
			if (combined > 0) {
				score += Math.log(1 + (docs.length - df + 0.5) / (df + 0.5)) * combined / (K1 + combined);
			}
		}
		if (score > 0) {
			scored.push({ id, score: round(score, 10) });
		}
	}
	return scored.sort((left, right) => right.score - left.score || left.id - right.id);
}

const CORPUS: Bm25Doc[] = [
	{ path: 'src/inlineCompletionProvider.ts', symbol: 'debounce', content: 'const timer = setTimeout(ask, debounceMs);' },
	{ path: 'src/pure/fim.ts', symbol: 'buildFimPrompt', content: 'return { prefix, suffix, marker };' },
	{ path: 'src/cloudConnections.ts', symbol: 'storeKey', content: 'await context.secrets.store(name, key);' },
	{ path: 'docs/notes.md', symbol: 'Timing', content: 'the debounce is measured at 250 milliseconds and the timer is a setTimeout' },
];

suite('index/bm25', () => {

	test('two documents, one term, worked out by hand', () => {
		// tokenizePath drops the one-letter stem, so both paths are exactly ['ts'] and their lengths
		// cancel. avg(symbol) = 1, avg(content) = 1.5, N = 2, df = 2, idf = ln(1.2).
		//
		//   first:  symbol 4 * 1 / (0.5 + 0.5 * 1/1)     = 4
		//           content 1 * 1 / (0.25 + 0.75 * 1/1.5) = 1.333333
		//           combined 5.333333, saturated 5.333333 / 6.533333 = 0.816327
		//   second: content 1 * 2 / (0.25 + 0.75 * 2/1.5) = 1.6
		//           combined 1.6, saturated 1.6 / 2.8 = 0.571429
		//
		// So one hit in the name beats two in the body, which is the whole reason the field weights
		// are there.
		const index = buildBm25([
			{ path: 'a.ts', symbol: 'foo', content: 'foo' },
			{ path: 'b.ts', symbol: 'bar', content: 'foo foo' },
		]);
		assert.deepStrictEqual(searchBm25(index, 'foo', 10).map(one => ({ id: one.id, score: round(one.score) })), [
			{ id: 0, score: 0.148834 },
			{ id: 1, score: 0.104184 },
		]);
	});

	test('the index agrees with the formula written out separately', () => {
		const index = buildBm25(CORPUS);
		const asked: Record<string, unknown> = {};
		for (const query of ['debounce', 'where is the debounce handled', 'fim prompt', 'secrets', 'nothing here at all']) {
			asked[query] = {
				index: searchBm25(index, query, 10).map(one => ({ id: one.id, score: round(one.score, 10) })),
				reference: reference(CORPUS, query),
			};
		}
		for (const [query, both] of Object.entries(asked)) {
			const { index: fromIndex, reference: fromFormula } = both as Record<string, unknown>;
			assert.deepStrictEqual({ query, fromIndex }, { query, fromIndex: fromFormula });
		}
	});

	test('a word in the path outranks the same word in a body', () => {
		const index = buildBm25([
			{ path: 'src/checkout.ts', symbol: 'run', content: 'the total is computed here' },
			{ path: 'src/other.ts', symbol: 'run', content: 'checkout happens somewhere else entirely' },
		]);
		assert.deepStrictEqual(searchBm25(index, 'checkout', 10).map(one => one.id), [0, 1]);
	});

	test('the same word in twice as much text counts for less', () => {
		const index = buildBm25([
			{ path: 'a.ts', symbol: '', content: 'alpha beta gamma' },
			{ path: 'b.ts', symbol: '', content: 'alpha beta gamma delta epsilon zeta eta theta' },
		]);
		const scores = searchBm25(index, 'alpha', 10);
		assert.deepStrictEqual({ order: scores.map(one => one.id), shorterWins: scores[0].score > scores[1].score }, {
			order: [0, 1], shorterWins: true,
		});
	});

	test('a long body does not dilute a match on the name', () => {
		// Each field keeps its own average length, so the second document being enormous cannot make
		// its own symbol match look like a needle in a haystack.
		const index = buildBm25([
			{ path: 'a.ts', symbol: 'unrelated', content: `parser ${'filler '.repeat(200)}` },
			{ path: 'b.ts', symbol: 'parser', content: 'x '.repeat(400) },
		]);
		assert.deepStrictEqual(searchBm25(index, 'parser', 10).map(one => one.id), [1, 0]);
	});

	test('a word nobody wrote finds nothing, and neither does an empty corpus', () => {
		assert.deepStrictEqual({
			missing: searchBm25(buildBm25(CORPUS), 'kubernetes', 10),
			empty: searchBm25(buildBm25([]), 'debounce', 10),
			noLimit: searchBm25(buildBm25(CORPUS), 'debounce', 0),
		}, { missing: [], empty: [], noLimit: [] });
	});

	test('an index survives a round trip through bytes unchanged', () => {
		const index = buildBm25(CORPUS);
		const parsed = parseBm25(serializeBm25(index));
		assert.ok(parsed, 'the bytes it just wrote should read back');
		assert.deepStrictEqual({
			documents: parsed.documents,
			terms: parsed.terms.size,
			postings: parsed.postingDoc.length,
			lengths: [...parsed.lengths],
			averages: [...parsed.averages],
			answers: searchBm25(parsed, 'where is the debounce handled', 10),
		}, {
			documents: index.documents,
			terms: index.terms.size,
			postings: index.postingDoc.length,
			lengths: [...index.lengths],
			averages: [...index.averages],
			answers: searchBm25(index, 'where is the debounce handled', 10),
		});
	});

	test('bytes that are not an index, or are only half of one, are refused', () => {
		const bytes = serializeBm25(buildBm25(CORPUS));
		const wrongMagic = Uint8Array.from(bytes);
		wrongMagic[0] = 0;
		const wrongVersion = Uint8Array.from(bytes);
		wrongVersion[4] = 99;

		assert.deepStrictEqual({
			empty: parseBm25(new Uint8Array(0)),
			short: parseBm25(bytes.subarray(0, 20)),
			truncated: parseBm25(bytes.subarray(0, bytes.length - 8)),
			magic: parseBm25(wrongMagic),
			version: parseBm25(wrongVersion),
			// An offset view is the ordinary shape of a buffer read off disk, and it must still work.
			offset: parseBm25(new Uint8Array(bytes))?.documents,
		}, {
			empty: undefined, short: undefined, truncated: undefined,
			magic: undefined, version: undefined, offset: 4,
		});
	});
});
