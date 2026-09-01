/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The arithmetic on the semantic side, which is smaller than it looks.
//
// There is no approximate nearest-neighbour structure here and that is a decision, not an omission.
// At the size this index is capped to - five thousand files, call it forty thousand chunks - a
// brute-force scan of one Float32Array is about ten million multiply-adds, which is single-digit
// milliseconds, and it is *exact*. An HNSW graph would add a build cost, a tuning surface, a
// serialisation format and a recall figure below one, in exchange for a speed-up nobody would
// notice. Roo Code ships Qdrant with m=64 and ef_construct=512 to search a corpus this size.
//
// Two pieces of arithmetic here are load-bearing and both were nearly got wrong.
//
// The first is that everything is normalised on the way in and on the way out, so cosine similarity
// is a dot product. Ollama documents that it returns unit vectors, and it very probably does, but
// the cost of not assuming it is one pass over a few hundred floats.
//
// The second is Matryoshka truncation. These models are trained so the first 256 of their 768
// dimensions carry most of the meaning, and keeping only those cuts the index to a third. But
// slicing a unit vector leaves a vector whose norm is below one *and different for every vector* -
// whatever energy sat in the discarded tail. A dot product between two such vectors then ranks by
// how much of each vector's energy happened to survive the cut, which is not similarity at all and
// is a silent, plausible-looking wrongness. So a truncation renormalises, always.

import { Scored } from './bm25';

/** A vector of unit length, whatever came in. A zero vector stays zero rather than becoming NaN. */
export function l2Normalise(vector: Float32Array): Float32Array {
	let sum = 0;
	for (let at = 0; at < vector.length; at++) {
		sum += vector[at] * vector[at];
	}
	if (sum === 0) {
		return vector;
	}
	const scale = 1 / Math.sqrt(sum);
	const out = new Float32Array(vector.length);
	for (let at = 0; at < vector.length; at++) {
		out[at] = vector[at] * scale;
	}
	return out;
}

/**
 * The first `dims` dimensions, renormalised.
 *
 * Only for a model whose profile says it was trained for this. Slicing one that was not throws away
 * two thirds of the meaning rather than two thirds of the redundancy.
 */
export function truncateMrl(vector: Float32Array, dims: number): Float32Array {
	if (dims >= vector.length) {
		return l2Normalise(vector);
	}
	return l2Normalise(vector.slice(0, dims));
}

/**
 * The `limit` rows of `all` closest to `query`, best first.
 *
 * `count` is how many rows are real: the store is written once at its final size and filled in as
 * the embedder gets through the workspace, so the tail is zeroes that must not be scored.
 */
export function cosineTop(all: Float32Array, dims: number, count: number, query: Float32Array, limit: number): Scored[] {
	if (dims <= 0 || count <= 0 || limit <= 0 || query.length < dims) {
		return [];
	}
	const rows = Math.min(count, Math.floor(all.length / dims));
	const best: Scored[] = [];
	let worst = -Infinity;

	for (let row = 0; row < rows; row++) {
		const base = row * dims;
		let dot = 0;
		for (let at = 0; at < dims; at++) {
			dot += all[base + at] * query[at];
		}
		// A row that has not been embedded yet is all zeroes and scores zero; so does a genuinely
		// orthogonal one. Neither is worth returning, and neither is a hit.
		if (dot <= 0) {
			continue;
		}
		if (best.length < limit) {
			best.push({ id: row, score: dot });
			if (best.length === limit) {
				best.sort((left, right) => right.score - left.score || left.id - right.id);
				worst = best[best.length - 1].score;
			}
		} else if (dot > worst) {
			best[best.length - 1] = { id: row, score: dot };
			best.sort((left, right) => right.score - left.score || left.id - right.id);
			worst = best[best.length - 1].score;
		}
	}

	return best.sort((left, right) => right.score - left.score || left.id - right.id);
}
