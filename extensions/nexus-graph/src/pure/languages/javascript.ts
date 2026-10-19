/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// JavaScript and TypeScript: a lexer that knows where comments, strings, template literals and
// regular expressions are, and the import forms read off its tokens. Not a parser: it only has to
// tell an import statement from the same words inside a comment or a string.

import { ExtractedFile, RawImport } from './types';

type TokenType = 'name' | 'string' | 'template' | 'punct' | 'number';

interface Token {
	readonly type: TokenType;
	readonly value: string;
}

/** Words after which a `/` starts a regular expression rather than dividing. */
const REGEX_AFTER_WORDS = new Set([
	'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await',
]);

function isIdentifierStart(code: number): boolean {
	return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || code === 36 || code === 95 || code > 127;
}

function isIdentifierPart(code: number): boolean {
	return isIdentifierStart(code) || (code >= 48 && code <= 57);
}

function isDigit(code: number): boolean {
	return code >= 48 && code <= 57;
}

/**
 * Splits source into tokens, leaving out comments and whitespace. A string or a regular expression
 * that reaches the end of its line is closed there: a lone apostrophe in JSX text then costs the
 * rest of that line, never the rest of the file.
 */
export function tokenize(source: string): Token[] {
	const tokens: Token[] = [];
	// For each template literal whose `${` is open, the brace depth at which its `}` closes it.
	const templateDepths: number[] = [];
	let braceDepth = 0;
	let index = 0;
	const length = source.length;

	const regexAllowed = (): boolean => {
		const previous = tokens[tokens.length - 1];
		if (!previous) {
			return true;
		}
		if (previous.type === 'name') {
			return REGEX_AFTER_WORDS.has(previous.value);
		}
		if (previous.type === 'punct') {
			return previous.value !== ')' && previous.value !== ']';
		}
		return false;
	};

	// Reads a template literal's text from `index` (just past a backtick or a closing `}`) up to its
	// end, its next `${`, or the end of the source.
	const readTemplateChunk = (): 'closed' | 'substitution' | 'unclosed' => {
		while (index < length) {
			const char = source[index];
			if (char === '\\') {
				index += 2;
				continue;
			}
			if (char === '`') {
				index++;
				return 'closed';
			}
			if (char === '$' && source[index + 1] === '{') {
				index += 2;
				return 'substitution';
			}
			index++;
		}
		return 'unclosed';
	};

	while (index < length) {
		const char = source[index];
		const code = source.charCodeAt(index);

		if (char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === '\f' || char === '\v' || code === 0xfeff || code === 0xa0) {
			index++;
			continue;
		}
		if (char === '/' && source[index + 1] === '/') {
			const end = source.indexOf('\n', index);
			index = end < 0 ? length : end;
			continue;
		}
		if (char === '/' && source[index + 1] === '*') {
			// One that never closes was not a comment (`src/*.ts` in JSX text): it costs its line only.
			const end = source.indexOf('*/', index + 2);
			const lineEnd = source.indexOf('\n', index);
			index = end >= 0 ? end + 2 : lineEnd < 0 ? length : lineEnd;
			continue;
		}
		if (char === '\'' || char === '"') {
			let end = index + 1;
			let value = '';
			while (end < length && source[end] !== char && source[end] !== '\n') {
				if (source[end] === '\\') {
					value += source[end + 1] ?? '';
					end += 2;
					continue;
				}
				value += source[end];
				end++;
			}
			tokens.push({ type: 'string', value });
			index = end + 1;
			continue;
		}
		if (char === '`') {
			const start = index;
			index++;
			const chunk = readTemplateChunk();
			if (chunk === 'unclosed') {
				// A backtick no other one closes was not a template (a regex read as division):
				// it is skipped alone rather than taking the rest of the file with it.
				index = start + 1;
				continue;
			}
			if (chunk === 'substitution') {
				templateDepths.push(braceDepth);
				braceDepth++;
			}
			tokens.push({ type: 'template', value: '' });
			continue;
		}
		if (char === '/' && regexAllowed()) {
			let end = index + 1;
			let inClass = false;
			while (end < length && source[end] !== '\n') {
				const current = source[end];
				if (current === '\\') {
					end += 2;
					continue;
				}
				if (current === '[') {
					inClass = true;
				} else if (current === ']') {
					inClass = false;
				} else if (current === '/' && !inClass) {
					break;
				}
				end++;
			}
			if (source[end] === '/') {
				end++;
				while (end < length && isIdentifierPart(source.charCodeAt(end))) {
					end++; // flags
				}
			} // else it ran into the end of its line unclosed (`</h1>` in JSX), and the next line is untouched
			tokens.push({ type: 'punct', value: 'regex' });
			index = end;
			continue;
		}
		if (isIdentifierStart(code) || char === '#' || char === '@') {
			let end = index + 1;
			while (end < length && isIdentifierPart(source.charCodeAt(end))) {
				end++;
			}
			tokens.push({ type: 'name', value: source.slice(index, end) });
			index = end;
			continue;
		}
		if (isDigit(code) || (char === '.' && isDigit(source.charCodeAt(index + 1)))) {
			let end = index + 1;
			while (end < length && (isIdentifierPart(source.charCodeAt(end)) || source[end] === '.')) {
				end++;
			}
			tokens.push({ type: 'number', value: source.slice(index, end) });
			index = end;
			continue;
		}
		if (char === '{') {
			braceDepth++;
			tokens.push({ type: 'punct', value: char });
			index++;
			continue;
		}
		if (char === '}') {
			braceDepth--;
			if (templateDepths.length > 0 && templateDepths[templateDepths.length - 1] === braceDepth) {
				templateDepths.pop();
				index++;
				if (readTemplateChunk() === 'substitution') {
					templateDepths.push(braceDepth);
					braceDepth++;
				}
				continue;
			}
			tokens.push({ type: 'punct', value: char });
			index++;
			continue;
		}
		if (char === '.' && source[index + 1] === '.' && source[index + 2] === '.') {
			tokens.push({ type: 'punct', value: '...' });
			index += 3;
			continue;
		}
		if (char === '?' && source[index + 1] === '.' && !isDigit(source.charCodeAt(index + 2))) {
			tokens.push({ type: 'punct', value: '?.' });
			index += 2;
			continue;
		}
		tokens.push({ type: 'punct', value: char });
		index++;
	}
	return tokens;
}

