/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Range } from '../../../../editor/common/core/range.js';
import { Selection } from '../../../../editor/common/core/selection.js';
import { ITextModel } from '../../../../editor/common/model.js';

// NEXUS PATCH: which lines the prompt bar is about, and where the answer has to land.
//
// Here rather than beside the bar because it is the whole of what the gesture decides and none of
// it needs a screen: everything else in that file is a text box, a view zone and a command.

/**
 * The lines the reader meant.
 *
 * A selection is grown to whole lines - a change that starts in the middle of one is a change
 * nobody can read, and the model is being asked for code rather than for a fragment of a line. A
 * selection that stops at the very start of a line does not drag that line in: dragging down over
 * three lines leaves the caret at the top of the fourth, and rewriting a line nobody highlighted is
 * the kind of surprise that costs the whole gesture its credibility.
 *
 * With no selection it is the line the caret is on, which is what makes the gesture work without
 * reaching for the mouse first. An empty line is then a region with nothing in it, and that is what
 * asks the model to write something new rather than to rewrite anything.
 */
export function regionFor(model: ITextModel, selection: Selection | null): Range {
	if (!selection || selection.isEmpty()) {
		const line = selection?.startLineNumber ?? 1;
		return new Range(line, 1, line, model.getLineMaxColumn(line));
	}
	const start = selection.startLineNumber;
	const end = selection.endColumn === 1 && selection.endLineNumber > start
		? selection.endLineNumber - 1
		: selection.endLineNumber;
	return new Range(start, 1, end, model.getLineMaxColumn(end));
}

/**
 * Lines named by number rather than selected: the function a problem sits in, handed over by the
 * quick fix that asks about it.
 *
 * Whole lines, as a selection becomes, and kept inside the file whatever arrives. The numbers were
 * worked out against the document a moment ago on the other side of a command, and a file that got
 * shorter in between - or a caller that passed something that is not a number at all - must still
 * land on lines that exist rather than throw out of `getLineMaxColumn`.
 */
export function linesFor(model: ITextModel, startLine: number, endLine: number): Range {
	const last = model.getLineCount();
	const clamp = (line: number) => Number.isInteger(line) ? Math.min(Math.max(1, line), last) : 1;
	const first = clamp(startLine);
	const end = Number.isInteger(endLine) ? clamp(endLine) : first;
	const start = Math.min(first, end);
	const stop = Math.max(first, end);
	return new Range(start, 1, stop, model.getLineMaxColumn(stop));
}

/**
 * The indentation the reply has to land at.
 *
 * Taken from the region's own first line, and where that line is blank - which is the whole of the
 * insertion case - from the nearest line above with something on it. An empty line carries no
 * indentation of its own, and a model told there is none writes new code at column one in the
 * middle of a function body.
 */
export function indentAt(model: ITextModel, line: number): string {
	const own = model.getLineContent(line);
	if (own.trim().length > 0) {
		return leading(own);
	}
	// A line of nothing but whitespace already says where the caret is sitting.
	if (own.length > 0) {
		return own;
	}
	for (let at = line - 1; at >= 1 && at >= line - LOOK_BACK; at--) {
		const text = model.getLineContent(at);
		if (text.trim().length > 0) {
			return leading(text);
		}
	}
	return '';
}

/** How far above a blank line to look for one that says what the indentation here is. */
const LOOK_BACK = 20;

function leading(text: string): string {
	return /^[ \t]*/.exec(text)![0];
}

/**
 * The region's own text, or nothing at all where there is nothing in it.
 *
 * A region of whitespace is not something to rewrite: it is the blank line somebody put the caret
 * on, and what they are asking for is new code there. Said here rather than at the point of use so
 * that the rule and the region it is about stay in one file.
 */
export function codeIn(model: ITextModel, range: Range): string {
	const code = model.getValueInRange(range);
	return code.trim().length === 0 ? '' : code;
}

/**
 * Whether this is more than one gesture's worth of code.
 *
 * The region is emptied the moment the question is sent, before the model has said anything - so
 * Ctrl+A and a sentence would take the whole file out of the buffer for as long as the answer takes,
 * hand a megabyte to a backend that will silently trim it, and answer about the fragment that
 * survived. Refused up front instead, with the reason on the bar.
 */
export function tooMuch(model: ITextModel, range: Range): boolean {
	// The region's own text, not what `codeIn` makes of it: whitespace reads as an insertion and
	// comes back empty, so a selection of ten thousand blank lines walked straight through this and
	// was emptied anyway - along with a view zone built one DOM node per blank line.
	const code = model.getValueInRange(range);
	return code.length > MOST_CHARS || range.endLineNumber - range.startLineNumber + 1 > MOST_LINES;
}

/** What one Ctrl+K may rewrite. Beyond this it is a job for the panel, which works file by file. */
export const MOST_LINES = 200;
export const MOST_CHARS = 20000;

/** What is above the region, nearest last, cut to what is worth sending. */
export function above(model: ITextModel, line: number): string {
	if (line <= 1) {
		return '';
	}
	const from = Math.max(1, line - CONTEXT_LINES);
	const text = model.getValueInRange(new Range(from, 1, line - 1, model.getLineMaxColumn(line - 1)));
	return text.length > CONTEXT_CHARS ? text.slice(text.length - CONTEXT_CHARS) : text;
}

/** What is below it, nearest first. */
export function below(model: ITextModel, line: number): string {
	if (line >= model.getLineCount()) {
		return '';
	}
	const to = Math.min(model.getLineCount(), line + CONTEXT_LINES);
	const text = model.getValueInRange(new Range(line + 1, 1, to, model.getLineMaxColumn(to)));
	return text.length > CONTEXT_CHARS ? text.slice(0, CONTEXT_CHARS) : text;
}

/**
 * How much of the file either side of the region ever leaves the workbench.
 *
 * A ceiling on what crosses the wire, not the budget the reader sets - `nexusAi.inlinePrompt.
 * contextChars` is applied on the far side and is the smaller of the two by default. What is kept
 * is the code *nearest* the change: the end of what is above it and the start of what is below.
 */
export const CONTEXT_LINES = 120;
export const CONTEXT_CHARS = 6000;
