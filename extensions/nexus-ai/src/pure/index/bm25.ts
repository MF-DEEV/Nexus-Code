/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The half of the search that needs no model at all.
//
// This is BM25F - fielded BM25 - and the F is the whole point. A chunk is three things at once: the
// path it sits at, the name of the thing it is, and the code itself. A query word appearing in the
// path is a far stronger signal than the same word appearing once in a body, and every system that
// does this seriously says so: Continue weights the path ten times the content inside its FTS5
// index, Sourcegraph shipped BM25F by name after dropping embeddings, and Roo Code indexes each
// path segment separately so a directory can be matched on its own.
//
// Fielded means one saturation over a weighted sum of per-field frequencies, not three separate
// BM25 scores added together. The difference matters: summing three scores lets a word occurring
// once in each field beat a word occurring five times in the body, because each sum saturates on its
// own. Here the frequencies are combined first and saturate once, which is the behaviour the
// formula was derived for.
//
//   tf~(t,d) = SUM_f  w_f * tf(t,d,f) / (1 - b_f + b_f * len_f(d) / avglen_f)
//   score    = SUM_t  idf(t) * tf~ / (K1 + tf~)
//
// K1 and b_content are Robertson's TREC defaults. b_path is much lower because length normalisation
// is punishing a document for being long, and a path is never long - normalising it hard would
// penalise a deeply nested file for its depth, which has nothing to do with relevance.
//
// The index is typed arrays rather than a Map of Maps, and that is not premature. A Map entry in V8
// costs on the order of a hundred bytes; four million postings held that way is most of a gigabyte
// inside the extension host. The same four million postings as two typed arrays are thirty-two
// megabytes, and they serialise to disk without a conversion step.

import { tokenizeCode, tokenizePath } from './tokenize';

/** How much each field counts, and how hard its length is normalised. */
export const FIELD_WEIGHT: readonly number[] = [8, 4, 1];
export const FIELD_B: readonly number[] = [0.4, 0.5, 0.75];
export const K1 = 1.2;

const PATH = 0;
const SYMBOL = 1;
const CONTENT = 2;
const FIELDS = 3;

/** Ten bits a field, so a term appearing more than a thousand times in one chunk stops counting. */
const TF_MAX = 1023;

/** What the lexical side of the index is asked to remember about one chunk. */
export interface Bm25Doc {
	readonly path: string;
	readonly symbol: string;
	readonly content: string;
}

export interface Bm25Index {
	readonly documents: number;
	/** term -> its id, which is its position in `start`. */
	readonly terms: ReadonlyMap<string, number>;
	/** Where each term's postings begin. Length is `terms.size + 1`. */
	readonly start: Int32Array;
	readonly postingDoc: Int32Array;
	/** Three ten-bit field frequencies packed into one word, path highest. */
	readonly postingTf: Uint32Array;
	/** Three field lengths per document, in document order. */
	readonly lengths: Uint32Array;
	/** Mean length of each field across the corpus. Never zero: an empty field reads as one. */
	readonly averages: Float64Array;
}

export interface Scored {
	readonly id: number;
	readonly score: number;
}

function pack(path: number, symbol: number, content: number): number {
	return (((Math.min(path, TF_MAX) << 20) | (Math.min(symbol, TF_MAX) << 10) | Math.min(content, TF_MAX)) >>> 0);
}

/** The empty index, which answers every query with nothing rather than with an error. */
export function emptyBm25(): Bm25Index {
	return {
		documents: 0,
		terms: new Map(),
		start: new Int32Array(1),
		postingDoc: new Int32Array(0),
		postingTf: new Uint32Array(0),
		lengths: new Uint32Array(0),
		averages: Float64Array.from([1, 1, 1]),
	};
}

/**
 * Build the inverted index over a whole corpus.
 *
 * Terms are laid out in sorted order so that the same corpus always serialises to the same bytes -
 * which is what lets a test compare two builds, and what makes the file's checksum mean something.
 */
