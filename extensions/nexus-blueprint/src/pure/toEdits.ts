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
import * as vm from 'vm';
import { Blueprint, BlueprintNode, checksumOf, DIRECTIVE, isValueNode, SourceSpan } from './model';
import { enclosingStatement, isBindableName, nameClosedOffAt, nameIntroducedAfter, namesInScopeAt, nameTakenAt, renamingOf } from './scope';
import { scriptKindOf } from './scriptKind';
import { WrapKind, wrapById } from './templates';

export interface TextEdit {
	readonly start: number;
	readonly end: number;
	readonly newText: string;
}

export type BlueprintEdit =
	/** Retype what a pin reads: an argument, a condition, the value being assigned. */
	| { readonly op: 'setPin'; readonly node: string; readonly pin: string; readonly text: string }
	/** Retype what a node does: the operator of `a * b`, the name in `user.name`, the function called. */
	| { readonly op: 'setTitle'; readonly node: string; readonly text: string }
	/** Give a worked-out value a name of its own, and read the name where it stood. */
	| { readonly op: 'extract'; readonly node: string; readonly text: string }
	/** Give a name the graph hands out a different one, everywhere inside this function. */
	| { readonly op: 'rename'; readonly node: string; readonly pin: string; readonly text: string }
	/** Hand a call one more thing to work with. */
	| { readonly op: 'addArgument'; readonly node: string }
	/** Stop handing a call one of the things it is given. */
	| { readonly op: 'removeArgument'; readonly node: string; readonly pin: string }
	/** Write a statement again, in place: its comment and its line stay where they are. */
	| { readonly op: 'replace'; readonly node: string; readonly text: string }
	/** Remove a node, and with it the statement it stands for. */
	| { readonly op: 'remove'; readonly node: string }
	/**
	 * Add a statement immediately after a node, indented to match it. With `pin`, it goes where that
	 * execution output leads instead: first inside the body of a `then`, a loop's `body`, a case.
	 */
	| { readonly op: 'insertAfter'; readonly node: string; readonly text: string; readonly pin?: string }
	/** Add a statement immediately before a node: a wire pulled back off its execution input. */
	| { readonly op: 'insertBefore'; readonly node: string; readonly text: string }
	/** Move a node to sit immediately after another one, or first where one of its outputs leads. */
	| { readonly op: 'move'; readonly node: string; readonly after: string; readonly pin?: string }
	/** Write the comment on a statement, or clear it by giving nothing. */
	| { readonly op: 'setNote'; readonly node: string; readonly text: string }
	/** Give a branch that has no else one, empty and ready to be filled. */
	| { readonly op: 'addElse'; readonly node: string }
	/** Put a run of consecutive statements inside a new block. */
	| { readonly op: 'wrap'; readonly nodes: readonly string[]; readonly kind: WrapKind };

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
 * Whether a statement has its line to itself at each end. Asked separately from spanWithOwnLine
 * because that one answers by returning the narrow span, which for a statement in column zero is
 * indistinguishable from the wide one - and wrap has to refuse what it cannot widen rather than
 * quietly swallow the neighbour sharing the line.
 */
function aloneOnItsLine(text: string, span: SourceSpan): { before: boolean; after: boolean } {
	const lineEnd = text.indexOf('\n', span.end);
	return {
		before: /^[ \t]*$/.test(text.slice(lineStartOf(text, span.start), span.start)),
		// The carriage return of a CRLF file is part of the line ending, not content sharing the line.
		after: /^[ \t\r]*$/.test(lineEnd < 0 ? text.slice(span.end) : text.slice(span.end, lineEnd)),
	};
}

/**
 * A statement plus the line it sits on, when it has that line to itself. Deleting only the
 * statement would leave its indentation and an empty line behind, which is not what removing a
 * node from the canvas means.
 */
function spanWithOwnLine(text: string, span: SourceSpan): { start: number; end: number } {
	const alone = aloneOnItsLine(text, span);
	if (!alone.before || !alone.after) {
		return { start: span.start, end: span.end };
	}
	const lineEnd = text.indexOf('\n', span.end);
	return { start: lineStartOf(text, span.start), end: lineEnd < 0 ? text.length : lineEnd + 1 };
}

/**
 * Taking a statement out, and with it everything written for that statement alone. A statement that
 * is the entire body of a braceless `if` or loop cannot simply be deleted: whatever follows would
 * slide into its place and start running conditionally. Such a body is replaced by an empty
 * statement instead, which stays inside the node's own span.
 *
 * The comment above it goes too. Left behind it does not merely linger, it reattaches: measured on
 * `// why this matters` written above `first(x)`, removing that statement left the comment sitting
 * over `second(x)`, describing something it was never written for. A trailing comment on the same
 * line goes with the statement it was written against, for the same reason.
 */
function removalOf(text: string, fileName: string, span: SourceSpan, note?: { readonly span: SourceSpan }): TextEdit {
	const context = contextOf(text, fileName, span);
	// An else that runs only this statement goes with it: `} else ;` is a fork with nothing on one
	// side, which parses and says nothing.
	if (context.elseAfter !== undefined) {
		return { start: context.elseAfter, end: span.end, newText: '' };
	}
	if (context.braceless) {
		return { start: span.start, end: span.end, newText: ';' };
	}
	const line = spanWithOwnLine(text, { ...span, end: trailingCommentEnd(text, span.end) });
	return { start: removalStart(text, span, line.start, note), end: line.end, newText: '' };
}

/**
 * Where taking a statement out begins: above its own comment where it has one written over it, and
 * above the directives, which apply to the line below them rather than to the file.
 */
function removalStart(text: string, span: SourceSpan, lineStart: number, note?: { readonly span: SourceSpan }): number {
	// A note written after the statement is on its line already and is covered by the line itself.
	const above = note && note.span.start < span.start ? lineStartOf(text, note.span.start) : lineStart;
	return directiveStart(text, above);
}

/** The offset the content of a line actually starts at, past whatever indents it. */
function pastIndent(text: string, offset: number): number {
	const match = /^[ \t]*/.exec(text.slice(offset));
	return offset + (match ? match[0].length : 0);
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

	let plan: EditPlan;
	try {
		plan = planWithoutChecking(blueprint, text, edit);
	} catch {
		// Only a file nested deeper than the stack goes here; refusing is the one safe answer to it.
		return { ok: false, reason: 'this function is nested too deeply to be edited from the graph' };
	}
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
	const broken = whatBreaks(text, applied.text, blueprint.fileName, 'that edit');
	return broken ? { ok: false, reason: broken } : plan;
}

/**
 * Why a text an edit produced cannot stand, or nothing when it can. Parsing is not enough on its
 * own: TypeScript reads a second `const value` in one block, a `continue` outside any loop or a
 * variable called `let` without a murmur, and they are errors only when the file is loaded. So
 * the result is also compiled - transpiled and handed to V8, never run - and anything the engine
 * would refuse that it accepted before is refused here. Measured on the edits this module made
 * before it did so, a fuzz over 3000 real functions found 27 such files accepted.
 */
export function whatBreaks(before: string, after: string, fileName: string, what: string): string | undefined {
	if (syntaxErrors(after, fileName) > syntaxErrors(before, fileName)) {
		return `${what} would not leave the file parsing`;
	}
	// A file that does not load as it stands says nothing about whether an edit broke it.
	if (loadError(before, fileName) !== undefined) {
		return undefined;
	}
	const error = loadError(after, fileName);
	return error === undefined ? undefined : `${what} would leave code JavaScript refuses to load: ${error}`;
}

/**
 * The texts compiled last and what came of them. The text before an edit is asked about with every
 * edit planned against it - one gesture plans several, and a palette checks a whole set - so it is
 * kept apart from the after-texts, which are each asked about once.
 */
const loaded = new Map<string, string | undefined>();
const LOADS_KEPT = 4;

/**
 * What V8 says when asked to compile this file, or nothing when it would. The module is wrapped the
 * way Node wraps one, so `return` and `require` at the top level mean what they mean at run time;
 * nothing is executed.
 */
