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
import { Blueprint, BlueprintNode, checksumOf, SourceSpan } from './model';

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
	| { readonly op: 'move'; readonly node: string; readonly after: string }
	/** Write the comment on a statement, or clear it by giving nothing. */
	| { readonly op: 'setNote'; readonly node: string; readonly text: string };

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
 * Taking a statement out. A statement that is the entire body of a braceless `if` or loop cannot
 * simply be deleted: whatever follows would slide into its place and start running conditionally.
 * Such a body is replaced by an empty statement instead, which stays inside the node's own span.
 * A trailing comment on the same line goes with the statement it was written against.
 */
function removalOf(text: string, fileName: string, span: SourceSpan): TextEdit {
	if (contextOf(text, fileName, span).braceless) {
		return { start: span.start, end: span.end, newText: ';' };
	}
	const line = spanWithOwnLine(text, { ...span, end: trailingCommentEnd(text, span.end) });
	return { start: directiveStart(text, line.start), end: line.end, newText: '' };
}

/** The end of a `//` comment sitting after a statement on its own line, or the statement's end. */
function trailingCommentEnd(text: string, end: number): number {
	const lineEnd = text.indexOf('\n', end);
	const rest = lineEnd < 0 ? text.slice(end) : text.slice(end, lineEnd);
	return /^[ \t]*\/\/[^\n]*$/.test(rest) ? end + rest.replace(/\r$/, '').length : end;
}

/**
 * Taking a comment out. One on its own lines goes with those lines; one written after a statement
 * goes with the space that separated it, so the statement is not left trailing whitespace.
 */
function clearNote(text: string, span: SourceSpan): TextEdit {
	const own = spanWithOwnLine(text, span);
	if (own.start !== span.start || own.end !== span.end) {
		return { start: own.start, end: own.end, newText: '' };
	}
	const before = /[ \t]*$/.exec(text.slice(lineStartOf(text, span.start), span.start));
	return { start: span.start - (before ? before[0].length : 0), end: span.end, newText: '' };
}

/**
 * A comment written back where one already was. A comment that ran over several lines stays over
 * several lines, indented as it was, so rewording it does not reflow the file around it.
 */
function commentText(written: string, span: SourceSpan, text: string): string {
	if (span.startLine === span.endLine) {
		return `// ${written}`;
	}
	const indent = indentOf(text, span.start);
	const width = Math.max(40, 96 - indent.length);
	const lines: string[] = [];
	let line = '';
	for (const word of written.split(/\s+/)) {
		if (line && line.length + word.length + 1 > width) {
			lines.push(line);
			line = word;
		} else {
			line = line ? `${line} ${word}` : word;
		}
	}
	if (line) {
		lines.push(line);
	}
	return lines.map((each, index) => (index === 0 ? `// ${each}` : `${indent}// ${each}`)).join(lineEndingOf(text));
}

/** Comments that are instructions about the line below them rather than prose about the code. */
const DIRECTIVE = /^[ \t]*\/\/[ \t]*(eslint-disable-next-line|@ts-expect-error|@ts-ignore|prettier-ignore|istanbul ignore next|[cv]8 ignore next)\b/;

/**
 * Walks back over the directive comments written immediately above a statement. They apply to the
 * line that follows them, so leaving them behind would silently point them at the next statement.
 * Prose comments are left alone: those describe the surrounding code, not only what was removed.
 */
function directiveStart(text: string, lineStart: number): number {
	let start = lineStart;
	while (start > 0) {
		const previous = lineStartOf(text, start - 1);
		if (!DIRECTIVE.test(text.slice(previous, start))) {
			return start;
		}
		start = previous;
	}
	return start;
}

/**
 * Where a statement added after this one goes: the end of its line, except where that would step
 * outside the block it lives in. `function f() { a(); }` ends its only statement's line after the
 * closing brace, and inserting there would put the new statement outside the function entirely.
 */
function insertionPointAfter(text: string, span: SourceSpan, context: StatementContext): number {
	const at = endOfLine(text, span);
	// blockEnd is past the closing brace, so anything from the brace onwards is already outside.
	if (at >= context.blockEnd - 1) {
		return span.end;
	}
	// Where another statement shares the line, the end of the line is after that one too, and the
	// user asked to come after this statement rather than after its neighbour.
	return /^[ \t\r]*(\/\/[^\n]*)?$/.test(text.slice(span.end, at)) ? at : span.end;
}

/**
 * The end of the line a statement finishes on. Any carriage return belongs to the line ending that
 * follows, so an insertion goes in front of it.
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
	// Every span in this drawing is an offset into the text it was made from. Against any other
	// text those offsets address whatever now happens to sit there, and the edit lands on the
	// wrong statement while still parsing perfectly well.
	if (checksumOf(text) !== blueprint.checksum) {
		return { ok: false, reason: 'the file changed since this drawing was made' };
	}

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
	if (syntaxErrors(applied.text, blueprint.fileName) > syntaxErrors(text, blueprint.fileName)) {
		return { ok: false, reason: 'that edit would not leave the file parsing' };
	}
	return plan;
}

/**
 * Parsed as whatever the file actually is. A `.tsx` file read as `.ts` reports errors on every tag,
 * so a guard that ignored the extension would compare noise against noise and wave everything
 * through - while refusing the legal `.tsx` edits it misread.
 */
function syntaxErrors(text: string, fileName: string): number {
	const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKindOf(fileName));
	return (source as ts.SourceFile & { parseDiagnostics?: readonly unknown[] }).parseDiagnostics?.length ?? 0;
}