export function buildBm25(docs: readonly Bm25Doc[]): Bm25Index {
	if (docs.length === 0) {
		return emptyBm25();
	}

	const lengths = new Uint32Array(docs.length * FIELDS);
	// term -> a flat run of (document, packed frequencies) pairs.
	const gathered = new Map<string, number[]>();
	const counts = new Map<string, number[]>();

	for (let doc = 0; doc < docs.length; doc++) {
		counts.clear();
		const fields = [tokenizePath(docs[doc].path), tokenizeCode(docs[doc].symbol), tokenizeCode(docs[doc].content)];
		for (let field = 0; field < FIELDS; field++) {
			lengths[doc * FIELDS + field] = fields[field].length;
			for (const token of fields[field]) {
				let count = counts.get(token);
				if (!count) {
					count = [0, 0, 0];
					counts.set(token, count);
				}
				count[field]++;
			}
		}
		for (const [term, count] of counts) {
			let run = gathered.get(term);
			if (!run) {
				run = [];
				gathered.set(term, run);
			}
			run.push(doc, pack(count[PATH], count[SYMBOL], count[CONTENT]));
		}
	}

	const sorted = [...gathered.keys()].sort();
	const terms = new Map<string, number>();
	const start = new Int32Array(sorted.length + 1);
	let postings = 0;
	for (let id = 0; id < sorted.length; id++) {
		terms.set(sorted[id], id);
		start[id] = postings;
		postings += gathered.get(sorted[id])!.length / 2;
	}
	start[sorted.length] = postings;

	const postingDoc = new Int32Array(postings);
	const postingTf = new Uint32Array(postings);
	let at = 0;
	for (const term of sorted) {
		const run = gathered.get(term)!;
		for (let index = 0; index < run.length; index += 2) {
			postingDoc[at] = run[index];
			postingTf[at] = run[index + 1];
			at++;
		}
	}

	const averages = new Float64Array(FIELDS);
	for (let field = 0; field < FIELDS; field++) {
		let total = 0;
		for (let doc = 0; doc < docs.length; doc++) {
			total += lengths[doc * FIELDS + field];
		}
		// A corpus where nothing has a symbol name would otherwise divide by zero, and the whole
		// field contributes nothing anyway, so one is as good an answer as any.
		averages[field] = total > 0 ? total / docs.length : 1;
	}

	return { documents: docs.length, terms, start, postingDoc, postingTf, lengths, averages };
}

/** Every distinct word of a question, in the same vocabulary the corpus was built with. */
export function queryTerms(query: string): string[] {
	return [...new Set(tokenizeCode(query))];
}

/**
 * The best `limit` chunks for a question, highest first.
 *
 * Ties break on the lower id, so the same corpus and the same question always answer in the same
 * order - a search that reshuffles its own ties looks broken from the outside.
 */
export function searchBm25(index: Bm25Index, query: string, limit: number): Scored[] {
	if (index.documents === 0 || limit <= 0) {
		return [];
	}

	const scores = new Map<number, number>();
	for (const term of queryTerms(query)) {
		const id = index.terms.get(term);
		if (id === undefined) {
			continue;
		}
		const from = index.start[id];
		const to = index.start[id + 1];
		const df = to - from;
		const idf = Math.log(1 + (index.documents - df + 0.5) / (df + 0.5));

		for (let at = from; at < to; at++) {
			const doc = index.postingDoc[at];
			const packed = index.postingTf[at];
			let combined = 0;
			for (let field = 0; field < FIELDS; field++) {
				const tf = (packed >>> ((FIELDS - 1 - field) * 10)) & TF_MAX;
				if (tf === 0) {
					continue;
				}
				const length = index.lengths[doc * FIELDS + field];
				const normalised = 1 - FIELD_B[field] + FIELD_B[field] * (length / index.averages[field]);
				combined += FIELD_WEIGHT[field] * tf / normalised;
			}
			if (combined > 0) {
				scores.set(doc, (scores.get(doc) ?? 0) + idf * combined / (K1 + combined));
			}
		}
	}

	return [...scores]
		.map(([id, score]) => ({ id, score }))
		.sort((left, right) => right.score - left.score || left.id - right.id)
		.slice(0, limit);
}

// --- On disk ------------------------------------------------------------------------------------
//
// The lexical index is written out rather than rebuilt on every window, because rebuilding it means
// reading and tokenising the whole workspace again - a hundred and thirty megabytes here - and the
// first question of a session is not the moment for that. Sections are padded to eight bytes so the
// typed arrays can be views straight onto the loaded buffer with no copy.

const MAGIC = 0x3142584e; // 'NXB1', little-endian
const FORMAT = 1;
const HEADER = 48;

function aligned(offset: number): number {
	return (offset + 7) & ~7;
}

