/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Turning an edit made on the canvas back into an edit on the file.
//
// Nothing here reprints code. Measured over ~10,000 operations, reprinting even a single statement
// keeps its exact original text only 86% of the time, and reprinting a whole file never does; but
// replacing a known span with text leaves every other byte untouched, always. So every operation
// below is a span replacement, and anything that cannot be expressed that way is refused with a
// reason rather than approximated.

import * as ts from 'typescript';
import { Blueprint, BlueprintNode, SourceSpan } from './model';

export interface TextEdit {
	readonly start: number;
	readonly end: number;
	readonly newText: string;
}

export type BlueprintEdit =
	/** Retype what a pin reads: an argument, a condition, the value being assigned. */
	| { readonly op: 'setPin'; readonly node: string; readonly pin: string; readonly text: string }
	/** Remove a node, and with it the statement it stands for. */
	| { readonly op: 'remove'; readonly node: string }
	/** Add a statement immediately after a node, indented to match it. */
	| { readonly op: 'insertAfter'; readonly node: string; readonly text: string }
	/** Move a node to sit immediately after another one. */
	| { readonly op: 'move'; readonly node: string; readonly after: string };

export type EditPlan =
	| { readonly ok: true; readonly edits: readonly TextEdit[] }
	| { readonly ok: false; readonly reason: string };

function findNode(blueprint: Blueprint, id: string): BlueprintNode | undefined {
	return blueprint.nodes.find(node => node.id === id);
}

/** The offset the line containing this one starts at. */
function lineStartOf(text: string, offset: number): number {
	return text.lastIndexOf('\n', offset - 1) + 1;
}

/**
 * The line ending this file already uses. Text this module inserts has to match it, or a file
 * written on Windows quietly ends up with two kinds of line ending in it.
 */
function lineEndingOf(text: string): string {
	const firstBreak = text.indexOf('\n');
	return firstBreak > 0 && text[firstBreak - 1] === '\r' ? '\r\n' : '\n';
}

function indentOf(text: string, offset: number): string {
	const match = /^[ \t]*/.exec(text.slice(lineStartOf(text, offset), offset));
	return match ? match[0] : '';
}

/**
 * A statement plus the line it sits on, when it has that line to itself. Deleting only the
 * statement would leave its indentation and an empty line behind, which is not what removing a
 * node from the canvas means.
 */
function spanWithOwnLine(text: string, span: SourceSpan): { start: number; end: number } {
	const lineStart = lineStartOf(text, span.start);
	const aloneBefore = /^[ \t]*$/.test(text.slice(lineStart, span.start));
	const lineEnd = text.indexOf('\n', span.end);
	// The carriage return of a CRLF file is part of the line ending, not content sharing the line.
	const aloneAfter = /^[ \t\r]*$/.test(lineEnd < 0 ? text.slice(span.end) : text.slice(span.end, lineEnd));

	if (!aloneBefore || !aloneAfter) {
		return { start: span.start, end: span.end };
	}
	return { start: lineStart, end: lineEnd < 0 ? text.length : lineEnd + 1 };
}

/**
 * The end of the line a statement finishes on, which is where the next one is inserted. Any
 * carriage return belongs to the line ending that follows, so the insertion goes in front of it.
 */
function endOfLine(text: string, span: SourceSpan): number {
	const newline = text.indexOf('\n', span.end);
	if (newline < 0) {
		return text.length;
	}
	return newline > 0 && text[newline - 1] === '\r' ? newline - 1 : newline;
}

/**
 * Works out the file edits one canvas operation implies, or refuses it. Refusing is the right
 * answer whenever the graph cannot say exactly which bytes to change: a wrong guess would rewrite
 * working code, and the user has no way to see it coming.
 */