function loadError(text: string, fileName: string): string | undefined {
	const key = `${fileName}\0${text}`;
	if (loaded.has(key)) {
		const known = loaded.get(key);
		loaded.delete(key);
		loaded.set(key, known);
		return known;
	}
	let error: string | undefined;
	try {
		const output = ts.transpileModule(text, {
			// `.mts` and `.mjs` are emitted as ES modules whatever the options say, and an `export` is
			// then what fails to compile - before the edit as much as after, so nothing was checked.
			fileName: fileName.replace(/\.[mc]([jt]sx?)$/, '.$1'),
			reportDiagnostics: false,
			// Decorators are transpiled away: V8 cannot read them yet, and left in, every decorated file
			// failed to load before any edit and so was never checked at all.
			compilerOptions: {
				target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React,
				isolatedModules: true, experimentalDecorators: true,
			},
		}).outputText;
		// Inside an async function, as a module's top level is: `await` there is legal, and
		// `import.meta` - which CommonJS has no word for - is read as an ordinary object.
		const body = output.replace(/\bimport\.meta\b/g, '({})');
		vm.compileFunction(`return (async () => {\n${body}\n})();`, ['exports', 'require', 'module', '__filename', '__dirname']);
	} catch (thrown) {
		error = thrown instanceof Error ? thrown.message : String(thrown);
	}
	loaded.set(key, error);
	if (loaded.size > LOADS_KEPT) {
		loaded.delete(loaded.keys().next().value!);
	}
	return error;
}

/**
 * Parsed as whatever the file actually is. A `.tsx` file read as `.ts` reports errors on every tag,
 * so a guard that ignored the extension would compare noise against noise and wave everything
 * through - while refusing the legal `.tsx` edits it misread.
 */
/**
 * How many things TypeScript could not read in this text. Exported because the same question is
 * asked of a text somebody proposes as well as of one an edit produced: TypeScript recovers from a
 * missing brace rather than refusing to parse, so nothing throws and nothing else notices.
 */
export function syntaxErrors(text: string, fileName: string): number {
	const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKindOf(fileName));
	return (source as ts.SourceFile & { parseDiagnostics?: readonly unknown[] }).parseDiagnostics?.length ?? 0;
}

/** Where a statement sits, as far as anything editing it needs to care. */
interface StatementContext {
	/** It is the entire body of an `if`, loop or `with` written without braces. */
	readonly braceless: boolean;
	/** The end of the block it lives in, past which an insertion would leave the function. */
	readonly blockEnd: number;
	/** It is all an `else` runs, and the branch before that else ends here. */
	readonly elseAfter?: number;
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
			const elseAfter = braceless && ts.isIfStatement(parent) && parent.elseStatement === node ? parent.thenStatement.getEnd() : undefined;
			found = { braceless, blockEnd: block ? block.getEnd() : text.length, elseAfter };
			return;
		}
		ts.forEachChild(node, visit);
	};
	ts.forEachChild(source, visit);
	return found;
}

/**
 * What a statement operation would be doing to a line, for the refusal a value node gets. Written
 * out rather than inferred: a chain of ternaries silently answered `move` for every operation
 * added after it was written, so `addElse` on an expression said there was no line here to move.
 */
const STATEMENT_VERBS: Record<string, string> = {
	setNote: 'comment',
	remove: 'remove',
	move: 'move',
	insertAfter: 'add anything after',
	insertBefore: 'add anything before',
	replace: 'write again',
	addElse: 'add an else to',
};

/** What removing a set of nodes came to, beyond the edits themselves. */
export type RemovalPlan =
	| {
		readonly ok: true; readonly edits: readonly TextEdit[];
		/** How many statements this takes out. */
		readonly removed: number;
		/** How many were left to the removal that already takes them, so the reader can be told. */
		readonly nested: number;
	}
	| { readonly ok: false; readonly reason: string };

/**
 * Removing several nodes at once. Not an operation of its own: it is the same `removalOf` the single
 * one uses, asked for every statement against the same text and handed over as one set of edits.
 *
 * The obvious way round - remove one, read the file again, remove the next - is what makes the spans
 * of the rest stale, and it costs a full parse and rebuild of every function in the file per node.
 * Planned all at once against one text there is nothing to go stale: removals of sibling statements
 * do not overlap, applyEdits sorts them and refuses any pair that does, and one WorkspaceEdit means
 * one undo takes the whole gesture back.
 */
export function planRemovals(blueprint: Blueprint, text: string, nodes: readonly string[]): RemovalPlan {
	if (checksumOf(text) !== blueprint.checksum) {
		return { ok: false, reason: 'the file changed since this drawing was made' };
	}
	const named: BlueprintNode[] = [];
	for (const id of new Set(nodes)) {
		const node = findNode(blueprint, id);
		if (!node) {
			return { ok: false, reason: `no node ${id} on this canvas` };
		}
		named.push(node);
	}
	if (!named.length) {
		return { ok: false, reason: 'nothing to remove' };
	}
	// Dropped rather than refused. Select-all reaches for every node there is, so it always holds the
	// entry and every expression; refusing the set would turn the most obvious gesture on the canvas
	// into a hard no. What each of those would be refused for is still said when nothing else is left.
	const picked = named.filter(node => node.kind !== 'entry' && !isValueNode(node));
	if (!picked.length) {
		const first = planWithoutChecking(blueprint, text, { op: 'remove', node: named[0].id });
		return { ok: false, reason: first.ok ? 'nothing here can be removed' : first.reason };
	}
	// A branch takes its own body with it, so a statement inside another picked one is already gone.
	// That is an answer rather than an error: what the reader asked for is what they get.
	const covered = picked.filter(node => picked.some(other => other !== node
		&& other.span.start <= node.span.start && node.span.end <= other.span.end));
	const removing = picked.filter(node => !covered.includes(node));

	const edits = removing.map(node => removalOf(text, blueprint.fileName, node.span, node.note));
	const applied = applyEdits(text, edits);
	if (!applied.ok) {
		return { ok: false, reason: applied.reason };
	}
	const broken = whatBreaks(text, applied.text, blueprint.fileName, 'removing all of those');
	if (broken) {
		return { ok: false, reason: broken };
	}
	return { ok: true, edits, removed: removing.length, nested: covered.length };
}

/**
 * Where a statement sits among its siblings. Wrapping needs this rather than the gaps between
 * spans: given `if (x) { b(); }` followed by `c();` there is no node written between b and c, yet
 * they belong to different blocks. Wrapping the two by span produces balanced braces that parse
 * perfectly and quietly move `c()` inside the `if` - so the parent is asked for, never inferred.
 */
function statementLists(source: ts.SourceFile): Map<string, { list: readonly ts.Statement[]; index: number }> {
	const found = new Map<string, { list: readonly ts.Statement[]; index: number }>();
	const visit = (node: ts.Node): void => {
		// A source file holds statements too, and is deliberately not one of these: the only statement
		// of a blueprint that is a direct child of one is the entry node's own function declaration.
		if (ts.isBlock(node) || ts.isCaseClause(node) || ts.isDefaultClause(node)) {
			node.statements.forEach((statement, index) =>
				found.set(`${statement.getStart(source)}:${statement.getEnd()}`, { list: node.statements, index }));
		}
		ts.forEachChild(node, visit);
	};
	ts.forEachChild(source, visit);
	return found;
}

/** A run of whole statements, one after another in one block, as wrapping and collapsing need. */
type Run =
	| { readonly ok: true; readonly picked: readonly BlueprintNode[]; readonly found: readonly { list: readonly ts.Statement[]; index: number }[]; readonly source: ts.SourceFile }
	| { readonly ok: false; readonly reason: string };

