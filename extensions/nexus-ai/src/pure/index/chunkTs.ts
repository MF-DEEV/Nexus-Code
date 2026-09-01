/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Cutting TypeScript and JavaScript where their author already cut them.
//
// One declaration is one piece. That is the whole idea, and it buys two things a line window cannot:
// the piece has a name, so a result list reads as a list of things rather than a list of line
// ranges; and the piece is semantically whole, so the vector that stands for it stands for one idea
// instead of the average of the end of one function and the start of the next.
//
// A declaration's leading comment goes in with it. That is not tidiness - a doc comment is the only
// prose in a source file, it is written in the vocabulary a person would ask a question in, and it is
// therefore the single most valuable text in the chunk for closing the gap between "authenticate a
// user" and `verifyCredentials`.
//
// Where a declaration is too big, this departs from Continue on purpose. Their trick is to keep an
// oversized class as one chunk by replacing its method bodies with `{ ... }`, which is a good idea
// for an index that stores its own text. This index does not: it stores a path and a line range and
// re-reads the file at answer time, so that a snippet can never disagree with the file on disk. A
// collapsed class has no line range - it is text that appears nowhere - so a chunk of it would be
// found and then quoted as something else. Instead an oversized class contributes its declaration
// line, and each member becomes a piece named `Class.member`. The name is what the collapse was
// really buying, and this way it is carried on every member rather than on one chunk.

import * as ts from 'typescript';
import { Chunk, ChunkKind, MAX_BLOCK_CHARS, OVERSIZE_TOLERANCE, chunkLines, fileSymbol, linesOf } from './chunkModel';

/**
 * The language a file name stands for.
 *
 * Copied from nexus-blueprint rather than imported: that module is another extension, compiled from
 * its own rootDir into its own out directory, and neither build graph expresses a dependency between
 * them. Six lines of duplication is the smaller of the two problems.
 *
 * Measured there on `function host(total) { return <div className={total}>{total}</div>; }` in a
 * `.jsx` file: read as TS it has 4 parse errors, read as JSX it has none.
 */
export function scriptKindOf(fileName: string): ts.ScriptKind {
	if (/\.tsx$/i.test(fileName)) { return ts.ScriptKind.TSX; }
	if (/\.jsx$/i.test(fileName)) { return ts.ScriptKind.JSX; }
	if (/\.[mc]?js$/i.test(fileName)) { return ts.ScriptKind.JS; }
	return ts.ScriptKind.TS;
}

const OVERSIZE = MAX_BLOCK_CHARS * OVERSIZE_TOLERANCE;

/**
 * Whether the parser actually understood the file.
 *
 * TypeScript's parser recovers rather than failing, which is right for an editor and wrong here: fed
 * something that is not the language at all it returns a tree of fragments, one or more per line, and
 * following that tree produces a pile of overlapping one-line pieces that stand for nothing anybody
 * wrote. A file with syntax errors is better cut into windows, where at least the words are right.
 *
 * `parseDiagnostics` is not on the public type, and asking for it this way is deliberate: the
 * alternative is a full `ts.Program`, which needs a host, a config and every file this one imports.
 */
function parsed(source: ts.SourceFile): boolean {
	const diagnostics = (source as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics;
	return diagnostics === undefined || diagnostics.length === 0;
}

export function chunkTypeScript(path: string, text: string): Chunk[] {
	const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKindOf(path));
	if (source.statements.length === 0 || !parsed(source)) {
		return [];
	}

	const lines = linesOf(text);
	const chunks: Chunk[] = [];
	const lineAt = (position: number) => source.getLineAndCharacterOfPosition(Math.min(position, text.length)).line + 1;

	// Imports are one piece, not one each. On their own they are a dozen postings of pure noise;
	// together they are a decent summary of what a file is about, and that is worth one chunk.
	let importsFrom: ts.Node | undefined;
	let importsTo: ts.Node | undefined;
	const flushImports = () => {
		if (!importsFrom || !importsTo) {
			return;
		}
		add(chunks, 'imports', 'lines', lineAt(importsFrom.getStart(source, true)), lineAt(importsTo.getEnd() - 1), lines);
		importsFrom = undefined;
		importsTo = undefined;
	};

	for (const statement of source.statements) {
		if (ts.isImportDeclaration(statement) || ts.isImportEqualsDeclaration(statement)) {
			importsFrom ??= statement;
			importsTo = statement;
			continue;
		}
		flushImports();
		emit(statement, undefined, source, lines, lineAt, chunks);
	}
	flushImports();

	return coalesce(chunks, lines);
}

/**
 * Fold neighbouring pieces back together while they still fit.
 *
 * Following the syntax exactly produces a lot of two-line pieces - a run of module constants, the
 * properties of an interface - and each one of those is a row in a result list, a vector whose
 * meaning is `readonly name: string`, and a posting list entry, for no gain at all. Anything that
 * fits inside one block is better read as one block, so adjacent pieces are merged up to the same
 * limit that split them. The gaps between them come back in, which is the second reason to do this:
 * a blank line or a comment sitting between two declarations belonged to neither and was being lost.
 *
 * The names all survive, joined, because the symbol field is weighted heavily in the lexical index
 * and a merged piece should still be findable by any of the things inside it.
 */