export function serializeBm25(index: Bm25Index): Uint8Array {
	const sorted = [...index.terms.entries()].sort((left, right) => left[1] - right[1]).map(([term]) => term);
	const encoder = new TextEncoder();
	const encoded = sorted.map(term => encoder.encode(term));
	const blobBytes = encoded.reduce((total, one) => total + one.length, 0);

	const lengthsAt = aligned(HEADER);
	const startAt = aligned(lengthsAt + index.lengths.length * 4);
	const docAt = aligned(startAt + index.start.length * 4);
	const tfAt = aligned(docAt + index.postingDoc.length * 4);
	const offsetsAt = aligned(tfAt + index.postingTf.length * 4);
	const blobAt = aligned(offsetsAt + (sorted.length + 1) * 4);
	const total = aligned(blobAt + blobBytes);

	const bytes = new Uint8Array(total);
	const view = new DataView(bytes.buffer);
	view.setUint32(0, MAGIC, true);
	view.setUint32(4, FORMAT, true);
	view.setUint32(8, index.documents, true);
	view.setUint32(12, sorted.length, true);
	view.setUint32(16, index.postingDoc.length, true);
	view.setUint32(20, blobBytes, true);
	for (let field = 0; field < FIELDS; field++) {
		view.setFloat64(24 + field * 8, index.averages[field], true);
	}

	new Uint32Array(bytes.buffer, lengthsAt, index.lengths.length).set(index.lengths);
	new Int32Array(bytes.buffer, startAt, index.start.length).set(index.start);
	new Int32Array(bytes.buffer, docAt, index.postingDoc.length).set(index.postingDoc);
	new Uint32Array(bytes.buffer, tfAt, index.postingTf.length).set(index.postingTf);

	const offsets = new Uint32Array(bytes.buffer, offsetsAt, sorted.length + 1);
	let at = 0;
	for (let id = 0; id < encoded.length; id++) {
		offsets[id] = at;
		bytes.set(encoded[id], blobAt + at);
		at += encoded[id].length;
	}
	offsets[sorted.length] = at;

	return bytes;
}

/**
 * Read an index back, or say it could not be read.
 *
 * Every length in the header is checked against the bytes actually present, because a file half
 * written by a window that was killed is the ordinary failure here, and it is one that must end in
 * a rebuild rather than in a search that quietly answers from a truncated posting list.
 */
export function parseBm25(input: Uint8Array): Bm25Index | undefined {
	if (input.byteLength < HEADER) {
		return undefined;
	}
	// A Buffer handed over by the file system may sit at any offset inside a pooled allocation, and
	// a typed-array view needs its own alignment. Copying is the price of not being able to tell.
	const bytes = input.byteOffset % 8 === 0 ? input : new Uint8Array(input);
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (view.getUint32(0, true) !== MAGIC || view.getUint32(4, true) !== FORMAT) {
		return undefined;
	}

	const documents = view.getUint32(8, true);
	const termCount = view.getUint32(12, true);
	const postings = view.getUint32(16, true);
	const blobBytes = view.getUint32(20, true);
	const averages = new Float64Array(FIELDS);
	for (let field = 0; field < FIELDS; field++) {
		averages[field] = view.getFloat64(24 + field * 8, true);
		if (!(averages[field] > 0)) {
			return undefined;
		}
	}

	const lengthsAt = aligned(HEADER);
	const startAt = aligned(lengthsAt + documents * FIELDS * 4);
	const docAt = aligned(startAt + (termCount + 1) * 4);
	const tfAt = aligned(docAt + postings * 4);
	const offsetsAt = aligned(tfAt + postings * 4);
	const blobAt = aligned(offsetsAt + (termCount + 1) * 4);
	if (blobAt + blobBytes > bytes.byteLength) {
		return undefined;
	}

	const base = bytes.byteOffset;
	const lengths = new Uint32Array(bytes.buffer.slice(base + lengthsAt, base + lengthsAt + documents * FIELDS * 4));
	const start = new Int32Array(bytes.buffer.slice(base + startAt, base + startAt + (termCount + 1) * 4));
	const postingDoc = new Int32Array(bytes.buffer.slice(base + docAt, base + docAt + postings * 4));
	const postingTf = new Uint32Array(bytes.buffer.slice(base + tfAt, base + tfAt + postings * 4));
	const offsets = new Uint32Array(bytes.buffer.slice(base + offsetsAt, base + offsetsAt + (termCount + 1) * 4));

	if (start.length > 0 && start[termCount] !== postings) {
		return undefined;
	}
	if (offsets.length > 0 && offsets[termCount] !== blobBytes) {
		return undefined;
	}

	const decoder = new TextDecoder();
	const terms = new Map<string, number>();
	for (let id = 0; id < termCount; id++) {
		terms.set(decoder.decode(bytes.subarray(blobAt + offsets[id], blobAt + offsets[id + 1])), id);
	}

	return { documents, terms, start, postingDoc, postingTf, lengths, averages };
}