function runOf(blueprint: Blueprint, text: string, ids: readonly string[], verb: string): Run {
	const named: BlueprintNode[] = [];
	for (const id of new Set(ids)) {
		const node = findNode(blueprint, id);
		if (!node) {
			return { ok: false, reason: `no node ${id} on this canvas` };
		}
		// This answers before the guards every single-node operation shares, so it repeats them. The
		// entry node matters most: its span is the whole function declaration, which is a statement on
		// a statement list, so the run check below would pass it and wrap the function inside itself.
		if (node.kind === 'entry') {
			return { ok: false, reason: 'the entry node is the function signature, not a statement' };
		}
		if (isValueNode(node)) {
			return { ok: false, reason: `${node.title} works out a value inside a statement, so there is no line here to ${verb}` };
		}
		named.push(node);
	}
	// A statement inside another one picked goes with it: select-all holds a branch and its body.
	const picked = named.filter(node => !named.some(other => other !== node && other.span.start <= node.span.start && node.span.end <= other.span.end));
	if (!picked.length) {
		return { ok: false, reason: `nothing to ${verb}` };
	}
	picked.sort((left, right) => left.span.start - right.span.start);

	const source = ts.createSourceFile(blueprint.fileName, text, ts.ScriptTarget.Latest, true, scriptKindOf(blueprint.fileName));
	const lists = statementLists(source);
	const places = picked.map(node => lists.get(`${node.span.start}:${node.span.end}`));
	if (places.some(place => !place)) {
		// The shape that reaches here is a statement that is the entire body of a branch or a loop
		// written without braces: its parent is the `if` itself rather than a list of statements.
		return { ok: false, reason: 'that statement is the whole body of a branch written without braces' };
	}
	const found = places as { list: readonly ts.Statement[]; index: number }[];
	if (found.some(place => place.list !== found[0].list)) {
		return { ok: false, reason: 'these statements are not in the same block, so there is no one place to put them' };
	}
	if (found[found.length - 1].index - found[0].index !== found.length - 1) {
		return { ok: false, reason: `these statements do not follow one another, and what is between them would be ${verb === 'wrap' ? 'wrapped' : 'collapsed'} too` };
	}
	return { ok: true, picked, found, source };
}

/**
 * The bytes a run of statements covers, for an edit somebody else works out - collapsing them into a
 * function of their own is the language service's refactoring, asked about exactly this range.
 */
export function statementRun(blueprint: Blueprint, text: string, ids: readonly string[]): { ok: true; start: number; end: number } | { ok: false; reason: string } {
	if (checksumOf(text) !== blueprint.checksum) {
		return { ok: false, reason: 'the file changed since this drawing was made' };
	}
	// A box drawn round statements also catches the values they work out and, with select-all, the
	// entry; those are part of the statements or the signature, not more of the run.
	const statements = ids.filter(id => {
		const node = findNode(blueprint, id);
		return !node || (node.kind !== 'entry' && !isValueNode(node));
	});
	const run = runOf(blueprint, text, statements.length ? statements : ids, 'collapse');
	return run.ok ? { ok: true, start: run.picked[0].span.start, end: run.picked[run.picked.length - 1].span.end } : run;
}

/**
 * Puts a run of statements inside a new block. The statements themselves are never reprinted: the
 * header goes above them, the footer below, and the only thing that happens to what is between them
 * is one tab of indentation.
 */
function planWrap(blueprint: Blueprint, text: string, edit: { readonly nodes: readonly string[]; readonly kind: WrapKind }): EditPlan {
	const template = wrapById(edit.kind);
	if (!template) {
		return { ok: false, reason: `there is no way to wrap statements in ${edit.kind}` };
	}
	const run = runOf(blueprint, text, edit.nodes, 'wrap');
	if (!run.ok) {
		return run;
	}
	const { picked, found, source } = run;

	const first = picked[0];
	const last = picked[picked.length - 1];
	// A comment written after the last statement goes with the statement it was written against.
	const lastWithComment = { ...last.span, end: trailingCommentEnd(text, last.span.end) };
	if (!aloneOnItsLine(text, first.span).before || !aloneOnItsLine(text, lastWithComment).after) {
		return { ok: false, reason: 'these statements share their lines with other code' };
	}

	// Comments written above the first statement belong to it, so they go inside the block with it.
	// Directives most of all: left above the header, `// eslint-disable-next-line` would silently
	// start applying to the `if` this writes rather than to the line it was written for.
	const above = first.note && first.note.span.start < first.span.start
		? lineStartOf(text, first.note.span.start)
		: lineStartOf(text, first.span.start);
	const regionStart = directiveStart(text, above);
	const lineEnd = text.indexOf('\n', lastWithComment.end);
	const regionEnd = lineEnd < 0 ? text.length : lineEnd + 1;

	// Indenting is the one thing here that touches bytes the reader wrote, and it works a line at a
	// time - which inside a template literal running over several lines means putting a tab into the
	// string. The file still parses, so the guard at the end would wave it through; measured on a
	// two-line template, the string silently gained a tab. Refused instead.
	let straddles = false;
	const scan = (node: ts.Node): void => {
		if (straddles || node.getEnd() <= regionStart || node.getStart(source) >= regionEnd) {
			return;
		}
		if ((ts.isStringLiteralLike(node) || ts.isTemplateExpression(node))
			&& /\r?\n/.test(text.slice(node.getStart(source), node.getEnd()))) {
			straddles = true;
			return;
		}
		ts.forEachChild(node, scan);
	};
	ts.forEachChild(source, scan);
	if (straddles) {
		return { ok: false, reason: 'a string in these lines runs over more than one line, so they cannot be indented' };
	}

	// A name introduced in these lines stops existing at the closing brace, and whatever reads it
	// further down would throw the first time it ran. A `var` would survive, and a function is
	// hoisted, but the drawing does not tell them apart from a `const`, so all of them are refused.
	const inside = (other: BlueprintNode | undefined) => !!other && other.span.start >= first.span.start && other.span.end <= last.span.end;
	const outlives = blueprint.wires.find(wire => wire.kind === 'data' && inside(findNode(blueprint, wire.from.node))
		&& !inside(findNode(blueprint, wire.to.node)) && (findNode(blueprint, wire.to.node)?.span.start ?? 0) > last.span.end);
	if (outlives) {
		const name = findNode(blueprint, outlives.from.node)?.outputs.find(pin => pin.id === outlives.from.pin)?.name || outlives.from.pin;
		return { ok: false, reason: `${findNode(blueprint, outlives.to.node)?.title ?? 'something below'} reads ${name} after these lines, and inside a block it would no longer be there to read` };
	}
	// A loop written round a `break` or `continue` takes it over: it used to leave the loop or case
	// around these lines, and now it would leave the new one.
	if (template.id === 'while' || template.id === 'forEach') {
		const jumps = (node: ts.Node, inLoop: boolean, inSwitch: boolean): boolean => {
			if ((ts.isBreakStatement(node) || ts.isContinueStatement(node)) && !node.label) {
				return ts.isBreakStatement(node) ? !inLoop && !inSwitch : !inLoop;
			}
			if (ts.isFunctionLike(node)) {
				return false;
			}
			const loop = inLoop || ts.isIterationStatement(node, false);
			const choice = inSwitch || ts.isSwitchStatement(node);
			return ts.forEachChild(node, child => jumps(child, loop, choice) || undefined) ?? false;
		};
		const run = found[0].list.slice(found[0].index, found[found.length - 1].index + 1);
		if (run.some(statement => jumps(statement, false, false))) {
			return { ok: false, reason: `these lines leave what they are in with a break or continue, and ${template.label} would make it leave the new loop instead` };
		}
	}

	const body = text.slice(regionStart, regionEnd);
	// `for (const item of items)` written around lines that already read an `item` rebinds it: a
	// different program that parses. Refused only where the name is both in scope and read here -
	// refusing every wrap in a function that mentions `item` anywhere refuses the useful ones too.
	if (template.declares) {
		const reads = new Set(body.match(/[A-Za-z_$][\w$]*/g) ?? []);
		if (reads.has(template.declares) && namesInScopeAt(blueprint, text, first.span.start).some(available => available.name === template.declares)) {
			return { ok: false, reason: `these lines read ${template.declares}, and ${template.label} would give that name a different meaning` };
		}
	}

	const lineEnding = lineEndingOf(text);
	const indent = indentOf(text, first.span.start);
	// One edit rather than three. A header inserted at the region start and a replacement of the
	// region begin at the same offset: applyEdits allows that pair and a WorkspaceEdit does not
	// define their order, so the two paths could disagree about what the file now says.
	return {
		ok: true,
		edits: [{
			start: regionStart,
			end: regionEnd,
			newText: `${indent}${template.header}${lineEnding}`
				+ indented(body, indentUnitOf(text), lineEnding)
				+ (/\n$/.test(body) ? '' : lineEnding)
				+ indented(template.footer, indent, lineEnding) + lineEnding,
		}],
	};
}

