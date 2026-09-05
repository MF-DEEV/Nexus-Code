/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The record of what is on disk, and the only thing allowed to decide that it can be trusted.
//
// An index is four files that have to agree with each other: a list of chunks, a wall of floats, an
// inverted index, and this. They are written by a process that can be killed at any moment - a
// window closed mid-flush, a machine put to sleep - so the interesting question is never "is this
// index correct" but "is this index *provably* the one those chunks belong to".
//
// The rule, which the drawing code in this product already follows for remembered node positions
// under its PLACES_VERSION stamp: a mismatch drops everything and rebuilds. Never a partial trust,
// never a repair, never "the vectors are the wrong width so let us use the lexical half and hope".
// A row misaligned by one is an index that answers confidently and wrongly, forever, and nothing on
// screen would ever say so.
//
// Atomicity comes from writing each file beside itself and renaming, with this file renamed last:
// until the manifest names them, the other three are anonymous bytes nobody will read. That is why
// there is a `vectorsSha256` but it is allowed to be empty. Hashing a hundred and twenty megabytes
// costs a quarter of a second, which is nothing once but real when the embedder is flushing its
// progress every few thousand chunks - so during a build the field is left empty, meaning "unsealed,
// resume me", and it is filled in on the last flush.

import { ChunkKind } from './chunk';

/** Bumped when the shape of these files changes. An older index is deleted, not migrated. */
export const INDEX_VERSION = 1;

/** A chunk as it survives to disk: coordinates and a name, never the text. */
export interface StoredChunk {
	readonly path: string;
	readonly symbol: string;
	readonly kind: ChunkKind;
	readonly startLine: number;
	readonly endLine: number;
}

export interface FileRecord {
	/** Of the file's bytes. What decides whether it has to be read again. */
	readonly sha: string;
	/** Where this file's chunks begin, and how many it has. */
	readonly first: number;
	readonly count: number;
}

export interface Manifest {
	readonly indexVersion: number;
	readonly chunkerVersion: number;
	readonly embedModel: string;
	/** Zero until something has been embedded, which is the ordinary state of a lexical-only index. */
	readonly dims: number;
	readonly chunkCount: number;
	/** How many leading rows of the vector file are real. The rest are zeroes waiting their turn. */
	readonly embedded: number;
	/** Empty while a build is in flight. Filled on the final flush, and then checked on load. */
	readonly vectorsSha256: string;
	/** Which folders this index is of. A workspace opened differently is a different index. */
	readonly folders: readonly string[];
	readonly files: Readonly<Record<string, FileRecord>>;
}

export interface ManifestExpectation {
	readonly chunkCount: number;
	readonly vectorBytes: number;
	readonly embedModel: string;
	readonly chunkerVersion: number;
	readonly folders: readonly string[];
	/** The hash actually computed over `vectors.bin`, where the caller bothered to compute one. */
	readonly vectorsSha256?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function whole(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/**
 * The manifest, or nothing.
 *
 * Nothing is returned for every disagreement, and the caller's only correct response to nothing is
 * to delete the four files. There is deliberately no reason string on the return: a caller that can
 * see *why* it failed is a caller that will eventually be tempted to keep going anyway.
 */
export function validateManifest(raw: unknown, expect: ManifestExpectation): Manifest | undefined {
	if (!isRecord(raw)) {
		return undefined;
	}
	if (raw['indexVersion'] !== INDEX_VERSION || raw['chunkerVersion'] !== expect.chunkerVersion) {
		return undefined;
	}
	if (raw['embedModel'] !== expect.embedModel) {
		return undefined;
	}

	const dims = whole(raw['dims']);
	const chunkCount = whole(raw['chunkCount']);
	const embedded = whole(raw['embedded']);
	if (dims === undefined || chunkCount === undefined || embedded === undefined) {
		return undefined;
	}
	if (chunkCount !== expect.chunkCount || embedded > chunkCount) {
		return undefined;
	}
	// The wall of floats has to be exactly as wide and as tall as it claims. This is the check that
	// catches a half-written file, and the one that makes a row index mean something.
	if (expect.vectorBytes !== chunkCount * dims * 4) {
		return undefined;
	}
	if (dims === 0 && embedded !== 0) {
		return undefined;
	}

	const folders = raw['folders'];
	if (!Array.isArray(folders) || folders.length !== expect.folders.length
		|| folders.some((one, at) => one !== expect.folders[at])) {
		return undefined;
	}

	const sha = raw['vectorsSha256'];
	if (typeof sha !== 'string') {
		return undefined;
	}
	if (sha !== '' && expect.vectorsSha256 !== undefined && sha !== expect.vectorsSha256) {
		return undefined;
	}

	const files = raw['files'];
	if (!isRecord(files)) {
		return undefined;
	}
	const checked: Record<string, FileRecord> = Object.create(null);
	for (const [path, record] of Object.entries(files)) {
		if (!isRecord(record) || typeof record['sha'] !== 'string' || record['sha'] === '') {
			return undefined;
		}
		const first = whole(record['first']);
		const count = whole(record['count']);
		if (first === undefined || count === undefined || first + count > chunkCount) {
			return undefined;
		}
		checked[path] = { sha: record['sha'], first, count };
	}

	return {
		indexVersion: INDEX_VERSION,
		chunkerVersion: expect.chunkerVersion,
		embedModel: expect.embedModel,
		dims,
		chunkCount,
		embedded,
		vectorsSha256: sha,
		folders: [...expect.folders],
		files: checked,
	};
}

/** The chunk list, or nothing. Same rule: one bad row and the whole file is untrusted. */
export function validateChunks(raw: unknown): StoredChunk[] | undefined {
	if (!Array.isArray(raw)) {
		return undefined;
	}
	const chunks: StoredChunk[] = [];
	for (const one of raw) {
		if (!isRecord(one)) {
			return undefined;
		}
		const startLine = whole(one['startLine']);
		const endLine = whole(one['endLine']);
		if (typeof one['path'] !== 'string' || typeof one['symbol'] !== 'string'
			|| typeof one['kind'] !== 'string' || startLine === undefined || endLine === undefined
			|| startLine < 1 || endLine < startLine) {
			return undefined;
		}
		chunks.push({ path: one['path'], symbol: one['symbol'], kind: one['kind'] as ChunkKind, startLine, endLine });
	}
	return chunks;
}
