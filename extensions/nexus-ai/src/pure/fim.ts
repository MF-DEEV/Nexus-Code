/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What the model is shown: the two halves of the file around the cursor, and whatever room is left
// over spent on other files.
//
// The budget is the load-bearing part, for two reasons.
//
// It has to be cut here rather than by the server, because the server cuts from the left and that
// is where the marker making this a fill-in-the-middle request lives. Measured: the same request at
// `num_ctx: 2048` had its 2930-token prompt cut to 1026, and the model answered with an import
// statement, having lost the function it was meant to be completing.
//
// And its size is what the feature costs. Reading the prompt dominates everything else - a 4000
// character window takes about three seconds to evaluate on this machine, a 12000 character one
// twelve. Worse, the half after the cursor is charged on *every keystroke*, because everything
// after the point that changed has to be read again: at 8000 characters, a 75/25 split costs
// 2450ms per keystroke and a 90/10 split 1070ms. Hence a small window, and most of it in front.

/** Both halves of the file around the cursor, already cut to fit. */
export interface FimWindow {
	readonly prefix: string;
	readonly suffix: string;
	/** Lines dropped from each side, for the trail and for tests. */
	readonly droppedBefore: number;
	readonly droppedAfter: number;
}

/**
 * Characters per token, for turning a token budget into a character budget.
 *
 * A guess, deliberately pessimistic. Code tokenises at roughly 3.5 characters per token for prose-
 * like source and worse for dense punctuation, and the cost of guessing low is a slightly smaller
 * window while the cost of guessing high is the truncation above.
 */
const CHARS_PER_TOKEN = 3;

/**
 * Cuts the file down to what will fit, keeping the lines nearest the cursor.
 *
 * The prefix loses its top and the suffix loses its bottom, so what survives on both sides is what
 * touches the hole. Cuts land on line boundaries: half a line handed to a model is a token it has
 * to finish before it can start, and it usually finishes it wrongly.
 */
export function fimWindow(text: string, offset: number, budgetChars: number, prefixShare: number): FimWindow {
	const prefixBudget = Math.max(1, Math.floor(budgetChars * prefixShare));
	const suffixBudget = Math.max(1, budgetChars - prefixBudget);

	const wholePrefix = text.slice(0, offset);
	const wholeSuffix = text.slice(offset);

	const prefix = keepEnd(wholePrefix, prefixBudget);
	const suffix = keepStart(wholeSuffix, suffixBudget);

	return {
		prefix,
		suffix,
		droppedBefore: countLines(wholePrefix) - countLines(prefix),
		droppedAfter: countLines(wholeSuffix) - countLines(suffix),
	};
}

/** The tail of a string, cut at a line boundary. */
function keepEnd(text: string, budget: number): string {
	if (text.length <= budget) {
		return text;
	}
	const cut = text.length - budget;
	const boundary = text.indexOf('\n', cut);
	return boundary >= 0 ? text.slice(boundary + 1) : text.slice(cut);
}

/** The head of a string, cut at a line boundary. */
function keepStart(text: string, budget: number): string {
	if (text.length <= budget) {
		return text;
	}
	const boundary = text.lastIndexOf('\n', budget);
	return boundary > 0 ? text.slice(0, boundary) : text.slice(0, budget);
}

function countLines(text: string): number {
	return text.length === 0 ? 0 : text.split('\n').length;
}

/**
 * Roughly how many tokens that many characters will come to.
 *
 * Used to size the window the model is told to hold, never to decide what to send: what is sent is
 * counted in characters, which is a number somebody can look at a file and understand. Deliberately
 * pessimistic, because guessing high means the server trims the prompt - and it trims from the
 * left, which is where the marker that makes this a fill-in-the-middle request lives.
 */
export function tokensFor(chars: number): number {
	return Math.ceil(chars / CHARS_PER_TOKEN);
}

/** A file offered to the model as context, alongside the one being edited. */
export interface NeighbourFile {
	readonly path: string;
	readonly text: string;
}

/**
 * Other files, in the shape the model was trained to read them.
 *
 * Qwen and StarCoder were trained on whole repositories laid out with `<|repo_name|>` and
 * `<|file_sep|>` between files, and given that shape they treat the extra files as code rather
 * than as something to imitate. Everything else gets the same files as comments, which is the only
 * form that cannot break the syntax of the file being edited whatever the model does with it.
 *
 * The result is prepended to the prefix, so what the model sees last - and completes from - is
 * still the code around the cursor.
 */
export function neighbourPrelude(
	neighbours: readonly NeighbourFile[],
	family: string | undefined,
	repoName: string,
	currentPath: string,
	commentPrefix: string,
): string {
	if (neighbours.length === 0) {
		return '';
	}
	if (family === 'qwen') {
		const files = neighbours.map(one => `<|file_sep|>${one.path}\n${one.text}`).join('\n');
		return `<|repo_name|>${repoName}\n${files}\n<|file_sep|>${currentPath}\n`;
	}
	if (family === 'starcoder') {
		const files = neighbours.map(one => `<file_sep>${one.path}\n${one.text}`).join('');
		return `<repo_name>${repoName}${files}<file_sep>`;
	}
	return neighbours
		.map(one => `${commentPrefix} ${one.path}\n${one.text.split('\n').map(line => `${commentPrefix} ${line}`).join('\n')}\n`)
		.join('\n') + '\n';
}