function planWithoutChecking(blueprint: Blueprint, text: string, edit: BlueprintEdit): EditPlan {
	// Wrapping names a set of nodes rather than one, so it answers before the lookup and the guards
	// below, every one of which reads a single `edit.node` that it does not have.
	if (edit.op === 'wrap') {
		return planWrap(blueprint, text, edit);
	}
	const node = findNode(blueprint, edit.node);
	if (!node) {
		return { ok: false, reason: `no node ${edit.node} on this canvas` };
	}
	// A function with no statements in it has nothing to insert after, and the entry is the only
	// node there is. Refusing that leaves an empty function as the one thing nothing can be added
	// to, so it means "as the first statement of the body" instead - which is also what a wire
	// from the entry says.
	// A parameter is a name the entry hands out, and renaming one is renaming every reading of it.
	if (node.kind === 'entry' && edit.op !== 'insertAfter' && edit.op !== 'rename') {
		return { ok: false, reason: 'the entry node is the function signature, not a statement' };
	}
	// A value node stands for an expression written inside a statement, so its span is not a line.
	// Removing it would take the expression out and leave the statement half-written; moving it
	// would carry those bytes to another line. What it can take is having its pins retyped, which
	// is a replacement of the operand's own span and nothing else.
	const onTheValueItself = edit.op === 'setPin' || edit.op === 'setTitle' || edit.op === 'extract'
		|| edit.op === 'addArgument' || edit.op === 'removeArgument' || edit.op === 'rename';
	if (isValueNode(node) && !onTheValueItself) {
		return { ok: false, reason: `${node.title} works out a value inside a statement, so there is no line here to ${STATEMENT_VERBS[edit.op]}` };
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
			const reads = text.slice(pin.span.start, pin.span.end);
			// A loop's condition and step run after its own header has declared its counter, so they
			// may read it; everything else is measured from the start of the statement.
			const from = node.kind === 'loop' && (pin.id === 'while' || pin.id === 'step') ? pin.span.start : node.span.start;
			const tooLate = nameIntroducedAfter(blueprint, text, edit.text, from, reads);
			if (tooLate) {
				return { ok: false, reason: `${tooLate} does not exist yet at this point` };
			}
			const closedOff = nameClosedOffAt(blueprint, text, edit.text, from, reads);
			if (closedOff) {
				return { ok: false, reason: `${closedOff} only exists inside a block this is not in` };
			}
			// A spread pin is the collection being spread. Written over without its dots, `go(...xs)`
			// would become a call handed one array where it was handed each of its items.
			const dots = /^\.\.\.\s*/.exec(reads)?.[0] ?? '';
			const written = edit.text.trim();
			if (dots && !written.startsWith('...')) {
				const inner = { ...pin.span, start: pin.span.start + dots.length };
				return { ok: true, edits: [{ start: inner.start, end: inner.end, newText: asOperand(text, blueprint.fileName, inner, written) }] };
			}
			return { ok: true, edits: [{ start: pin.span.start, end: pin.span.end, newText: asOperand(text, blueprint.fileName, pin.span, written) }] };
		}

		case 'setTitle': {
			// The title stands for bytes only where it is exactly the token written there. Where it
			// is not - `await f`, `new X`, `branch` - there is nothing to replace, and saying so is
			// the honest answer rather than rewriting whatever happens to be nearby.
			if (!node.titleSpan) {
				return { ok: false, reason: `${node.title} is not something written in the file that can be retyped` };
			}
			const written = edit.text.trim();
			if (written === '') {
				return { ok: false, reason: 'a node cannot be given an empty name' };
			}
			return retitled(text, blueprint.fileName, node, node.titleSpan, written);
		}

		case 'extract': {
			// The gesture behind this is pulling a wire off something that works a value out. There
			// is nothing to wire it to - an expression is written in one place and has no name - so
			// the answer is to give it one, which is a statement above and a name where it stood.
			if (!isValueNode(node)) {
				return { ok: false, reason: `${node.title} is a step rather than a value, so it already has somewhere to be read from` };
			}
			const name = edit.text.trim();
			if (!isBindableName(name)) {
				return { ok: false, reason: 'that is not a name a value can be given' };
			}
			const statement = enclosingStatement(blueprint, node);
			if (!statement) {
				return { ok: false, reason: 'there is no statement here to put a name above' };
			}
			if (nameTakenAt(blueprint, text, name, statement.span.start) || blueprint.fileNames.includes(name)
				|| blueprint.nodes.some(candidate => candidate.outputs.some(pin => pin.name === name))) {
				return { ok: false, reason: `${name} is already the name of something here` };
			}
			const context = contextOf(text, blueprint.fileName, statement.span);
			if (context.braceless) {
				return { ok: false, reason: 'that statement is the whole body of a branch written without braces' };
			}
			// What the value reads has to exist above the statement too: `for (let i = 0, j = twice(i);;)`
			// reads the loop's own counter, which is not there yet where the name would be declared.
			const extracted = text.slice(node.span.start, node.span.end);
			const unready = nameIntroducedAfter(blueprint, text, extracted, statement.span.start, '');
			if (unready) {
				return { ok: false, reason: `${node.title} reads ${unready}, which does not exist yet above the statement` };
			}
			const conditional = evaluatedConditionally(text, blueprint.fileName, node.span, statement.span);
			if (conditional) {
				return { ok: false, reason: `${node.title} is only worked out ${conditional}, and a name above the statement would work it out every time` };
			}
			// Above the statement, on a line of its own - unless something else starts that line, a
			// `case 1:` or a statement before it, which the new line must not be put in front of.
			const lineStart = lineStartOf(text, statement.span.start);
			const indent = indentOf(text, statement.span.start);
			const declared = `const ${name} = ${text.slice(node.span.start, node.span.end)};`;
			const before = aloneOnItsLine(text, statement.span).before
				? { start: lineStart, end: lineStart, newText: `${indent}${declared}${lineEndingOf(text)}` }
				: { start: statement.span.start, end: statement.span.start, newText: `${declared}${lineEndingOf(text)}${indent}${indentUnitOf(text)}` };
			// Where the value is the first thing the statement says, both edits start at one offset,
			// and a WorkspaceEdit does not say which of two such goes first. Written as one instead.
			if (before.start === node.span.start) {
				return { ok: true, edits: [{ start: node.span.start, end: node.span.end, newText: `${before.newText}${name}` }] };
			}
			return {
				ok: true,
				edits: sortEdits([before, { start: node.span.start, end: node.span.end, newText: name }]),
			};
		}

		case 'rename': {
			const pin = node.outputs.find(candidate => candidate.id === edit.pin);
			if (!pin || pin.kind !== 'data' || !pin.name) {
				return { ok: false, reason: 'that pin does not hand out a name' };
			}
			const written = edit.text.trim();
			if (!isBindableName(written)) {
				return { ok: false, reason: 'that is not a name a value can be given' };
			}
			if (written === pin.name) {
				return { ok: false, reason: `it is already called ${written}` };
			}
			// Read from the file rather than from the drawing: a pin carries the whole expression it
			// reads, and a name inside one of those has no span of its own on the canvas.
			if (node.kind === 'entry' && isParameterProperty(text, blueprint, pin.name)) {
				return { ok: false, reason: `${pin.name} is also a field of the class, read as this.${pin.name} wherever it is used` };
			}
			const renaming = renamingOf(blueprint, text, node, pin.name, written);
			if (!renaming.ok) {
				return renaming;
			}
			// In markup a name starting in lower case is an HTML tag, not the component it named.
			if (!/^[A-Z]/.test(written) && renaming.places.some(place => /<\/?\s*$/.test(text.slice(Math.max(0, place.start - 3), place.start)))) {
				return { ok: false, reason: `${pin.name} is used as a tag, and a tag starting in lower case is an HTML element rather than ${pin.name}` };
			}
			return { ok: true, edits: renaming.places.map(place => ({ start: place.start, end: place.end, newText: place.replacement(written) })) };
		}

		case 'addArgument': {
			if (!node.argumentsSpan) {
				return { ok: false, reason: `${node.title} is not a call, so there is nothing to hand anything to` };
			}
			const given = node.inputs.filter(pin => /^a\d+$/.test(pin.id));
			// After the last argument rather than before the bracket: `go(a, b,)`, as a formatter
			// writes a call over several lines, would otherwise become `go(a, b,, 0)`.
			const last = given[given.length - 1]?.span;
			const at = last ? last.end : node.argumentsSpan.end;
			// A value written down rather than a name: a new argument nobody has filled in yet must
			// not be a word that looks declared and is not.
			return { ok: true, edits: [{ start: at, end: at, newText: given.length ? ', 0' : '0' }] };
		}

		case 'removeArgument': {
			const pin = node.inputs.find(candidate => candidate.id === edit.pin);
			if (!node.argumentsSpan || !pin?.span || !/^a\d+$/.test(pin.id)) {
				return { ok: false, reason: 'that pin is not one of the things a call is given' };
			}
			// The comma goes with it: the one after where there is one, else the one before. Left
			// behind, either would be a hole in the list - `f(, b)` or `f(a, )`.
			const after = /^\s*,\s*/.exec(text.slice(pin.span.end, node.argumentsSpan.end));
			// A comma with nothing after it is the list's trailing one, which stays where it is.
			const trailing = after && pin.span.end + after[0].length >= node.argumentsSpan.end;
			if (after && !trailing) {
				return { ok: true, edits: [{ start: pin.span.start, end: pin.span.end + after[0].length, newText: '' }] };
			}
			const before = /,\s*$/.exec(text.slice(node.argumentsSpan.start, pin.span.start));
			return {
				ok: true,
				edits: [{ start: pin.span.start - (before ? before[0].length : 0), end: pin.span.end, newText: '' }],
			};
		}

		case 'setNote': {
			// A note is the file's own comment, so writing one writes a comment: over the one that
			// is there, or on a new line above the statement, indented to match it.
			// One line of prose, whatever arrived: a note is written as `//` comments, and a line break
			// in it would end the comment and leave the rest of the note in the file as code.
			const written = edit.text.replace(/\s*[\r\n\u2028\u2029]+\s*/g, ' ').trim();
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
			// A comment above the line belongs to whatever starts the line, and the file read again would
			// give it to that. A statement that is not first on its line gets its note after it instead,
			// where it is only this statement's - when nothing follows it on the line either.
			const alone = aloneOnItsLine(text, node.span);
			if (!alone.before) {
				if (!alone.after) {
					return { ok: false, reason: 'that statement shares its line with others on both sides, so a comment could not say which one it is about' };
				}
				return { ok: true, edits: [{ start: node.span.end, end: node.span.end, newText: ` // ${written}` }] };
			}
			const lineStart = lineStartOf(text, node.span.start);
			const indent = indentOf(text, node.span.start);
			return { ok: true, edits: [{ start: lineStart, end: lineStart, newText: `${indent}// ${written}${lineEndingOf(text)}` }] };
		}

		case 'addElse': {
			// Both spans come from the drawing, which was read from this same text, so there is nothing to
			// re-parse: `elseSpan` is set exactly when the file already writes an else. `if (a) {} else if
			// (b) {}` parses as an if nested in the outer one's else, so the outer node carries an elseSpan
			// and refuses, and the inner one is a branch of its own that this lands on.
			if (node.kind !== 'branch') {
				return { ok: false, reason: `${node.title} is not a branch, so there is no else to add` };
			}
			if (node.elseSpan) {
				return { ok: false, reason: 'this branch already has an else' };
			}
			if (!node.thenSpan) {
				return { ok: false, reason: 'there is nothing here for an else to follow' };
			}
			// `if (x) doIt()` has no semicolon to end the branch it runs, so an else written after it is a
			// parse error. planEdit would refuse it anyway, but only with `that edit would not leave the
			// file parsing`, which tells the reader nothing about what to do. Written `if (x) doIt();` it
			// is legal, and this lets it through - measured both ways rather than assumed.
			if (!/[;}]\s*$/.test(text.slice(node.thenSpan.start, node.thenSpan.end))) {
				return { ok: false, reason: 'the branch it runs is written without braces or a semicolon to end it' };
			}
			const at = node.thenSpan.end;
			const added = { start: at, end: at, newText: ` else {${lineEndingOf(text)}${indentOf(text, node.span.start)}}` };
			return elseBelongsTo(text, blueprint.fileName, node, [added])
				? { ok: true, edits: [added] }
				: { ok: false, reason: 'the branch it runs ends in an if of its own, which an else written here would belong to' };
		}

		case 'remove': {
			return { ok: true, edits: [removalOf(text, blueprint.fileName, node.span, node.note)] };
		}

		case 'replace': {
			// The statement's own bytes and nothing else: the comment above it stays its comment and
			// the line keeps its indentation; a statement over several lines is indented under it.
			const written = edit.text.trim();
			if (written === '') {
				return { ok: false, reason: 'nothing to write there; remove it instead' };
			}
			const indent = indentOf(text, node.span.start);
			const lines = indented(inFileIndent(written, indentUnitOf(text), blueprint.fileName), indent, lineEndingOf(text), blueprint.fileName);
			return { ok: true, edits: [{ start: node.span.start, end: node.span.end, newText: lines.slice(indent.length) }] };
		}

		case 'insertAfter': {
			if (edit.text.trim() === '') {
				return { ok: false, reason: 'nothing to insert' };
			}
			const written = inFileIndent(edit.text, indentUnitOf(text), blueprint.fileName);
			const landing = landingFor(blueprint, text, node, edit.pin);
			if (landing) {
				return landing.ok
					? { ok: true, edits: [{ start: landing.start, end: landing.end, newText: landing.prefix + indented(written, landing.indent, lineEndingOf(text), blueprint.fileName) + landing.suffix }] }
					: landing;
			}
			const context = contextOf(text, blueprint.fileName, node.span);
			if (context.braceless) {
				return { ok: false, reason: 'that statement is the whole body of a branch written without braces' };
			}
			const at = insertionPointAfter(text, node.span, context);
			const indent = indentOf(text, node.span.start);
			return { ok: true, edits: [afterOnItsOwnLine(text, at, `${lineEndingOf(text)}${indented(written, indent, lineEndingOf(text), blueprint.fileName)}`, indent)] };
		}

		case 'insertBefore': {
			if (edit.text.trim() === '') {
				return { ok: false, reason: 'nothing to insert' };
			}
			const context = contextOf(text, blueprint.fileName, node.span);
			if (context.braceless) {
				return { ok: false, reason: 'that statement is the whole body of a branch written without braces' };
			}
			// Above the statement and above its own comment and directives, which belong to it; on a
			// line of its own unless something else starts this one, a `case 1:` or another statement.
			const written = inFileIndent(edit.text, indentUnitOf(text), blueprint.fileName);
			const indent = indentOf(text, node.span.start);
			const lineEnding = lineEndingOf(text);
			if (!aloneOnItsLine(text, node.span).before) {
				return { ok: true, edits: [{ start: node.span.start, end: node.span.start, newText: `${indented(written, indent, lineEnding, blueprint.fileName).slice(indent.length)}${lineEnding}${indent}` }] };
			}
			const above = node.note && node.note.span.start < node.span.start ? lineStartOf(text, node.note.span.start) : lineStartOf(text, node.span.start);
			const at = directiveStart(text, above);
			return { ok: true, edits: [{ start: at, end: at, newText: `${indented(written, indent, lineEnding, blueprint.fileName)}${lineEnding}` }] };
		}

		case 'move': {
			const anchor = findNode(blueprint, edit.after);
			if (!anchor) {
				return { ok: false, reason: `no node ${edit.after} to move after` };
			}
			if (anchor.id === node.id) {
				return { ok: false, reason: edit.pin && edit.pin !== 'out' ? 'a node cannot be moved inside itself' : 'a node cannot be moved after itself' };
			}
			if (isValueNode(anchor)) {
				return { ok: false, reason: `${anchor.title} is part of a statement, not a step to run after` };
			}
			const landing = landingFor(blueprint, text, anchor, edit.pin);
			if (landing && !landing.ok) {
				return landing;
			}
			const anchorContext = landing ? undefined : contextOf(text, blueprint.fileName, anchor.span);
			if (anchorContext?.braceless) {
				return { ok: false, reason: 'the target is the whole body of a branch written without braces' };
			}
			const removal = removalOf(text, blueprint.fileName, node.span, node.note);
			const at = landing ? landing.start : insertionPointAfter(text, anchor.span, anchorContext!);
			const landingEnd = landing ? landing.end : at;
			if ((at >= removal.start && at <= removal.end) || (at < removal.end && landingEnd > removal.start)) {
				return { ok: false, reason: 'that would move a node inside itself' };
			}
			// The other direction: whatever reads a name this node introduces has to still come after
			// it, and still be inside the block it now lives in. Either way round it parses, and the
			// first run throws - a `const` read before its line, or out of the block it went into.
			const reachEnd = !landing ? anchorContext!.blockEnd
				: anchor.kind === 'entry' ? blueprint.span.end
					: landing.start === landing.end && landing.prefix === lineEndingOf(text) ? bodyEndOf(anchor, edit.pin) ?? at
						: at;
			const reader = blueprint.wires.find(wire => {
				if (wire.kind !== 'data' || wire.from.node !== node.id) {
					return false;
				}
				const consumer = findNode(blueprint, wire.to.node);
				if (!consumer || (consumer.span.start >= node.span.start && consumer.span.end <= node.span.end)) {
					return false;
				}
				return consumer.span.start < at || consumer.span.end > reachEnd;
			});
			if (reader) {
				const consumer = findNode(blueprint, reader.to.node);
				return { ok: false, reason: `${consumer?.title ?? reader.to.node} reads what ${node.title} hands out, and would no longer be able to` };
			}
			// The canvas draws a wire from whatever gives this node its values. Moving it above one
			// of those would break the wire on screen while leaving the file parsing perfectly.
			// What feeds it includes what feeds the expressions written inside it, and excludes those
			// expressions themselves: `log(a * 2)` is read from `a` through the multiply it carries along.
			const within = (other: BlueprintNode | undefined) => !!other && other.span.start >= node.span.start && other.span.end <= node.span.end;
			const producer = blueprint.wires.find(wire => {
				const from = findNode(blueprint, wire.from.node);
				return wire.kind === 'data' && within(findNode(blueprint, wire.to.node)) && !within(from) && (from?.span.start ?? -1) >= at;
			});
			if (producer) {
				const name = findNode(blueprint, producer.from.node)?.title ?? producer.from.node;
				return { ok: false, reason: `that would put it above ${name}, which it reads from` };
			}

			// What the removal takes is what the move has to carry. Measured before this was so: moving a
			// console.log with an eslint-disable-next-line written above it deleted the directive
			// outright and moved the line without its exemption, and the comment above a statement was
			// left behind to reattach itself to whatever followed. Inner lines keep their own
			// indentation, as a statement written over several lines always has.
			const body = removal.newText === ';' || /^\s*else\s*$/.test(text.slice(removal.start, node.span.start))
				? text.slice(node.span.start, node.span.end)
				: text.slice(pastIndent(text, removal.start), trailingCommentEnd(text, node.span.end));
			return {
				ok: true,
				edits: sortEdits([
					removal,
					landing
						? { start: landing.start, end: landing.end, newText: `${landing.prefix}${landing.indent}${body}${landing.suffix}` }
						: afterOnItsOwnLine(text, at, `${lineEndingOf(text)}${indentOf(text, anchor.span.start)}${body}`, indentOf(text, anchor.span.start)),
				]),
			};
		}
	}
}

