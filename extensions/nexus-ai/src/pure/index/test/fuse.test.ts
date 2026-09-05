/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { FUSION_DEPTH, RRF_K, idsOf, rrf } from '../fuse';

function round(value: number): number {
	return Number(value.toFixed(9));
}

suite('index/fuse', () => {

	test('a document scores one over sixty plus its rank, in every list it is in', () => {
		// 7 is first in one list and third in the other; 3 is second in both.
		const fused = rrf([[7, 3, 9], [4, 3, 7]], 10).map(one => ({ id: one.id, score: round(one.score) }));
		assert.deepStrictEqual(fused, [
			// First-and-third beats second-and-second, by a hair: 1/61 + 1/63 against 2/62.
			{ id: 7, score: round(1 / 61 + 1 / 63) },
			{ id: 3, score: round(1 / 62 + 1 / 62) },
			{ id: 4, score: round(1 / 61) },
			{ id: 9, score: round(1 / 63) },
		]);
	});

	test('appearing in both lists beats being first in one', () => {
		// The document ranked second and second everywhere beats the one ranked first only once.
		assert.deepStrictEqual(idsOf(rrf([[1, 2], [3, 2]], 3)), [2, 1, 3]);
	});

	test('one list on its own is passed through in order, and no list is nothing', () => {
		assert.deepStrictEqual({
			only: idsOf(rrf([[5, 6, 7]], 10)),
			none: rrf([], 10),
			empties: rrf([[], []], 10),
			noRoom: rrf([[1, 2, 3]], 0),
		}, { only: [5, 6, 7], none: [], empties: [], noRoom: [] });
	});

	test('a tie is broken by the lower id, so the same question answers the same way twice', () => {
		assert.deepStrictEqual(idsOf(rrf([[9, 4], [4, 9]], 10)), [4, 9]);
	});

	test('a result too far down either list does not exist', () => {
		// The thing ranked three thousandth by one retriever still has a rank, and therefore a
		// score, and without a depth limit it is returned and read as an answer.
		const deep = Array.from({ length: FUSION_DEPTH + 50 }, (_, at) => at);
		const fused = idsOf(rrf([deep, []], 500));
		assert.deepStrictEqual({
			returned: fused.length,
			lastKept: fused[fused.length - 1],
			beyondDepth: fused.includes(FUSION_DEPTH),
		}, { returned: FUSION_DEPTH, lastKept: FUSION_DEPTH - 1, beyondDepth: false });
	});

	test('the constant is the one the literature and the shipped systems agree on', () => {
		assert.deepStrictEqual({ RRF_K, FUSION_DEPTH }, { RRF_K: 60, FUSION_DEPTH: 100 });
	});
});