function isPunct(token: Token | undefined, value: string): boolean {
	return token?.type === 'punct' && token.value === value;
}

function isName(token: Token | undefined, value?: string): boolean {
	return token?.type === 'name' && (value === undefined || token.value === value);
}

/** True when the token before `index` makes the word at `index` a property (`x.import`, `a?.require`). */
function isMemberAccess(tokens: readonly Token[], index: number): boolean {
	const previous = tokens[index - 1];
	return isPunct(previous, '.') || isPunct(previous, '?.');
}

/** How far a clause between `import`/`export` and its `from` may run before it is not one. */
const MAX_CLAUSE_TOKENS = 4000;

interface Clause {
	/** Index of the string token after `from`, or -1 when the clause has no `from`. */
	readonly fromIndex: number;
	readonly typeOnly: boolean;
}

/**
 * Reads an import or re-export clause starting at `start` (the token after `import`, or after
 * `export`), up to `from '...'`. Elements of `{ }` written `type X` are type imports; the clause is
 * type-only when it says `type` up front, or when every element is a type and nothing else is named.
 */
function readClause(tokens: readonly Token[], start: number, isExport: boolean): Clause {
	let index = start;
	let clauseType = false;
	const next = tokens[index + 1];
	if (isName(tokens[index], 'type') && (isPunct(next, '{') || isPunct(next, '*') || (isName(next) && next.value !== 'from'))) {
		clauseType = true;
		index++;
	}
	if (isExport && !isPunct(tokens[index], '{') && !isPunct(tokens[index], '*')) {
		return { fromIndex: -1, typeOnly: false };
	}

	let otherBinding = false;    // a default import or a namespace
	let namedCount = 0;
	let namedTypeCount = 0;
	let inBraces = false;
	let elementStart = true;
	const limit = Math.min(tokens.length, index + MAX_CLAUSE_TOKENS);
	for (; index < limit; index++) {
		const token = tokens[index];
		if (inBraces) {
			if (isPunct(token, '}')) {
				inBraces = false;
				continue;
			}
			if (isPunct(token, ',')) {
				elementStart = true;
				continue;
			}
			if (elementStart && (token.type === 'name' || token.type === 'string')) {
				namedCount++;
				const following = tokens[index + 1];
				if (token.value === 'type' && (isName(following) || following?.type === 'string')) {
					namedTypeCount++;
				}
				elementStart = false;
			}
			continue;
		}
		if (isName(token, 'from') && tokens[index + 1]?.type === 'string') {
			const typeOnly = clauseType || (namedCount > 0 && namedTypeCount === namedCount && !otherBinding);
			return { fromIndex: index + 1, typeOnly };
		}
		if (isPunct(token, '{')) {
			inBraces = true;
			elementStart = true;
			continue;
		}
		if (isPunct(token, '*') || token.type === 'name') {
			otherBinding = otherBinding || !isName(token, 'as');
			continue;
		}
		if (isPunct(token, ',')) {
			continue;
		}
		break; // `;`, `=`, or anything else an import clause cannot hold
	}
	return { fromIndex: -1, typeOnly: false };
}

