/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Cutting a file into the pieces a search returns.
//
// A whole file is the wrong unit twice over. It is too big to embed - the meaning of a five hundred
// line file averages out to nothing in particular - and it is too big to hand back, because the
// answer to "where is this handled" is a function, not a file. Every system surveyed chunks small:
// Continue at 384 tokens, Roo Code at a thousand characters. SWE-bench found the same thing from the
// other end - giving a model *more* retrieved context lowered its success rate.
//
// A piece should be something somebody wrote on purpose, so the cut follows the syntax where the
// syntax can be read and falls back to line windows where it cannot. The fallback is not a
// second-class path: most of a real workspace is JSON, CSS, Markdown and languages this parser has
// never heard of, and all of it is worth finding.
//
// Chunks carry their text while the index is being built and are never stored with it. What is
// stored is a path and a line range, and the text is read back off disk when an answer needs it -
// which is what Cursor does across the network for the same reason it is right locally: the snippet
// can then never disagree with the file, and citing it as path:line is free.

import { Chunk, chunkLines, fileSymbol, linesOf } from './chunkModel';
import { chunkTypeScript } from './chunkTs';

export {
	CHUNKER_VERSION, Chunk, ChunkKind, MAX_BLOCK_CHARS, MIN_BLOCK_CHARS, MIN_REMAINDER_CHARS,
	OVERSIZE_TOLERANCE, chunkLines, fileSymbol, linesOf,
} from './chunkModel';

const TYPESCRIPT = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const MARKDOWN = /\.(?:md|markdown)$/i;
const HEADING = /^(#{1,6})\s+(.*\S)/;

/**
 * The pieces of one file.
 *
 * A parse failure is not an error condition, it is the ordinary case for most of a workspace, so it
 * lands on the line-window path without a word. What it must not do is throw: one unreadable file
 * cannot be allowed to stop an index of ten thousand.
 */
export function chunkFile(path: string, text: string): Chunk[] {
	if (text.trim() === '') {
		return [];
	}
	if (TYPESCRIPT.test(path)) {
		try {
			const chunks = chunkTypeScript(path, text);
			if (chunks.length > 0) {
				return chunks;
			}
		} catch {
			// A file this parser cannot read is still worth finding by its words.
		}
	}
	if (MARKDOWN.test(path)) {
		return chunkMarkdown(path, text);
	}
	return chunkLines(fileSymbol(path), linesOf(text), 1);
}

/**
 * Markdown, cut at its headings.
 *
 * A heading is the closest thing prose has to a function signature - it is the author saying where
 * one idea stops - and it doubles as the name of the piece, which is what makes a hit readable in a
 * list.
 */
export function chunkMarkdown(path: string, text: string): Chunk[] {
	const lines = linesOf(text);
	const chunks: Chunk[] = [];
	let symbol = fileSymbol(path);
	let from = 0;

	const flush = (to: number) => {
		const body = lines.slice(from, to);
		if (body.join('').trim() === '') {
			return;
		}
		for (const piece of chunkLines(symbol, body, from + 1)) {
			chunks.push({ ...piece, kind: 'heading' });
		}
	};

	for (let at = 0; at < lines.length; at++) {
		const heading = HEADING.exec(lines[at]);
		if (!heading) {
			continue;
		}
		flush(at);
		from = at;
		symbol = heading[2];
	}
	flush(lines.length);

	return chunks;
}