function coalesce(chunks: readonly Chunk[], lines: readonly string[]): Chunk[] {
	const out: Chunk[] = [];
	for (const chunk of chunks) {
		const last = out[out.length - 1];
		if (last) {
			const endLine = Math.max(last.endLine, chunk.endLine);
			const text = lines.slice(last.startLine - 1, endLine).join('\n');
			// Size is the only reason to merge, and it is also the only reason not to. The slices of
			// one enormous line all carry that line's number, and merging them because they overlap
			// would put the whole line back together - which is the one thing slicing it was for.
			if (text.length <= MAX_BLOCK_CHARS) {
				out[out.length - 1] = {
					symbol: joinSymbols(last.symbol, chunk.symbol),
					kind: last.kind === chunk.kind ? last.kind : 'lines',
					startLine: last.startLine,
					endLine,
					text,
				};
				continue;
			}
		}
		out.push(chunk);
	}
	return out;
}

const SYMBOL_CHARS = 80;

function joinSymbols(left: string, right: string): string {
	if (left === right || left.endsWith('…')) {
		return left;
	}
	const joined = `${left}, ${right}`;
	return joined.length <= SYMBOL_CHARS ? joined : `${left}, …`;
}

function add(into: Chunk[], symbol: string, kind: ChunkKind, startLine: number, endLine: number, lines: readonly string[]): void {
	if (endLine < startLine) {
		return;
	}
	const body = lines.slice(startLine - 1, endLine);
	if (body.join('').trim() === '') {
		return;
	}
	into.push({ symbol, kind, startLine, endLine, text: body.join('\n') });
}

function emit(
	node: ts.Node,
	parent: string | undefined,
	source: ts.SourceFile,
	lines: readonly string[],
	lineAt: (position: number) => number,
	chunks: Chunk[],
): void {
	const start = startWithComment(node, source);
	const end = node.getEnd();
	const own = nameOf(node, source);
	const symbol = parent && own ? `${parent}.${own}` : (own || parent || fileSymbol(source.fileName));
	const kind = kindOf(node);
	const startLine = lineAt(start);
	const endLine = lineAt(Math.max(start, end - 1));

	if (end - start <= OVERSIZE) {
		add(chunks, symbol, kind, startLine, endLine, lines);
		return;
	}

	const members = membersOf(node);
	if (members && members.length > 0) {
		// The declaration line itself, down to the first thing inside it: `export class Foo extends
		// Bar {`. Real text at real coordinates, so it re-reads as what it was indexed as.
		add(chunks, symbol, kind, startLine, Math.max(startLine, lineAt(members[0].getStart(source, true)) - 1), lines);
		for (const member of members) {
			emit(member, symbol, source, lines, lineAt, chunks);
		}
		return;
	}

	// A single oversized function or statement. Its own lines, windowed, keeping its name on every
	// piece so a hit halfway down a long function still says what it is halfway down.
	for (const piece of chunkLines(symbol, lines.slice(startLine - 1, endLine), startLine)) {
		chunks.push({ ...piece, kind });
	}
}

/**
 * Where a declaration starts, counting the comment above it as part of it.
 *
 * `getStart(source, true)` covers a JSDoc block and nothing else, which is not enough in a codebase
 * whose house style writes its explanations as runs of `//` lines. That prose is the most valuable
 * text in the file for this purpose - it is the only part written in the words a question would be
 * asked in - so a comment run touching the declaration goes in with it.
 *
 * Touching is the whole rule, and a blank line is what breaks it: a comment separated from the
 * declaration by an empty line is about the section, not about the thing below it. It is the same
 * rule the Blueprint drawing uses to decide whether a comment is a note on one node.
 */
function startWithComment(node: ts.Node, source: ts.SourceFile): number {
	const withJsDoc = node.getStart(source, true);
	const ranges = ts.getLeadingCommentRanges(source.text, node.getFullStart());
	if (!ranges || ranges.length === 0) {
		return withJsDoc;
	}

	let start = withJsDoc;
	for (let at = ranges.length - 1; at >= 0; at--) {
		const range = ranges[at];
		if (range.pos >= start) {
			continue;
		}
		// At most one line ending between this comment and what follows it. Two is a blank line.
		const between = source.text.slice(range.end, start);
		if (between.trim() !== '' || (between.match(/\n/g) ?? []).length > 1) {
			break;
		}
		start = range.pos;
	}
	return start;
}

/** The declarations a node contains, where splitting it means splitting into those. */
function membersOf(node: ts.Node): readonly ts.Node[] | undefined {
	if (ts.isClassDeclaration(node) || ts.isClassExpression(node) || ts.isInterfaceDeclaration(node)) {
		return node.members;
	}
	if (ts.isEnumDeclaration(node)) {
		return node.members;
	}
	if (ts.isModuleDeclaration(node) && node.body && ts.isModuleBlock(node.body)) {
		return node.body.statements;
	}
	return undefined;
}

function kindOf(node: ts.Node): ChunkKind {
	if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node)
		|| ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
		return 'function';
	}
	if (ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isEnumDeclaration(node)
		|| ts.isTypeAliasDeclaration(node) || ts.isModuleDeclaration(node)) {
		return 'class';
	}
	if (ts.isVariableStatement(node)) {
		const first = node.declarationList.declarations[0];
		const initializer = first?.initializer;
		return initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) ? 'function' : 'lines';
	}
	return 'lines';
}

/** What a declaration is called, as it is written. Empty where it has no name of its own. */
function nameOf(node: ts.Node, source: ts.SourceFile): string {
	if (ts.isConstructorDeclaration(node)) {
		return 'constructor';
	}
	if (ts.isVariableStatement(node)) {
		const first = node.declarationList.declarations[0];
		return first ? first.name.getText(source) : '';
	}
	if (ts.isExportAssignment(node)) {
		return 'default';
	}
	const named = node as ts.Node & { name?: ts.Node };
	if (named.name) {
		try {
			return named.name.getText(source);
		} catch {
			// A synthesised name has no text in this file. It has no useful label either.
		}
	}
	return '';
}
