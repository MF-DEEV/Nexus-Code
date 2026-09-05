/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What a chunk is, how big it may be, and the fallback that cuts anything.
//
// This module exists to have no imports. The dispatcher needs the TypeScript chunker and the
// TypeScript chunker needs the limits and the fallback, and when those two were one file each
// requiring the other, the cycle did exactly what a require cycle does: `MAX_BLOCK_CHARS` read at
// module-evaluation time from a half-built module came back undefined, the oversize threshold became
// NaN, and `size <= NaN` is false - so every single declaration in every file took the "too big to
// keep whole" path and came apart into its members. Nothing threw and nothing logged; the index was
// simply made of the wrong pieces. Keeping the shared vocabulary in a leaf module is what makes that
// unrepeatable rather than something to remember.

/**
 * Bumped whenever a change here would produce different pieces for the same file. The manifest
 * carries it, and an index built by an older chunker is dropped rather than mixed with a newer one.
 */
export const CHUNKER_VERSION = 1;

/** As big as a piece is allowed to get before it is cut again. */
export const MAX_BLOCK_CHARS = 1000;
/** Below this a piece is not worth standing alone, and a split that would leave one is moved. */
export const MIN_BLOCK_CHARS = 50;
/** A tail shorter than this is pulled back into the piece before it rather than left orphaned. */
export const MIN_REMAINDER_CHARS = 200;
/** A syntactic piece may run this far over the limit before it is cut - cutting has its own cost. */
export const OVERSIZE_TOLERANCE = 1.15;

export type ChunkKind = 'function' | 'class' | 'heading' | 'lines';

export interface Chunk {
	/** What this piece is called: a declaration's name, a heading, or the file it came from. */
	readonly symbol: string;
	readonly kind: ChunkKind;
	/** One-based and inclusive, so it prints as `path:start-end` without arithmetic. */
	readonly startLine: number;
	readonly endLine: number;
	readonly text: string;
}

/**
 * Splits on either line ending, so a CRLF file and an LF file give the same line numbers.
 *
 * A consequence worth knowing, because it looks like a bug the first time it is measured: a chunk's
 * text is rejoined with `\n`, so on Windows the text the index was built from is not byte-identical
 * to the text the editor returns for the same line range. Driving a real window over sixteen files,
 * four of fifteen sampled passages differed - in nothing but their line endings. That is fine and is
 * the reason nothing anywhere compares the two: what the model is shown is always read from the file
 * at answer time, and the stored text exists only to rebuild the word index without reading the
 * workspace again.
 */
export function linesOf(text: string): string[] {
	return text.split(/\r?\n/);
}

/** What a piece with no name of its own is called: the file's, without its directories. */
export function fileSymbol(path: string): string {
	return path.split(/[\\/]/).pop() ?? path;
}

/**
 * Line windows, with the split moved rather than left where it lands.
 *
 * The plain version of this cuts every `MAX_BLOCK_CHARS` and periodically leaves a two-line orphan
 * at the end of a run - a piece too small to mean anything and a row in the results that wastes
 * somebody's attention. So where the tail would come out under `MIN_REMAINDER_CHARS` the split walks
 * backwards looking for a place where both halves are worth having, and gives up only if there is
 * no such place.
 *
 * `firstLine` is the one-based line number of `lines[0]` within the file, so a caller windowing the
 * body of one function still gets line numbers that point at the file.
 */
export function chunkLines(symbol: string, lines: readonly string[], firstLine: number, maxChars = MAX_BLOCK_CHARS): Chunk[] {
	const chunks: Chunk[] = [];
	const width = (at: number) => lines[at].length + 1;
	let at = 0;

	while (at < lines.length) {
		// A single line longer than the limit - a minified bundle, a base64 blob - is sliced. It is
		// the one case where a piece is not a whole number of lines, and leaving it whole would hand
		// a megabyte to the embedder. Every slice keeps the line it came from, so a hit still reads
		// back as real text.
		if (width(at) > maxChars) {
			const line = lines[at];
			for (let offset = 0; offset < line.length; offset += maxChars) {
				chunks.push({
					symbol,
					kind: 'lines',
					startLine: firstLine + at,
					endLine: firstLine + at,
					text: line.slice(offset, offset + maxChars),
				});
			}
			at++;
			continue;
		}

		let take = 0;
		let size = 0;
		while (at + take < lines.length && (take === 0 || size + width(at + take) <= maxChars)) {
			size += width(at + take);
			take++;
		}

		let rest = 0;
		for (let after = at + take; after < lines.length; after++) {
			rest += width(after);
		}
		if (rest > 0 && rest < MIN_REMAINDER_CHARS && take > 1) {
			for (let back = take - 1; back >= 1; back--) {
				let head = 0;
				for (let line = at; line < at + back; line++) {
					head += width(line);
				}
				if (head >= MIN_BLOCK_CHARS && size - head + rest >= MIN_REMAINDER_CHARS) {
					take = back;
					break;
				}
			}
		}

		const body = lines.slice(at, at + take);
		if (body.join('').trim() !== '') {
			chunks.push({
				symbol,
				kind: 'lines',
				startLine: firstLine + at,
				endLine: firstLine + at + take - 1,
				text: body.join('\n'),
			});
		}
		at += take;
	}

	return chunks;
}
