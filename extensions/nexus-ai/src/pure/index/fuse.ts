/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Putting two ranked lists together without pretending their scores are comparable.
//
// Reciprocal rank fusion: a document scores 1/(k + its rank) in every list it appears in, and those
// add up. It is the whole of the fusion, it has one constant, and the constant is 60 because that is
// what Cormack's paper found and what Tabby ships.
//
// The alternative - a weighted sum of the two scores - is the thing that cannot be made to work
// here. A BM25 score is unbounded and depends on the corpus; a cosine similarity is in [-1, 1] and
// its *useful* range depends on which embedding model somebody installed. Roo Code ships a relevance
// cutoff of 0.4 for nomic-embed-text and 0.15 for nomic-embed-code, and those two numbers are the
// same claim about relevance. Any fixed weighting or threshold across a user-swappable model is a
// bug waiting for somebody to change a setting. RRF reads only the ordering, which every model
// produces on the same scale, because it is not a scale.
//
// What RRF does not have is a way to say "nothing matched". A chunk ranked three thousandth by
// cosine still scores 1/3060, and with a small result set that is enough to be returned and read as
// an answer. So both lists are cut to a fixed depth before they are fused, and a hit has to have
// come from inside that depth to exist at all.

import { Scored } from './bm25';

export const RRF_K = 60;

/** How far down each list is still worth fusing. Past this, a rank is noise wearing a number. */
export const FUSION_DEPTH = 100;

/**
 * One ranked list's contribution, most relevant first. Ids only: the scores are deliberately not
 * read, since reading them is exactly the mistake this function exists to avoid.
 */
export type RankedList = readonly number[];

export function rrf(lists: readonly RankedList[], limit: number, depth = FUSION_DEPTH, k = RRF_K): Scored[] {
	const scores = new Map<number, number>();
	for (const list of lists) {
		const deep = Math.min(list.length, depth);
		for (let rank = 0; rank < deep; rank++) {
			const id = list[rank];
			scores.set(id, (scores.get(id) ?? 0) + 1 / (k + rank + 1));
		}
	}
	return [...scores]
		.map(([id, score]) => ({ id, score }))
		.sort((left, right) => right.score - left.score || left.id - right.id)
		.slice(0, Math.max(0, limit));
}

/** The ids of a scored list, in order - what `rrf` wants from a retriever. */
export function idsOf(scored: readonly Scored[]): number[] {
	return scored.map(one => one.id);
}