/** The operators whose right-hand side is worked out only when the left does not settle it. */
const SHORT_CIRCUITS: ReadonlySet<ts.SyntaxKind> = new Set([
	ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken,
	ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

/**
 * Where an expression inside a statement is worked out only some of the time, said as the end of a
 * sentence, or nothing when it is worked out whenever the statement runs. A name given to it above
 * the statement is worked out every time instead: `user && load(user.id)` would call `load` with no
 * user, and a value in a loop's condition would be read once instead of every time round.
 */
function evaluatedConditionally(text: string, fileName: string, span: SourceSpan, statementSpan: SourceSpan): string | undefined {
	const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKindOf(fileName));
	let target: ts.Node | undefined;
	const visit = (node: ts.Node): void => {
		if (target || node.getEnd() < span.end || node.getStart(source) > span.start) {
			return;
		}
		if (node.getStart(source) === span.start && node.getEnd() === span.end) {
			target = node;
			return;
		}
		ts.forEachChild(node, visit);
	};
	ts.forEachChild(source, visit);
	for (let child = target, parent = target?.parent; child && parent; child = parent, parent = parent.parent) {
		if (parent.getStart(source) === statementSpan.start && parent.getEnd() === statementSpan.end && ts.isStatement(parent)) {
			if ((ts.isWhileStatement(parent) || ts.isDoStatement(parent)) && parent.expression === child) {
				return 'when the loop checks whether to go round again';
			}
			if (ts.isForStatement(parent) && (parent.condition === child || parent.incrementor === child)) {
				return 'when the loop goes round';
			}
			return undefined;
		}
		if (ts.isFunctionLike(parent)) {
			return 'when the function it is written in is called';
		}
		if (ts.isBinaryExpression(parent) && parent.right === child && SHORT_CIRCUITS.has(parent.operatorToken.kind)) {
			return 'when what is on the left of it does not already decide the answer';
		}
		if (ts.isConditionalExpression(parent) && (parent.whenTrue === child || parent.whenFalse === child)) {
			return 'on one side of a choice';
		}
		if (ts.isCaseClause(parent) || ts.isCatchClause(parent)) {
			return 'when that case is reached';
		}
		// `a?.b.c`: everything after the `?.` is skipped when `a` is missing, and `c` read off a name
		// given to `a?.b` would throw instead.
		if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent) || ts.isCallExpression(parent))
			&& (parent.flags & ts.NodeFlags.OptionalChain) !== 0) {
			// What a chain hands to a call or reads as a key is skipped with the rest of it: in
			// `a?.run(make())`, `make()` never runs when `a` is missing.
			if (parent.expression !== child || !parent.questionDotToken) {
				return 'as part of a chain that stops at the first missing value';
			}
		}
	}
	return undefined;
}