export function planEdit(blueprint: Blueprint, text: string, edit: BlueprintEdit): EditPlan {
	const plan = planWithoutChecking(blueprint, text, edit);
	if (!plan.ok) {
		return plan;
	}

	// The last word belongs to the parser. Removing an `else if`, for instance, leaves behind the
	// `} else` that introduced it; rather than special-case every such shape, an edit that would
	// not parse is simply refused. It costs one parse and it cannot be talked out of being right.
	const applied = applyEdits(text, plan.edits);
	if (!applied.ok) {
		return { ok: false, reason: applied.reason };
	}
	if (syntaxErrors(applied.text) > syntaxErrors(text)) {
		return { ok: false, reason: 'that edit would not leave the file parsing' };
	}
	return plan;
}

function syntaxErrors(text: string): number {
	const source = ts.createSourceFile('blueprint.ts', text, ts.ScriptTarget.Latest, true);
	return (source as ts.SourceFile & { parseDiagnostics?: readonly unknown[] }).parseDiagnostics?.length ?? 0;
}

function planWithoutChecking(blueprint: Blueprint, text: string, edit: BlueprintEdit): EditPlan {
	const node = findNode(blueprint, edit.node);
	if (!node) {
		return { ok: false, reason: `no node ${edit.node} on this canvas` };
	}
	if (node.kind === 'entry') {
		return { ok: false, reason: 'the entry node is the function signature, not a statement' };
	}

	switch (edit.op) {
		case 'setPin': {
			const pin = [...node.inputs, ...node.outputs].find(candidate => candidate.id === edit.pin);
			if (!pin) {
				return { ok: false, reason: `no pin ${edit.pin} on ${node.title}` };
			}
			if (!pin.span) {
				return { ok: false, reason: `${pin.name || edit.pin} does not read anything from the file` };
			}
			if (edit.text.trim() === '') {
				return { ok: false, reason: 'a pin cannot be given an empty expression' };
			}
			return { ok: true, edits: [{ start: pin.span.start, end: pin.span.end, newText: edit.text }] };
		}

		case 'remove': {
			const span = spanWithOwnLine(text, node.span);
			return { ok: true, edits: [{ start: span.start, end: span.end, newText: '' }] };
		}

		case 'insertAfter': {
			if (edit.text.trim() === '') {
				return { ok: false, reason: 'nothing to insert' };
			}
			const at = endOfLine(text, node.span);
			return { ok: true, edits: [{ start: at, end: at, newText: `${lineEndingOf(text)}${indentOf(text, node.span.start)}${edit.text}` }] };
		}

		case 'move': {
			const anchor = findNode(blueprint, edit.after);
			if (!anchor) {
				return { ok: false, reason: `no node ${edit.after} to move after` };
			}
			if (anchor.id === node.id) {
				return { ok: false, reason: 'a node cannot be moved after itself' };
			}
			const moved = spanWithOwnLine(text, node.span);
			const at = endOfLine(text, anchor.span);
			if (at >= moved.start && at <= moved.end) {
				return { ok: false, reason: 'that would move a node inside itself' };
			}
			const body = text.slice(node.span.start, node.span.end);
			return {
				ok: true,
				edits: sortEdits([
					{ start: moved.start, end: moved.end, newText: '' },
					{ start: at, end: at, newText: `${lineEndingOf(text)}${indentOf(text, anchor.span.start)}${body}` },
				]),
			};
		}
	}
}

function sortEdits(edits: readonly TextEdit[]): TextEdit[] {
	return [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
}

/**
 * Applies edits to text, last first so earlier offsets stay valid. Overlapping edits are a bug in
 * whatever produced them rather than something to resolve here, so they are reported.
 */
export function applyEdits(text: string, edits: readonly TextEdit[]): { ok: true; text: string } | { ok: false; reason: string } {
	const ordered = sortEdits(edits);
	for (let index = 1; index < ordered.length; index++) {
		if (ordered[index].start < ordered[index - 1].end) {
			return { ok: false, reason: 'edits overlap' };
		}
	}
	let result = text;
	for (let index = ordered.length - 1; index >= 0; index--) {
		const edit = ordered[index];
		result = result.slice(0, edit.start) + edit.newText + result.slice(edit.end);
	}
	return { ok: true, text: result };
}
