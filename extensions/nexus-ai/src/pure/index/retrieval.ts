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
export function describePassages(passages: readonly Passage[], budget: number, literal = true, about?: string): string {
	if (passages.length === 0) {
		return '';
	}
	// `about` is what the passages are, where they are not this workspace's - `@docs` hands them over
	// from installed packages, and a model has to know a library's promise from the project's code.
	const nearest = 'No passage matched the words of the question literally; these are the nearest by meaning. Say so if none of them answers it.';
	// Where the passages are not this workspace's they still say so when they are only near guesses,
	// or the one case a model most needs to be careful with is the one that loses the warning.
	const heading = literal
		? about ?? 'Passages found by searching this workspace, most relevant first. Cite anything you use as path:line.'
		: about ? `${about} ${nearest}` : nearest;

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

/**
 * The same passages, written for a model that asked for them rather than for a prompt they were
 * attached to.
 *
 * A separate function rather than a flag on `describePassages`, because the two are read by
 * something in a different position. Attached context arrives unasked and only has to be labelled.
 * A tool result is an *answer to a question the model chose to ask*, and the thing that decides
 * whether the next step is any good is what it is told when the answer is thin - so every path that
 * found less than it hoped says what to do instead, by name.
 *
 * That is the rule the rest of the tools already run on: a tool never returns nothing, because an
 * empty body reads to a model as a fact ("there is no such code") and inventing a fact is the whole
 * failure this design is arranged around. Here the fact would be wrong twice over - the index may
 * simply not have reached that file yet.
 */
export function describeSearchResult(input: {
	readonly passages: readonly Passage[];
	readonly query: string;
	readonly rung: Rung;
	readonly literal: boolean;
	readonly budget: number;
	/** Set where the query was narrowed to a folder, so a miss can blame the folder. */
	readonly path?: string;
}): string {
	const where = input.path ? ` under ${input.path}` : '';
	if (input.passages.length === 0) {
		// Three different misses, and telling them apart is the whole value of this branch. An index
		// that has not been built cannot answer *yet*; one that has been built and found nothing is
		// evidence; and a folder that was named may simply be the wrong folder.
		if (input.rung === 'none') {
			return `The workspace is not indexed yet, so this search cannot answer. Use search_files to look for an exact name, or list_files to find your way around.`;
		}
		const scope = input.path ? `Nothing under ${input.path}` : 'Nothing in the workspace';
		const widen = input.path ? ' Try again without a path, or with a different one.' : '';
		return `${scope} reads like "${input.query}".${widen} If you know the exact name of a function or a variable, search_files will find it where this cannot.`;
	}

	// Said before the passages rather than after them. A model reads a long result from the top and
	// acts on the first thing that looks like an answer; a caveat under twelve passages is a caveat
	// nothing acts on.
	const heading = input.literal
		? `Passages${where} that read like "${input.query}", most relevant first. Cite anything you use as path:line, and read the whole file with read_file before you change it.`
		: `No passage matched the words of "${input.query}" literally; these are the nearest by meaning${where}. Say so if none of them answers the question, and try search_files with an exact name.`;

	const lexicalOnly = input.rung === 'lexical'
		? '\nThis workspace is still only indexed by its words, so a question phrased entirely in prose finds less than it will later. An exact name would work better right now.'
		: '';

	// The sentence that says it stopped is counted from the start, because it is printed on the path
	// where there was no room - so leaving it out of the budget is how a result asked to fit in N
	// characters comes back longer than N.
	const stopped = '… stopped here to stay within one result; ask again with a narrower query or a path if none of the above answers it.';
	const blocks: string[] = [heading + lexicalOnly];
	let dropped = false;
	let used = blocks[0].length + stopped.length + 2;
	for (const passage of input.passages) {
		const label = passage.hit.symbol && passage.hit.symbol !== passage.hit.path.split('/').pop()
			? `${citationOf(passage.hit)}  ${passage.hit.symbol}`
			: citationOf(passage.hit);
		const block = `${label}\n\`\`\`${languageOf(passage.hit.path)}\n${passage.text}\n\`\`\``;
		if (used + block.length + 2 > input.budget) {
			// Cut at a passage rather than mid-line: a result trimmed by character count ends inside
			// a function with an unclosed fence, and what a model does with that is quote it.
			//
			// And skipped rather than stopped at. One merged hit can span far more than a chunk, so
			// the *first* passage can be the one that does not fit - and breaking there returned a
			// heading, an apology and no code at all, while passages two through eight would have
			// fitted. `describePassages` has always used `continue` here for the same reason.
			dropped = true;
			continue;
		}
		blocks.push(block);
		used += block.length + 2;
	}
	if (dropped) {
		blocks.push(stopped);
	}
	return blocks.join('\n\n');
}

/**
 * The hits that lie under a folder the caller named.
 *
 * A folder, not a prefix. `src/auth` must not take in `src/authority.ts`, and a `startsWith` on the
 * bare string does exactly that - which would answer a narrowed search with passages from a file
 * the reader deliberately excluded, and say nothing about it. The folder itself counts as being
 * under itself so that naming a file rather than a folder still works.
 */
export function withinPath(hits: readonly Hit[], scope: string): Hit[] {
	// `.` and `/` both name the workspace root, and `list_files` prints it as `.` - so a model has
	// been shown that spelling by a sibling tool. Read as a folder name they match nothing, and the
	// search then reports that the whole workspace holds no such code.
	const named = scope.replace(/^[./]+/, '').replace(/\/+$/, '');
	if (!named) {
		return [...hits];
	}
	// A model writes `/src/auth` as readily as `src/auth` - it is how a path looks in every other
	// tool it has seen - and a leading slash matched nothing and answered "nothing under /src/auth",
	// which reads as the folder being empty rather than the query being mangled.
	const folder = named;
	return hits.filter(one => one.path === folder || one.path.startsWith(folder + '/'));
}

/** A chunk as it is remembered once its text has been dropped. */
export function hitOf(path: string, chunk: Chunk): Hit {
	return { path, symbol: chunk.symbol, startLine: chunk.startLine, endLine: chunk.endLine };
}