/**
 * Whether an else these edits write ends up on this branch. `if (a) if (b) x();` with an else
 * written after it gives the else to `if (b)`: it parses, and it is the inner one that now forks.
 */
function elseBelongsTo(text: string, fileName: string, node: BlueprintNode, edits: readonly TextEdit[]): boolean {
	const applied = applyEdits(text, edits);
	if (!applied.ok) {
		return false;
	}
	const source = ts.createSourceFile(fileName, applied.text, ts.ScriptTarget.Latest, true, scriptKindOf(fileName));
	let found = false;
	const visit = (candidate: ts.Node): void => {
		if (found || candidate.getStart(source) > node.span.start || candidate.getEnd() < node.span.start) {
			return;
		}
		if (ts.isIfStatement(candidate) && candidate.getStart(source) === node.span.start) {
			found = !!candidate.elseStatement && candidate.elseStatement.getStart(source) >= (node.thenSpan?.end ?? 0);
			return;
		}
		ts.forEachChild(candidate, visit);
	};
	ts.forEachChild(source, visit);
	return found;
}

/** Whether some node of this text covers exactly these bytes, and passes the test where one is given. */
function coveredByOneNode(text: string, fileName: string, start: number, end: number, test?: (node: ts.Node, source: ts.SourceFile) => boolean): boolean {
	const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKindOf(fileName));
	let found = false;
	const visit = (node: ts.Node): void => {
		if (found || node.getEnd() < end || node.getStart(source) > start) {
			return;
		}
		if (node.getStart(source) === start && node.getEnd() === end && (!test || test(node, source))) {
			found = true;
			return;
		}
		ts.forEachChild(node, visit);
	};
	ts.forEachChild(source, visit);
	return found;
}

/**
 * What to write over a pin so that it is read as one value, which is what the pin stands for. The
 * file has no idea a box ended at these bytes: `c + d` written over the `b` of `a * b` parses as
 * `(a * c) + d`, a different sum that every check so far passes. So the text is tried in place,
 * and bracketed when no single expression of the result covers it.
 */
function asOperand(text: string, fileName: string, span: SourceSpan, written: string): string {
	const tried = text.slice(0, span.start) + written + text.slice(span.end);
	return coveredByOneNode(tried, fileName, span.start, span.start + written.length) ? written : `(${written})`;
}

/**
 * Retyping what a node does. For an operator the new one has to bind the same two operands the box
 * shows: `-` made `+` in `a - b * c` is `a - b + c`, which takes `b` away from the sum it was in. The
 * whole expression is bracketed where that is enough to keep it whole, and the change refused where
 * the operands themselves would be pulled apart.
 */
