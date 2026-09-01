/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Turning what the model wrote into what is worth showing.
//
// A model asked to fill a hole does not stop at the end of the hole. It writes the missing lines,
// closes the block, and carries straight on into the next function - which is already in the file,
// three characters to the right of the cursor. Measured here against `qwen2.5-coder:1.5b` filling a
// three-line function body: the completion ran to the full token limit and reached the doc comment
// of the following function, every time.
//
// So most of the quality of this feature lives in this file rather than in the prompt. The order
// below is the order the filters run in, and it is the order they were found to matter in.

/** How much of the text after the cursor a completion has to restate before it is cut. */
const SUFFIX_MATCH_CHARS = 20;
/** How far into the text after the cursor to look for that restatement. */
const SUFFIX_LOOKAHEAD_CHARS = 60;
/** Identical lines in a row before the whole thing is treated as a model that has come unstuck. */
const MAX_REPEATED_LINES = 3;
/** How different two lines may be and still count as the same line. */
const SAME_LINE_TOLERANCE = 0.1;
/** Shorter than this and a line is punctuation, not something to compare. */
const TOO_SHORT_TO_COMPARE = 4;

/**
 * Where a completion should be cut, given the text after the cursor - or -1 for "not yet".
 *
 * This is the single most valuable filter here, and it is worth saying why. The model is given the
 * text after the cursor, so it knows how the file continues, and having filled the hole it
 * naturally carries on writing it. Without this the reader is offered a completion whose second
 * half is the next twenty lines of their own file.
 *
 * It works on a rolling window rather than on the finished text because it runs while the answer is
 * still arriving: the moment a stretch of what has been written turns up in what comes after the
 * cursor, everything from there on is a duplicate.
 */
export function cutWhereSuffixRepeats(written: string, suffix: string): number {
	const ahead = suffix.trimStart().slice(0, SUFFIX_LOOKAHEAD_CHARS);
	if (ahead.length < SUFFIX_MATCH_CHARS) {
		return -1;
	}
	for (let start = 0; start + SUFFIX_MATCH_CHARS <= written.length; start++) {
		if (ahead.includes(written.slice(start, start + SUFFIX_MATCH_CHARS))) {
			return start;
		}
	}
	return -1;
}

/** Where one of the model's own markers begins, or -1. */
export function cutAtStopToken(written: string, stops: readonly string[]): number {
	let earliest = -1;
	for (const stop of stops) {
		const at = written.indexOf(stop);
		if (at >= 0 && (earliest < 0 || at < earliest)) {
			earliest = at;
		}
	}
	return earliest;
}

/**
 * How many characters at the end could still turn into a stop marker.
 *
 * A marker arrives a token at a time, so a trailing `<|fim` has to be held back rather than drawn:
 * it is either the start of a marker that will cut the completion, or five characters of code.
 * Showing it and taking it back a moment later is the worse of the two.
 */
export function pendingStopLength(written: string, stops: readonly string[]): number {
	let longest = 0;
	for (const stop of stops) {
		for (let take = Math.min(stop.length - 1, written.length); take > longest; take--) {
			if (written.endsWith(stop.slice(0, take))) {
				longest = take;
				break;
			}
		}
	}
	return longest;
}

/** Where a completion starts repeating one line, or -1. */
export function cutAtRepeatingLines(written: string): number {
	const lines = written.split('\n');
	let run = 1;
	let offset = 0;
	for (let index = 1; index < lines.length; index++) {
		const current = lines[index].trim();
		if (current.length > 0 && current === lines[index - 1].trim()) {
			run++;
		} else {
			run = 1;
		}
		offset += lines[index - 1].length + 1;
		if (run >= MAX_REPEATED_LINES) {
			return offset;
		}
	}
	return -1;
}

/**
 * Where a completion reaches a line that is, near enough, the line already below the cursor.
 *
 * "Near enough" rather than equal because a model rewrites while it copies - a space added, a quote
 * changed. Lines made only of closing punctuation are exempt: `}` is a legitimate thing for a
 * completion to end with and would otherwise match the line below every time.
 */
export function cutAtSimilarLine(written: string, lineBelow: string): number {
	const target = lineBelow.trim();
	if (!comparable(target)) {
		return -1;
	}
	let offset = 0;
	for (const line of written.split('\n')) {
		const candidate = line.trim();
		if (comparable(candidate) && nearlyEqual(candidate, target)) {
			return offset;
		}
		offset += line.length + 1;
	}
	return -1;
}

function comparable(line: string): boolean {
	return line.length > TOO_SHORT_TO_COMPARE && !/^[)\]};,]+$/.test(line);
}

/** Edit distance relative to length. Lines are short and this runs on every flush. */
function nearlyEqual(a: string, b: string): boolean {
	if (Math.abs(a.length - b.length) > b.length * SAME_LINE_TOLERANCE) {
		return false;
	}
	let previous = Array.from({ length: b.length + 1 }, (_unused, index) => index);
	for (let i = 1; i <= a.length; i++) {
		const row = [i];
		for (let j = 1; j <= b.length; j++) {
			row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
		}
		previous = row;
	}
	return previous[b.length] / b.length < SAME_LINE_TOLERANCE;
}

/**
 * Whether the completion restates the line it would be written under.
 *
 * A model that has lost the thread rewrites the line above rather than continuing it, and the
 * result reads as an offer to replace what you just typed with what you just typed.
 */
export function rewritesLineAbove(written: string, lineAbove: string): boolean {
	const first = written.split('\n').find(line => line.trim().length > 0)?.trim() ?? '';
	const above = lineAbove.trim();
	return comparable(first) && comparable(above) && nearlyEqual(first, above);
}