function scriptKindOf(fileName: string): ts.ScriptKind {
	if (fileName.endsWith('.tsx')) { return ts.ScriptKind.TSX; }
	if (fileName.endsWith('.jsx')) { return ts.ScriptKind.JSX; }
	if (fileName.endsWith('.js') || fileName.endsWith('.mjs') || fileName.endsWith('.cjs')) { return ts.ScriptKind.JS; }
	return ts.ScriptKind.TS;
}

/**
 * The name in an expression that some node further down the file is the one to hand out, if there
 * is one. Only names the graph itself introduces are considered: everything else - imports, fields,
 * whatever the file already had - is none of this canvas's business.
 */
function laterProducer(blueprint: Blueprint, text: string, before: number): string | undefined {
	const names = new Set(text.match(/[A-Za-z_$][\w$]*/g) ?? []);
	for (const node of blueprint.nodes) {
		if (node.kind === 'entry' || node.span.start < before) {
			continue;
		}
		for (const pin of node.outputs) {
			if (pin.kind === 'data' && pin.name && names.has(pin.name)) {
				return pin.name;
			}
		}
	}
	return undefined;
}

/** Where a statement sits, as far as anything editing it needs to care. */
interface StatementContext {
	/** It is the entire body of an `if`, loop or `with` written without braces. */
	readonly braceless: boolean;
	/** The end of the block it lives in, past which an insertion would leave the function. */
	readonly blockEnd: number;
}

function contextOf(text: string, fileName: string, span: SourceSpan): StatementContext {
	const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKindOf(fileName));
	let found: StatementContext = { braceless: false, blockEnd: text.length };

	const visit = (node: ts.Node): void => {
		if (node.getStart(source) === span.start && node.getEnd() === span.end && ts.isStatement(node)) {
			const parent = node.parent;
			const braceless = !!parent && !ts.isBlock(node) && (
				(ts.isIfStatement(parent) && (parent.thenStatement === node || parent.elseStatement === node)) ||
				(ts.isIterationStatement(parent, false) && parent.statement === node) ||
				(ts.isWithStatement(parent) && parent.statement === node)
			);
			let block: ts.Node | undefined = parent;
			while (block && !ts.isBlock(block) && !ts.isSourceFile(block) && !ts.isCaseClause(block) && !ts.isDefaultClause(block)) {
				block = block.parent;
			}
			found = { braceless, blockEnd: block ? block.getEnd() : text.length };
			return;
		}
		ts.forEachChild(node, visit);
	};
	ts.forEachChild(source, visit);
	return found;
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
			// A name that is introduced further down the file parses perfectly well here and then
			// fails the moment the line runs, which is exactly the kind of break the parser cannot
			// see. The graph knows which node hands out which name, so it can say no.
			const tooLate = laterProducer(blueprint, edit.text, node.span.start);
			if (tooLate) {
				return { ok: false, reason: `${tooLate} does not exist yet at this point` };
			}
			return { ok: true, edits: [{ start: pin.span.start, end: pin.span.end, newText: edit.text }] };
		}

		case 'setNote': {
			// A note is the file's own comment, so writing one writes a comment: over the one that
			// is there, or on a new line above the statement, indented to match it.
			const written = edit.text.trim();
			if (node.note) {
				return {
					ok: true,
					edits: [written === ''
						? clearNote(text, node.note.span)
						: { start: node.note.span.start, end: node.note.span.end, newText: commentText(written, node.note.span, text) }],
				};
			}
			if (written === '') {
				return { ok: false, reason: 'there is no comment here to clear' };
			}
			const lineStart = lineStartOf(text, node.span.start);
			const indent = indentOf(text, node.span.start);
			return { ok: true, edits: [{ start: lineStart, end: lineStart, newText: `${indent}// ${written}${lineEndingOf(text)}` }] };
		}

		case 'remove': {
			return { ok: true, edits: [removalOf(text, blueprint.fileName, node.span)] };
		}

		case 'insertAfter': {
			if (edit.text.trim() === '') {
				return { ok: false, reason: 'nothing to insert' };
			}
			const context = contextOf(text, blueprint.fileName, node.span);
			if (context.braceless) {
				return { ok: false, reason: 'that statement is the whole body of a branch written without braces' };
			}
			const at = insertionPointAfter(text, node.span, context);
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
			const anchorContext = contextOf(text, blueprint.fileName, anchor.span);
			if (anchorContext.braceless) {
				return { ok: false, reason: 'the target is the whole body of a branch written without braces' };
			}
			const removal = removalOf(text, blueprint.fileName, node.span);
			const at = insertionPointAfter(text, anchor.span, anchorContext);
			if (at >= removal.start && at <= removal.end) {
				return { ok: false, reason: 'that would move a node inside itself' };
			}
			// The canvas draws a wire from whatever gives this node its values. Moving it above one
			// of those would break the wire on screen while leaving the file parsing perfectly.
			const producer = blueprint.wires.find(wire =>
				wire.kind === 'data' && wire.to.node === node.id
				&& (findNode(blueprint, wire.from.node)?.span.start ?? -1) >= at);
			if (producer) {
				const name = findNode(blueprint, producer.from.node)?.title ?? producer.from.node;
				return { ok: false, reason: `that would put it above ${name}, which it reads from` };
			}

			const body = text.slice(node.span.start, node.span.end);
			return {
				ok: true,
				edits: sortEdits([
					removal,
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
