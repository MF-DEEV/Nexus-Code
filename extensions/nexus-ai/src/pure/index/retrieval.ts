/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What a search hands to the model, and what it says about it.
//
// Two things this is careful about, both of which are about not overstating what happened.
//
// A search that ran with no embedding model available is not a worse hybrid search, it is a
// different search, and the reader is told which one they got. Copilot documents this ladder in
// public - remote index, local index, simple index, plain grep - and the reason to copy that habit
// is not tidiness: a lexical-only search answers a question containing an identifier just as well
// and a question phrased entirely in prose much worse, and somebody who knows which one they are on
// can rephrase. Somebody who does not just concludes the feature is bad.
//
// And where nothing matched literally, the passages are labelled as the nearest by meaning rather
// than presented as answers. Reciprocal rank fusion has no way to say "no": the three-thousandth
// result still has a rank and therefore a score, so without this the search always produces
// something confident-looking.

import { Chunk } from './chunk';

export type Rung = 'hybrid' | 'lexical' | 'none';

/** How far apart two pieces of one file may be and still be quoted as one passage. */
export const MERGE_GAP_LINES = 8;

export interface Hit {
	readonly path: string;
	readonly symbol: string;
	readonly startLine: number;
	readonly endLine: number;
}

export interface Passage {
	readonly hit: Hit;
	/** As read from the file now, not as it was when indexed. */
	readonly text: string;
}

/**
 * Fold hits from the same neighbourhood together, keeping the order they arrived in.
 *
 * Chunking cuts a long function into pieces, so a question about that function tends to match three
 * of them; quoted separately they are three rows of a list that are really one place, and they
 * arrive with the gaps between them missing. Merging keeps the best rank, because the merged
 * passage is at least as good as its best part.
 */
export function mergeHits(hits: readonly Hit[], gap = MERGE_GAP_LINES): Hit[] {
	const merged: Hit[] = [];
	for (const hit of hits) {
		const near = merged.findIndex(one => one.path === hit.path
			&& hit.startLine <= one.endLine + gap && one.startLine <= hit.endLine + gap);
		if (near === -1) {
			merged.push(hit);
			continue;
		}
		const existing = merged[near];
		merged[near] = {
			path: existing.path,
			symbol: existing.symbol,
			startLine: Math.min(existing.startLine, hit.startLine),
			endLine: Math.max(existing.endLine, hit.endLine),
		};
	}
	return merged;
}

/** A hit as it is written in a result list and in a citation: the one format used everywhere. */
export function citationOf(hit: Hit): string {
	return hit.startLine === hit.endLine ? `${hit.path}:${hit.startLine}` : `${hit.path}:${hit.startLine}-${hit.endLine}`;
}

const LANGUAGES: Readonly<Record<string, string>> = {
	ts: 'typescript', tsx: 'tsx', mts: 'typescript', cts: 'typescript',
	js: 'javascript', jsx: 'jsx', mjs: 'javascript', cjs: 'javascript',
	json: 'json', md: 'markdown', markdown: 'markdown', css: 'css', scss: 'scss', less: 'less',
	html: 'html', xml: 'xml', yml: 'yaml', yaml: 'yaml', toml: 'toml', ini: 'ini',
	py: 'python', rb: 'ruby', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin', swift: 'swift',
	c: 'c', h: 'c', cpp: 'cpp', hpp: 'cpp', cc: 'cpp', cs: 'csharp', php: 'php',
	sh: 'shell', bash: 'shell', zsh: 'shell', ps1: 'powershell', sql: 'sql',
};

export function languageOf(path: string): string {
	return LANGUAGES[path.split('.').pop()?.toLowerCase() ?? ''] ?? '';
}

/**
 * The block that goes into the prompt.
 *
 * Trimmed here rather than left to the caller's budget: the assembler upstream drops a part whole
 * when it does not fit, so one oversized block would vanish entirely and the reader would be told
 * only that the search "did not fit". Better to arrive with fewer passages than not to arrive.
 */
export function describePassages(passages: readonly Passage[], budget: number, literal = true): string {
	if (passages.length === 0) {
		return '';
	}
	const heading = literal
		? 'Passages found by searching this workspace, most relevant first. Cite anything you use as path:line.'
		: 'No passage matched the words of the question literally; these are the nearest by meaning. Say so if none of them answers it.';

	const blocks: string[] = [heading];
	let used = heading.length;
	for (const passage of passages) {
		const label = passage.hit.symbol && passage.hit.symbol !== passage.hit.path.split('/').pop()
			? `${citationOf(passage.hit)}  ${passage.hit.symbol}`
			: citationOf(passage.hit);
		const block = `${label}\n\`\`\`${languageOf(passage.hit.path)}\n${passage.text}\n\`\`\``;
		if (used + block.length + 2 > budget) {
			continue;
		}
		blocks.push(block);
		used += block.length + 2;
	}
	return blocks.length > 1 ? blocks.join('\n\n') : '';
}

/** What the reader is told about which search they got. */
export function describeRung(rung: Rung, indexed: number, total: number): string {
	if (rung === 'none') {
		return 'not indexed';
	}
	const progress = total > 0 && indexed < total ? `, indexing ${indexed}/${total}` : '';
	return rung === 'hybrid' ? `words and meaning${progress}` : `words only${progress}`;
}

/** A chunk as it is remembered once its text has been dropped. */
export function hitOf(path: string, chunk: Chunk): Hit {
	return { path, symbol: chunk.symbol, startLine: chunk.startLine, endLine: chunk.endLine };
}