/** Words after which `import('x')` is a type (`typeof import('./api')`, `T extends import('./b').B`). */
const TYPE_WORDS = new Set(['typeof', 'keyof', 'extends', 'implements', 'is']);

const PROMISE_METHODS = new Set(['then', 'catch', 'finally']);

/**
 * Whether the `import(...)` at `index` is TypeScript's import type rather than a dynamic import: after
 * `typeof` and the like, after a `:` annotation, inside `<...>`, or on the right of `type X =`.
 */
function inTypePosition(tokens: readonly Token[], index: number): boolean {
	const previous = tokens[index - 1];
	if (!previous) {
		return false;
	}
	if (previous.type === 'name') {
		return TYPE_WORDS.has(previous.value);
	}
	if (isPunct(previous, '<')) {
		return true;
	}
	if (isPunct(previous, ':')) {
		// `x: import('./b').B` is an annotation; `{ home: import('./home') }` and `c ? a : import(...)`
		// are values, told apart by what follows: a type is reached through a name off the module
		const close = index + 3; // import ( 'x' )
		const member = tokens[close + 2];
		return isPunct(tokens[close], ')') && isPunct(tokens[close + 1], '.') && member?.type === 'name' && !PROMISE_METHODS.has(member.value);
	}
	if (isPunct(previous, '|') || isPunct(previous, '&')) {
		// a union or intersection of types, not `||` or `&&`
		return !isPunct(tokens[index - 2], previous.value);
	}
	if (isPunct(previous, '=')) {
		// back to the start of the statement: `type X<T> = import(...)`, `export type X = ...`
		for (let back = index - 2; back >= 0; back--) {
			const token = tokens[back];
			if (isPunct(token, ';') || isPunct(token, '{') || isPunct(token, '}')) {
				return isName(tokens[back + 1], 'type') || (isName(tokens[back + 1], 'export') && isName(tokens[back + 2], 'type'));
			}
			if (back === 0) {
				return isName(token, 'type') || (isName(token, 'export') && isName(tokens[1], 'type'));
			}
		}
	}
	return false;
}

/** Every module specifier in the source, relative or not, in source order. Resolution decides which are edges. */
export function extractJavaScript(source: string): ExtractedFile {
	const tokens = tokenize(source);
	const imports: RawImport[] = [];
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (token.type !== 'name' || isMemberAccess(tokens, index)) {
			continue;
		}
		const next = tokens[index + 1];
		if (token.value === 'import') {
			if (isPunct(next, '(')) {
				const argument = tokens[index + 2];
				if (argument?.type === 'string' && (isPunct(tokens[index + 3], ')') || isPunct(tokens[index + 3], ','))) {
					imports.push({ specifier: argument.value, kind: 'dynamic', typeOnly: inTypePosition(tokens, index) });
				}
				continue;
			}
			if (isPunct(next, '.')) {
				continue; // import.meta
			}
			if (next?.type === 'string') {
				imports.push({ specifier: next.value, kind: 'import', typeOnly: false });
				continue;
			}
			const clause = readClause(tokens, index + 1, false);
			if (clause.fromIndex >= 0) {
				imports.push({ specifier: tokens[clause.fromIndex].value, kind: 'import', typeOnly: clause.typeOnly });
				index = clause.fromIndex;
			}
			continue;
		}
		if (token.value === 'export') {
			const clause = readClause(tokens, index + 1, true);
			if (clause.fromIndex >= 0) {
				imports.push({ specifier: tokens[clause.fromIndex].value, kind: 'export-from', typeOnly: clause.typeOnly });
				index = clause.fromIndex;
			}
			continue;
		}
		if (token.value === 'require' && isPunct(next, '(')) {
			const argument = tokens[index + 2];
			if (argument?.type === 'string' && isPunct(tokens[index + 3], ')')) {
				imports.push({ specifier: argument.value, kind: 'require', typeOnly: false });
			}
		}
	}
	return { imports };
}