/**
 * Whether the completion is a loop with a stride longer than one line.
 *
 * The repeat check above catches a model stuck on a single line. This catches the other shape: a
 * model cycling through three or four lines forever, which is what a small model does when it has
 * run out of things to say but not out of tokens.
 */
export function isExtremeRepetition(written: string): boolean {
	const lines = written.split('\n').filter(line => line.trim().length > 0);
	if (lines.length < 8) {
		return false;
	}
	for (let stride = 1; stride <= 3; stride++) {
		let matches = 0;
		for (let index = stride; index < lines.length; index++) {
			if (lines[index].trim() === lines[index - stride].trim()) {
				matches++;
			}
		}
		if (matches / (lines.length - stride) > 0.7) {
			return true;
		}
	}
	return false;
}

/**
 * Where the completion leaves the block it was asked to fill, or -1.
 *
 * This is the filter that catches what the model actually does wrong most often, and it took
 * watching it to see. Asked to fill a function body it fills it, writes the closing brace, and then
 * carries on writing *the next declaration* - not copied from after the cursor, which the
 * suffix check would have caught, but invented from what it saw earlier in the file. Measured on a
 * three-line body: the completion ran to 510 characters, of which the first 40 were the answer and
 * the rest were a doc comment for a function that already exists twenty lines above.
 *
 * A line indented less than the line the cursor is on is outside the block the cursor is in. That
 * is true of every language that indents, which is every language anybody writes this way, and it
 * needs no parser. It is inert exactly where it should be: completing from column zero, nothing can
 * be less indented, so a whole function written at the top level is left alone.
 */
export function cutAtDedent(written: string, cursorIndent: string): number {
	const depth = indentWidth(cursorIndent);
	if (depth === 0) {
		return -1;
	}
	let offset = 0;
	const lines = written.split('\n');
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index];
		// The first line continues the line the cursor is on, so its own indentation says nothing.
		if (index > 0 && line.trim().length > 0 && indentWidth(leadingWhitespace(line)) < depth) {
			return offset - 1;
		}
		offset += line.length + 1;
	}
	return -1;
}

function leadingWhitespace(line: string): string {
	return line.slice(0, line.length - line.trimStart().length);
}

/** Tabs and spaces compared on one scale, so a file that mixes them still sorts sensibly. */
function indentWidth(indent: string): number {
	let width = 0;
	for (const character of indent) {
		width += character === '\t' ? 4 : 1;
	}
	return width;
}

/**
 * Trims the tail of a completion where it has started rewriting the text after the cursor.
 *
 * Two characters is enough to act on. That looks aggressive until you notice what the short overlaps
 * actually are: a closing brace and a newline that the file already has, written again by a model
 * that filled the block and then closed it. Measured on a real completion, the difference between
 * this and a longer threshold was a suggestion ending in a duplicate `}`.
 */
export function trimOverlapWithSuffix(written: string, suffix: string): string {
	const ahead = suffix.slice(0, 200);
	for (let take = Math.min(written.length, ahead.length); take > 1; take--) {
		if (ahead.startsWith(written.slice(written.length - take))) {
			return written.slice(0, written.length - take);
		}
	}
	return written;
}

/**
 * Drops indentation the completion writes that the file already has.
 *
 * A model handed a prefix ending in a tab still starts its answer with a tab: in what it was
 * trained on, the text after the marker is a whole line, indentation and all. Accepted as written
 * that is a line indented twice - and worse, the editor will not accept it on Tab at all, because
 * it refuses to take a suggestion that begins with a full level of indentation and inserts an
 * indent instead. Both were seen in a real window before this existed.
 *
 * Only when what precedes the cursor on its line is nothing but indentation; anywhere else the
 * leading whitespace of a completion is spacing inside a line and belongs to it.
 */
export function withoutRepeatedIndent(written: string, linePrefix: string): string {
	if (linePrefix.length === 0 || linePrefix.trim().length > 0) {
		return written;
	}
	return written.replace(/^[ \t]+/, '');
}

/** Keeps at most this many lines. */
export function limitToLines(written: string, maxLines: number): string {
	const lines = written.split('\n');
	return lines.length <= maxLines ? written : lines.slice(0, maxLines).join('\n');
}

/**
 * Whether this completion should stop at the end of its first line.
 *
 * Single-line when the cursor is in the middle of something: the reader is editing a line, not
 * writing a block, and a multi-line suggestion there swallows work they have already done. Also
 * single-line inside a comment, where a model will otherwise write three more paragraphs of prose,
 * and while the suggest widget is choosing, since the two would be drawn over each other.
 * Otherwise multi-line - which is the case that makes the feature worth having at all.
 */
export function shouldBeSingleLine(linePrefix: string, lineSuffix: string, suggestWidgetOpen: boolean): boolean {
	if (suggestWidgetOpen) {
		return true;
	}
	if (/^\s*(\/\/|#|\*|--)/.test(linePrefix)) {
		return true;
	}
	// Closing punctuation is how a line ends; anything else after the cursor is real code that a
	// multi-line completion would have to write over.
	return lineSuffix.trim().length > 0 && !/^[)\]}>;,\s]*$/.test(lineSuffix);
}

/** Whether there is anything here worth drawing. */
export function isWorthShowing(written: string): boolean {
	return written.trim().length > 0;
}

/** Puts a completion into the line endings of the document it is going into. */
export function withEol(written: string, eol: '\n' | '\r\n'): string {
	const normalised = written.replace(/\r\n/g, '\n');
	return eol === '\n' ? normalised : normalised.replace(/\n/g, '\r\n');
}
