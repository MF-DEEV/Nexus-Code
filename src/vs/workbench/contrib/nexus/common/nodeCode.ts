/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** Where a node's ports came from: a parse of the file, a guess from its text, or the reader. */
export type NodeCodePortsSource = 'parsed' | 'guessed' | 'manual';

/** A range of code collapsed into a visual node, with the data it consumes and produces. */
export interface INodeCode {
	readonly id: string;
	name: string;
	startLineNumber: number;
	endLineNumber: number;
	inputs: string[];
	outputs: string[];
	collapsed: boolean;
	/** The lines the node covered when last seen, which is how it finds them after the file changes. */
	text?: string;
	/** Absent in nodes stored before ports were parsed, which were all guessed. */
	ports?: NodeCodePortsSource;
}

/** The data flowing in and out of a code range, as inferred from its surroundings. */
export interface INodeCodePorts {
	readonly inputs: string[];
	readonly outputs: string[];
}

export interface INodeCodeLines {
	readonly startLineNumber: number;
	readonly endLineNumber: number;
}

/** Whether `outer` holds every line of `inner` and more: a node can sit inside another. */
export function containsLines(outer: INodeCodeLines, inner: INodeCodeLines): boolean {
	return outer.startLineNumber <= inner.startLineNumber
		&& inner.endLineNumber <= outer.endLineNumber
		&& (outer.startLineNumber !== inner.startLineNumber || outer.endLineNumber !== inner.endLineNumber);
}

/** Whether two ranges share lines without one holding the other, or are the same lines. */
export function crossesLines(a: INodeCodeLines, b: INodeCodeLines): boolean {
	return a.startLineNumber <= b.endLineNumber
		&& b.startLineNumber <= a.endLineNumber
		&& !containsLines(a, b)
		&& !containsLines(b, a);
}

/** The innermost node holding each node, by id; a node at the top level has none. */
export function parentsOf<T extends INodeCodeLines & { readonly id: string }>(nodes: readonly T[]): Map<string, T | undefined> {
	const parents = new Map<string, T | undefined>();
	for (const node of nodes) {
		let parent: T | undefined;
		for (const other of nodes) {
			if (containsLines(other, node) && (!parent || containsLines(parent, other))) {
				parent = other;
			}
		}
		parents.set(node.id, parent);
	}
	return parents;
}

/** How a node stands to the currently selected one. */
export type NodeCodeRelation = 'none' | 'selected' | 'upstream' | 'downstream';

/** The ports a node shares with the selected one, and on which side of it they sit. */
export interface INodeCodeRelation {
	readonly relation: NodeCodeRelation;
	readonly matchedPorts: ReadonlySet<string>;
}

export const NO_RELATION: INodeCodeRelation = { relation: 'none', matchedPorts: new Set() };

function intersect(left: readonly string[], right: readonly string[]): Set<string> {
	const other = new Set(right);
	return new Set(left.filter(name => other.has(name)));
}

/**
 * Relates a node to the selected one by the names crossing their boundaries: a node that reads
 * what the selection produces sits downstream, one that produces what the selection reads sits
 * upstream. The selected node reports every name that takes part in either direction.
 */
export function relateNodes(node: INodeCode, selected: INodeCode | undefined, all: readonly INodeCode[]): INodeCodeRelation {
	if (!selected) {
		return NO_RELATION;
	}

	if (node.id === selected.id) {
		const matchedPorts = new Set<string>();
		for (const other of all) {
			if (other.id === selected.id || nested(other, selected)) {
				continue;
			}
			for (const name of intersect(selected.outputs, other.inputs)) {
				matchedPorts.add(name);
			}
			for (const name of intersect(selected.inputs, other.outputs)) {
				matchedPorts.add(name);
			}
		}
		return { relation: 'selected', matchedPorts };
	}

	// A node and one inside it share their data by being the same code, not by passing it on.
	if (nested(node, selected)) {
		return NO_RELATION;
	}

	const consumes = intersect(node.inputs, selected.outputs);
	if (consumes.size > 0) {
		return { relation: 'downstream', matchedPorts: consumes };
	}

	const produces = intersect(node.outputs, selected.inputs);
	if (produces.size > 0) {
		return { relation: 'upstream', matchedPorts: produces };
	}

	return NO_RELATION;
}

function nested(a: INodeCodeLines, b: INodeCodeLines): boolean {
	return containsLines(a, b) || containsLines(b, a);
}

const IDENTIFIER = /(\.\s*)?\b([A-Za-z_$][\w$]*)\b/g;

const DECLARATION_PATTERNS = [
	/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g,
	/\b(?:function|class)\s+([A-Za-z_$][\w$]*)/g,
	/\b(?:const|let|var)\s*\{([^}]*)\}/g,
	/\b(?:const|let|var)\s*\[([^\]]*)\]/g,
	// The languages Node-Code does not parse fall back to this: Lua's locals and functions,
	// and the definitions of Ruby, Perl, Kotlin, Swift and the like.
	/\blocal\s+(?:function\s+)?([A-Za-z_$][\w$]*(?:\s*,\s*[A-Za-z_$][\w$]*)*)/g,
	/\b(?:def|fn|func|fun|sub|proc)\s+([A-Za-z_$][\w$]*)/g,
];

/**
 * `name = value` at the start of a line, which is how most scripting languages make a variable -
 * and also how every language changes one. It declares only a name the code above never mentions.
 */
const ASSIGNMENT = /^[ \t]*([A-Za-z_$][\w$]*)[ \t]*=(?!=)/gm;

