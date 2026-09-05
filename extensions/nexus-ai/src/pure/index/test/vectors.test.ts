/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { cosineTop, l2Normalise, truncateMrl } from '../vectors';

function norm(vector: Float32Array): number {
	let sum = 0;
	for (const value of vector) {
		sum += value * value;
	}
	return Number(Math.sqrt(sum).toFixed(6));
}

/** The obvious way, written out to compare against the scanning one. */
function naive(all: Float32Array, dims: number, count: number, query: Float32Array): { id: number; score: number }[] {
	const scored: { id: number; score: number }[] = [];
	for (let row = 0; row < count; row++) {
		let dot = 0;
		for (let at = 0; at < dims; at++) {
			dot += all[row * dims + at] * query[at];
		}
		if (dot > 0) {
			scored.push({ id: row, score: dot });
		}
	}
	return scored.sort((left, right) => right.score - left.score || left.id - right.id);
}

suite('index/vectors', () => {

	test('normalising makes a unit vector and leaves one alone', () => {
		const raw = Float32Array.from([3, 4, 0]);
		const once = l2Normalise(raw);
		assert.deepStrictEqual({
			length: norm(once),
			values: [...once].map(one => Number(one.toFixed(4))),
			idempotent: [...l2Normalise(once)].map(one => Number(one.toFixed(4))),
			zeroStaysZero: [...l2Normalise(new Float32Array(3))],
		}, {
			length: 1,
			values: [0.6, 0.8, 0],
			idempotent: [0.6, 0.8, 0],
			zeroStaysZero: [0, 0, 0],
		});
	});

	test('a truncated vector is renormalised, and the ranking changes because of it', () => {
		// Two unit vectors that agree on their first two dimensions and differ in how much of their
		// length they left behind there. Sliced without renormalising, the dot product measures how
		// much energy survived the cut rather than how similar the vectors are - and it puts them in
		// the wrong order.
		const query = l2Normalise(Float32Array.from([1, 0, 0, 0]));
		const nearer = l2Normalise(Float32Array.from([0.6, 0.2, 0.7, 0.4]));
		const farther = l2Normalise(Float32Array.from([0.9, 0.4, 0.1, 0.0]));

		const cut = (vector: Float32Array) => vector.slice(0, 2);
		const dot = (left: Float32Array, right: Float32Array) =>
			Number((left[0] * right[0] + left[1] * right[1]).toFixed(4));

		assert.deepStrictEqual({
			normsAfterTruncation: [norm(truncateMrl(nearer, 2)), norm(truncateMrl(farther, 2))],
			wrong: [dot(cut(nearer), cut(query)), dot(cut(farther), cut(query))],
			right: [
				dot(truncateMrl(nearer, 2), truncateMrl(query, 2)),
				dot(truncateMrl(farther, 2), truncateMrl(query, 2)),
			],
		}, {
			normsAfterTruncation: [1, 1],
			// Un-renormalised: the second looks much closer only because it kept more of its length.
			wrong: [0.5855, 0.9091],
			// Renormalised: they are equally close, which is the truth - both lean the same way in
			// the two dimensions that survived.
			right: [0.9487, 0.9138],
		});
	});

	test('asking for more dimensions than there are is just a normalisation', () => {
		const vector = Float32Array.from([3, 4]);
		assert.deepStrictEqual([...truncateMrl(vector, 8)].map(one => Number(one.toFixed(4))), [0.6, 0.8]);
	});

	test('the scan agrees with the obvious implementation', () => {
		const dims = 8;
		const rows = 50;
		const all = new Float32Array(dims * rows);
		let seed = 7;
		const next = () => {
			seed = (seed * 1103515245 + 12345) % 2147483648;
			return seed / 2147483648 - 0.5;
		};
		for (let row = 0; row < rows; row++) {
			const one = l2Normalise(Float32Array.from({ length: dims }, next));
			all.set(one, row * dims);
		}
		const query = l2Normalise(Float32Array.from({ length: dims }, next));

		const expected = naive(all, dims, rows, query).slice(0, 5)
			.map(one => ({ id: one.id, score: Number(one.score.toFixed(6)) }));
		const actual = cosineTop(all, dims, rows, query, 5)
			.map(one => ({ id: one.id, score: Number(one.score.toFixed(6)) }));
		assert.deepStrictEqual(actual, expected);
	});

	test('rows that have not been embedded yet are not results', () => {
		const dims = 4;
		const all = new Float32Array(dims * 4);
		all.set(l2Normalise(Float32Array.from([1, 0, 0, 0])), 0);
		all.set(l2Normalise(Float32Array.from([0.9, 0.1, 0, 0])), dims);
		// Rows 2 and 3 are still zeroes, waiting for the embedder to reach them.
		const query = l2Normalise(Float32Array.from([1, 0, 0, 0]));

		assert.deepStrictEqual({
			embeddedOnly: cosineTop(all, dims, 2, query, 10).map(one => one.id),
			// Even asked for all four, the untouched rows score zero and are not hits.
			everything: cosineTop(all, dims, 4, query, 10).map(one => one.id),
			nothingYet: cosineTop(all, dims, 0, query, 10),
		}, { embeddedOnly: [0, 1], everything: [0, 1], nothingYet: [] });
	});
});