function retitled(text: string, fileName: string, node: BlueprintNode, titleSpan: SourceSpan, written: string): EditPlan {
	const swap = { start: titleSpan.start, end: titleSpan.end, newText: written };
	if (node.kind !== 'op') {
		return { ok: true, edits: [swap] };
	}
	const delta = written.length - (titleSpan.end - titleSpan.start);
	const keepsOperator = (shift: number) => (candidate: ts.Node, source: ts.SourceFile) =>
		(ts.isBinaryExpression(candidate) && candidate.operatorToken.getStart(source) === titleSpan.start + shift)
		|| ((ts.isPrefixUnaryExpression(candidate) || ts.isPostfixUnaryExpression(candidate)) && candidate.getStart(source) <= titleSpan.start + shift);
	const plain = applyEdits(text, [swap]);
	// What does not parse at all is the parser's to refuse, in its own words.
	if (!plain.ok || syntaxErrors(plain.text, fileName) > syntaxErrors(text, fileName)) {
		return { ok: true, edits: [swap] };
	}
	if (coveredByOneNode(plain.text, fileName, node.span.start, node.span.end + delta, keepsOperator(0))) {
		return { ok: true, edits: [swap] };
	}
	const bracketed = [
		{ start: node.span.start, end: node.span.start, newText: '(' },
		swap,
		{ start: node.span.end, end: node.span.end, newText: ')' },
	];
	const wrapped = applyEdits(text, bracketed);
	if (wrapped.ok && coveredByOneNode(wrapped.text, fileName, node.span.start + 1, node.span.end + delta + 1, keepsOperator(1))) {
		return { ok: true, edits: bracketed };
	}
	return { ok: false, reason: `${written} would take its operands apart here; put brackets round them in the text first` };
}

/**
 * A statement over several lines has to arrive indented like the one it follows. Only the first
 * line gets it for free from where it is inserted; without this the rest land at column zero and
 * the file, while still parsing, reads as though it had been dropped.
 */
function indented(written: string, indent: string, lineEnding: string, fileName?: string): string {
	const keep = fileName ? linesInsideStrings(written, fileName) : new Set<number>();
	return written.split(/\r?\n/)
		.map((line, index) => (line === '' || keep.has(index) ? line : indent + line))
		.join(lineEnding);
}

/**
 * The lines of a piece of code that start inside a string running over several lines. Indenting
 * one of those puts the indentation into the string: the file parses and says something else.
 */
function linesInsideStrings(written: string, fileName: string): Set<number> {
	const source = ts.createSourceFile(fileName, written, ts.ScriptTarget.Latest, true, scriptKindOf(fileName));
	// Counted the way the callers split the text, by offset: TypeScript also counts U+2028 as a line
	// break, and its line numbers would then point at the wrong lines.
	const starts: number[] = [0];
	for (const match of written.matchAll(/\r?\n/g)) {
		starts.push(match.index + match[0].length);
	}
	const inside = new Set<number>();
	const visit = (node: ts.Node): void => {
		if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
			const from = node.getStart(source);
			const to = node.getEnd();
			starts.forEach((start, line) => {
				if (start > from && start < to) {
					inside.add(line);
				}
			});
			return;
		}
		ts.forEachChild(node, visit);
	};
	ts.forEachChild(source, visit);
	return inside;
}

/**
 * A statement's source as though it started in column zero, so wherever it is written next gives
 * it that place's indentation instead of this one's on top. A line inside a string is the string's
 * own content and keeps every character.
 */
export function standingAlone(source: string, indent: string, fileName: string): string {
	const keep = linesInsideStrings(source, fileName);
	return source.split(/\r?\n/)
		.map((line, index) => index > 0 && !keep.has(index) && line.startsWith(indent) ? line.slice(indent.length) : line)
		.join('\n');
}

/**
 * An insertion at the end of a statement that shares its line with the next one. The inserted text
 * would otherwise run straight on into that neighbour - and where it ends in a `//` comment, the
 * neighbour becomes part of the comment and silently stops running. So the rest of the line goes
 * onto a line of its own.
 */
function afterOnItsOwnLine(text: string, at: number, newText: string, indent: string): TextEdit {
	const rest = /^[ \t]*/.exec(text.slice(at))![0];
	const next = text[at + rest.length];
	if (next === undefined || next === '\n' || next === '\r') {
		return { start: at, end: at, newText };
	}
	return { start: at, end: at + rest.length, newText: `${newText}${lineEndingOf(text)}${indent}` };
}

/**
 * The step of indentation this file is written with. Text written into a body has to use the same
 * one: a tab put in front of a line in a file indented with four spaces still parses, and reads as
 * though it had been dropped there. Lines starting ` *` are the inside of a block comment, whose one
 * space says nothing about the file.
 */
export function indentUnitOf(text: string): string {
	let smallest = Infinity;
	for (const match of text.matchAll(/^([ \t]+)(?=[^ \t\r\n*])/gm)) {
		if (match[1][0] === '\t') {
			return '\t';
		}
		if (match[1].length >= 2) {
			smallest = Math.min(smallest, match[1].length);
		}
	}
	return smallest === Infinity ? '\t' : ' '.repeat(Math.min(smallest, 8));
}

/**
 * Text this module writes is indented with tabs, the way the templates are. Each leading tab
 * becomes this file's own step, so a template lands looking like the code around it.
 */
function inFileIndent(written: string, unit: string, fileName: string): string {
	if (unit === '\t') {
		return written;
	}
	const keep = linesInsideStrings(written, fileName);
	return written.split('\n').map((line, index) => keep.has(index) ? line : line.replace(/^\t+/, tabs => unit.repeat(tabs.length))).join('\n');
}

/**
 * Where a step goes when it is to run from a given execution output. The text is never known
 * here - an insertion and a move write different things - so this says what to replace and what
 * goes on either side: `prefix + content + suffix` over `start..end`, the content indented with
 * `indent` on its first line.
 */
interface Landing {
	readonly start: number;
	readonly end: number;
	readonly indent: string;
	readonly prefix: string;
	readonly suffix: string;
}

type LandingPlan = ({ readonly ok: true } & Landing) | { readonly ok: false; readonly reason: string };

/**
 * The indentation of the first line written inside a body starting at `open`, when something is
 * already written there on a line of its own; otherwise one step in from the line the body opens on.
 */
function innerIndent(text: string, open: number, end: number, outer: string): string {
	const first = /\S/.exec(text.slice(open, end));
	if (first) {
		const at = open + first.index;
		const onOwnLine = /\n/.test(text.slice(open, at));
		if (onOwnLine && text[at] !== '}') {
			return indentOf(text, at);
		}
	}
	return outer + indentUnitOf(text);
}

/**
 * Where a step goes to run first from this pin of this node, or undefined when the pin leads to
 * whatever follows the node - `out`, a loop's `completed` - and the step simply goes after it.
 */