const KEYWORDS = new Set([
	'await', 'async', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
	'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if',
	'implements', 'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null', 'package', 'private',
	'protected', 'public', 'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try',
	'typeof', 'undefined', 'var', 'void', 'while', 'with', 'yield', 'of', 'as', 'from', 'type',
	'string', 'number', 'boolean', 'any', 'unknown', 'never', 'readonly', 'console',
]);

/** Words that are keywords only in some languages, and an ordinary name in others. */
const KEYWORDS_BY_LANGUAGE: Readonly<Record<string, readonly string[]>> = {
	lua: ['local', 'end', 'then', 'nil', 'not', 'and', 'or', 'elseif', 'repeat', 'until', 'goto', 'self', 'print'],
	ruby: ['def', 'end', 'then', 'nil', 'not', 'and', 'or', 'elsif', 'unless', 'until', 'begin', 'rescue', 'ensure', 'self', 'puts', 'module', 'require'],
	python: ['def', 'None', 'True', 'False', 'pass', 'lambda', 'not', 'and', 'or', 'elif', 'self', 'print', 'global', 'nonlocal', 'is', 'raise', 'except'],
	shellscript: ['then', 'fi', 'elif', 'done', 'esac', 'local', 'echo', 'export'],
	perl: ['my', 'our', 'sub', 'unless', 'until', 'elsif', 'print', 'use'],
	kotlin: ['fun', 'val', 'is', 'when', 'object', 'it'],
	swift: ['func', 'guard', 'self', 'inout', 'some'],
	php: ['echo', 'array', 'fn', 'self', 'parent'],
};

const HASH_COMMENTS = new Set(['python', 'ruby', 'shellscript', 'perl', 'r', 'powershell', 'coffeescript', 'elixir', 'julia', 'yaml', 'makefile', 'dockerfile']);
const DASH_COMMENTS = new Set(['lua', 'sql', 'haskell', 'elm']);

/**
 * Blanks out comments and string bodies so identifiers found in prose or in literals do not
 * become ports. Replaces with spaces to keep every offset stable.
 */
export function stripNonCode(text: string, languageId?: string): string {
	const hashComments = !!languageId && HASH_COMMENTS.has(languageId);
	const dashComments = !!languageId && DASH_COMMENTS.has(languageId);
	let result = '';
	let index = 0;
	while (index < text.length) {
		const char = text[index];
		const next = text[index + 1];

		if ((char === '/' && next === '/') || (hashComments && char === '#') || (dashComments && char === '-' && next === '-')) {
			while (index < text.length && text[index] !== '\n') {
				result += ' ';
				index++;
			}
			continue;
		}
		if (char === '/' && next === '*') {
			while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) {
				result += text[index] === '\n' ? '\n' : ' ';
				index++;
			}
			result += '  ';
			index += 2;
			continue;
		}
		if (char === '\'' || char === '"' || char === '`') {
			const quote = char;
			result += ' ';
			index++;
			while (index < text.length && text[index] !== quote) {
				if (text[index] === '\\') {
					result += ' ';
					index++;
				}
				result += text[index] === '\n' ? '\n' : ' ';
				index++;
			}
			result += ' ';
			index++;
			continue;
		}

		result += char;
		index++;
	}
	return result;
}

function collectIdentifiers(code: string, keywords: ReadonlySet<string>): string[] {
	const found: string[] = [];
	const seen = new Set<string>();
	IDENTIFIER.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = IDENTIFIER.exec(code)) !== null) {
		if (match[1]) {
			continue; // property access — belongs to the object, not the scope
		}
		const name = match[2];
		if (KEYWORDS.has(name) || keywords.has(name) || seen.has(name)) {
			continue;
		}
		seen.add(name);
		found.push(name);
	}
	return found;
}

function collectDeclarations(code: string, patterns: readonly RegExp[] = DECLARATION_PATTERNS): Set<string> {
	const declared = new Set<string>();
	for (const pattern of patterns) {
		pattern.lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = pattern.exec(code)) !== null) {
			for (const part of match[1].split(',')) {
				const name = part.split(':').pop()?.split('=')[0].trim();
				if (name && /^[A-Za-z_$][\w$]*$/.test(name)) {
					declared.add(name);
				}
			}
		}
	}
	return declared;
}

function mentions(code: string, name: string): boolean {
	return new RegExp(`(?<![.\\w$])${name}\\b`).test(code);
}

/**
 * Infers the ports of a code range by comparing it with the code around it: names it uses but
 * does not declare are inputs, names it declares or assigns that the code below still uses are
 * outputs. A syntax-free guess, for the languages Node-Code does not parse; `languageId` tells it
 * that language's comments and keywords.
 */
export function analyzePorts(before: string, selection: string, after: string, languageId?: string): INodeCodePorts {
	const beforeCode = stripNonCode(before, languageId);
	const selectionCode = stripNonCode(selection, languageId);
	const afterCode = stripNonCode(after, languageId);
	const keywords = new Set(languageId ? KEYWORDS_BY_LANGUAGE[languageId] ?? [] : []);

	const assigned = collectDeclarations(selectionCode, [ASSIGNMENT]);
	const declared = collectDeclarations(selectionCode);
	for (const name of assigned) {
		if (!mentions(beforeCode, name)) {
			declared.add(name);
		}
	}
	const used = collectIdentifiers(selectionCode, keywords);

	const inputs = used.filter(name => !declared.has(name) && mentions(beforeCode, name));
	const outputs = [...new Set([...declared, ...assigned])].filter(name => !keywords.has(name) && mentions(afterCode, name));

	return { inputs, outputs };
}
