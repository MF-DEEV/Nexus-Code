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
	// Ruby's and Python's definitions, the many `name = value` of scripting languages.
	/\blocal\s+(?:function\s+)?([A-Za-z_$][\w$]*(?:\s*,\s*[A-Za-z_$][\w$]*)*)/g,
	/\b(?:def|fn|func|fun|sub|proc)\s+([A-Za-z_$][\w$]*)/g,
	/^[ \t]*([A-Za-z_$][\w$]*)[ \t]*=(?!=)/gm,
];

const KEYWORDS = new Set([
	'await', 'async', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
	'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if',
	'implements', 'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null', 'package', 'private',
	'protected', 'public', 'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try',
	'typeof', 'undefined', 'var', 'void', 'while', 'with', 'yield', 'of', 'as', 'from', 'type',
	'string', 'number', 'boolean', 'any', 'unknown', 'never', 'readonly', 'console',
	'local', 'end', 'then', 'do', 'nil', 'not', 'and', 'or', 'elseif', 'elsif', 'unless', 'until', 'repeat',
	'def', 'fn', 'func', 'fun', 'self', 'None', 'True', 'False', 'pass', 'lambda', 'begin', 'puts', 'print',
]);

/**
 * Blanks out comments and string bodies so identifiers found in prose or in literals do not
 * become ports. Replaces with spaces to keep every offset stable.
 */
export function stripNonCode(text: string): string {
	let result = '';
	let index = 0;
	while (index < text.length) {
		const char = text[index];
		const next = text[index + 1];

		if (char === '/' && next === '/') {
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

function collectIdentifiers(code: string): string[] {
	const found: string[] = [];
	const seen = new Set<string>();
	IDENTIFIER.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = IDENTIFIER.exec(code)) !== null) {
		if (match[1]) {
			continue; // property access — belongs to the object, not the scope
		}
		const name = match[2];
		if (KEYWORDS.has(name) || seen.has(name)) {
			continue;
		}
		seen.add(name);
		found.push(name);
	}
	return found;
}

function collectDeclarations(code: string): Set<string> {
	const declared = new Set<string>();
	for (const pattern of DECLARATION_PATTERNS) {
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
 * does not declare are inputs, names it declares and the code below still uses are outputs.
 * A deliberately syntax-free heuristic — good enough to label a node, and language agnostic.
 */
export function analyzePorts(before: string, selection: string, after: string): INodeCodePorts {
	const beforeCode = stripNonCode(before);
	const selectionCode = stripNonCode(selection);
	const afterCode = stripNonCode(after);

	const declared = collectDeclarations(selectionCode);
	const used = collectIdentifiers(selectionCode);

	const inputs = used.filter(name => !declared.has(name) && mentions(beforeCode, name));
	const outputs = [...declared].filter(name => mentions(afterCode, name));

	return { inputs, outputs };
}