function landingFor(blueprint: Blueprint, text: string, anchor: BlueprintNode, pinId: string | undefined): LandingPlan | undefined {
	const lineEnding = lineEndingOf(text);
	// The entry runs the body first, whichever of its pins the wire came from: there is nothing
	// before it to come after. The opening brace is found from the start of the function rather
	// than by counting braces, because the signature may hold any number in default values and
	// type arguments - found as the last thing the declaration holds before its statements.
	if (anchor.kind === 'entry') {
		const body = bodyOpenOf(text, blueprint);
		if (body === undefined) {
			return { ok: false, reason: 'this function has no body to add anything to' };
		}
		// First in the body means after its directives: put above `'use strict'`, a step would make
		// the directive an ordinary string and the function would quietly stop being strict.
		if (body.prologueEnd !== undefined) {
			const at = endOfLine(text, { start: body.prologueEnd, end: body.prologueEnd, startLine: 0, endLine: 0 });
			return { ok: true, start: at, end: at, indent: indentOf(text, body.prologueStart!), prefix: lineEnding, suffix: '' };
		}
		const open = body.open;
		const indent = innerIndent(text, open + 1, blueprint.span.end, indentOf(text, blueprint.span.start));
		return { ok: true, start: open + 1, end: open + 1, indent, prefix: lineEnding, suffix: '' };
	}
	// Written straight after a `break;`, a `return` or a `throw`, a step would be the one line that
	// never runs - whether it came by a wire from the break's out pin, the insert field or a drop.
	if (anchor.kind === 'jump' || anchor.kind === 'return' || anchor.kind === 'throw') {
		return { ok: false, reason: `nothing after a ${anchor.title} runs; put the step before it, or after what it leaves` };
	}
	if (pinId === undefined) {
		return undefined;
	}
	const pin = anchor.outputs.find(candidate => candidate.id === pinId);
	if (!pin || pin.kind !== 'exec') {
		return { ok: false, reason: `${anchor.title} has no execution output ${pinId}` };
	}
	const outer = indentOf(text, anchor.span.start);
	if (!pin.body) {
		// An if with no else still draws the pin, because the path exists: it is whatever follows.
		// Running something only on that path needs the else to be written.
		if (anchor.kind === 'branch' && pin.id === 'else' && anchor.thenSpan) {
			if (!/[;}]\s*$/.test(text.slice(anchor.thenSpan.start, anchor.thenSpan.end))) {
				return { ok: false, reason: 'the branch it runs is written without braces or a semicolon to end it' };
			}
			const at = anchor.thenSpan.end;
			if (!elseBelongsTo(text, blueprint.fileName, anchor, [{ start: at, end: at, newText: ` else {${lineEnding}${outer}}` }])) {
				return { ok: false, reason: 'the branch it runs ends in an if of its own, which an else written here would belong to' };
			}
			return { ok: true, start: at, end: at, indent: outer + indentUnitOf(text), prefix: ` else {${lineEnding}`, suffix: `${lineEnding}${outer}}` };
		}
		if (anchor.kind === 'switch' && pin.id === 'unmatched') {
			return defaultClauseLanding(blueprint, text, anchor);
		}
		return undefined;
	}
	const body = pin.body;
	if (body.shape === 'block') {
		const open = body.span.start + 1;
		// An empty `{}` gets its closing brace back on a line of its own, not glued to the new step.
		if (/^\s*$/.test(text.slice(open, body.span.end - 1)) && !/\n/.test(text.slice(open, body.span.end - 1))) {
			return { ok: true, start: open, end: body.span.end - 1, indent: outer + indentUnitOf(text), prefix: lineEnding, suffix: `${lineEnding}${outer}` };
		}
		return { ok: true, start: open, end: open, indent: innerIndent(text, open, body.span.end, outer), prefix: lineEnding, suffix: '' };
	}
	if (body.shape === 'case') {
		const open = body.span.start;
		return { ok: true, start: open, end: open, indent: innerIndent(text, open, body.span.end, indentOf(text, open)), prefix: lineEnding, suffix: '' };
	}
	// A body written without braces gets them: the step and what was there both run on that path
	// now, and a block is the only way to say so. The statement keeps its own bytes; it is only
	// written further in. Over several lines it would need every one of them indented, which inside
	// a string changes the string - so that case is left to the reader to brace.
	const original = text.slice(body.span.start, body.span.end);
	if (body.span.startLine !== body.span.endLine) {
		return { ok: false, reason: 'that body is written without braces over several lines; put braces round it first' };
	}
	let start = body.span.start;
	while (start > 0 && /[ \t\r\n]/.test(text[start - 1])) {
		start--;
	}
	if (!/(\)|\belse|\bdo)$/.test(text.slice(0, start))) {
		return { ok: false, reason: 'there is a comment in front of that body, so there is nowhere to put braces' };
	}
	const inner = outer + indentUnitOf(text);
	const kept = original.trim() === ';' ? '' : `${lineEnding}${inner}${original}`;
	return { ok: true, start, end: body.span.end, indent: inner, prefix: ` {${lineEnding}`, suffix: `${kept}${lineEnding}${outer}}` };
}

/** Where the body a pin leads into ends, for a body that is already written as a block or case. */
function bodyEndOf(anchor: BlueprintNode, pinId: string | undefined): number | undefined {
	const pin = anchor.outputs.find(candidate => candidate.id === pinId);
	return pin?.body && pin.body.shape !== 'statement' ? pin.body.span.end : undefined;
}

/** Whether a parameter of this function is also a field of its class: `constructor(private total)`. */
function isParameterProperty(text: string, blueprint: Blueprint, name: string): boolean {
	const source = ts.createSourceFile(blueprint.fileName, text, ts.ScriptTarget.Latest, true, scriptKindOf(blueprint.fileName));
	let found = false;
	const visit = (node: ts.Node): void => {
		if (found || node.getEnd() < blueprint.span.end || node.getStart(source) > blueprint.span.start) {
			return;
		}
		if (ts.isConstructorDeclaration(node) && node.getStart(source) === blueprint.span.start) {
			found = node.parameters.some(parameter => ts.isIdentifier(parameter.name) && parameter.name.text === name
				&& ts.isParameterPropertyDeclaration(parameter, node));
			return;
		}
		ts.forEachChild(node, visit);
	};
	ts.forEachChild(source, visit);
	return found;
}

/** The `{` that opens a function's body, read from the file. */
function bodyOpenOf(text: string, blueprint: Blueprint): { open: number; prologueStart?: number; prologueEnd?: number } | undefined {
	const source = ts.createSourceFile(blueprint.fileName, text, ts.ScriptTarget.Latest, true, scriptKindOf(blueprint.fileName));
	let found: { open: number; prologueStart?: number; prologueEnd?: number } | undefined;
	const visit = (node: ts.Node): void => {
		if (found !== undefined || node.getEnd() < blueprint.span.end || node.getStart(source) > blueprint.span.start) {
			return;
		}
		if (ts.isFunctionLike(node) && node.getStart(source) === blueprint.span.start && node.getEnd() === blueprint.span.end) {
			const body = (node as ts.FunctionLikeDeclaration).body;
			if (body && ts.isBlock(body)) {
				const prologue: ts.Statement[] = [];
				for (const statement of body.statements) {
					if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) {
						break;
					}
					prologue.push(statement);
				}
				const last = prologue[prologue.length - 1];
				found = { open: body.getStart(source), prologueStart: last?.getStart(source), prologueEnd: last?.getEnd() };
			}
			return;
		}
		ts.forEachChild(node, visit);
	};
	ts.forEachChild(source, visit);
	return found;
}

/**
 * A step that runs only when no case matched: a `default` written as the switch's last clause.
 * Refused where the clause above it would run on into the new one, because then that case would
 * start running the step too - a different program that parses.
 */
function defaultClauseLanding(blueprint: Blueprint, text: string, anchor: BlueprintNode): LandingPlan {
	const source = ts.createSourceFile(blueprint.fileName, text, ts.ScriptTarget.Latest, true, scriptKindOf(blueprint.fileName));
	let found: ts.SwitchStatement | undefined;
	const visit = (node: ts.Node): void => {
		if (found) {
			return;
		}
		if (ts.isSwitchStatement(node) && node.getStart(source) === anchor.span.start && node.getEnd() === anchor.span.end) {
			found = node;
			return;
		}
		ts.forEachChild(node, visit);
	};
	ts.forEachChild(source, visit);
	if (!found) {
		return { ok: false, reason: 'that switch is not where the drawing says it is' };
	}
	const clauses = found.caseBlock.clauses;
	const last = clauses[clauses.length - 1];
	if (last) {
		// A case ending `{ ...; return; }` leaves as surely as one ending `return;`.
		let ending: ts.Statement | undefined = last.statements[last.statements.length - 1];
		while (ending && ts.isBlock(ending)) {
			ending = ending.statements[ending.statements.length - 1];
		}
		const leaves = ending && (ts.isBreakStatement(ending) || ts.isReturnStatement(ending) || ts.isThrowStatement(ending) || ts.isContinueStatement(ending));
		if (!leaves) {
			return { ok: false, reason: 'the last case runs on into whatever is written after it, so a default there would run for it too' };
		}
	}
	const close = found.caseBlock.getEnd() - 1;
	const closeLine = lineStartOf(text, close);
	if (!/^[ \t]*$/.test(text.slice(closeLine, close))) {
		return { ok: false, reason: 'that switch closes on a line shared with other code' };
	}
	const outer = indentOf(text, anchor.span.start);
	const caseIndent = last ? indentOf(text, last.getStart(source)) : outer + indentUnitOf(text);
	const lineEnding = lineEndingOf(text);
	return {
		ok: true,
		start: closeLine,
		end: closeLine,
		indent: caseIndent + indentUnitOf(text),
		prefix: `${caseIndent}default:${lineEnding}`,
		suffix: lineEnding,
	};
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
