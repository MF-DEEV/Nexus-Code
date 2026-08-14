/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Colouring a fenced block.
//
// A code block drawn as one run of grey text is a wall: the reader has to parse it before they can
// skim it, which is the opposite of what an answer is for. This is not the editor's tokenizer -
// that one needs a language server and a real document, and neither exists for eight lines a model
// wrote. It is a lexer that knows the shapes every language shares: what a comment looks like,
// where a string ends, what a number is, and which words are reserved.
//
// It runs here rather than in the webview for the reason everything else does: a lexer is worth
// testing, and the panel draws what it is handed. It runs once per block, when the fence closes -
// re-lexing a growing block on every update would be quadratic over a stream.
//
// The one invariant that matters: the tokens joined back together are the input, exactly. A
// highlighter that loses a character is worse than no highlighter, so the tests hold it to that on
// every sample rather than checking colours one by one.

export type TokenKind = 'comment' | 'string' | 'number' | 'keyword' | 'type' | 'function' | 'plain';

export interface Token {
	readonly kind: TokenKind;
	readonly text: string;
}

interface Grammar {
	/** What starts a comment that ends at the line ending. */
	readonly line: readonly string[];
	readonly block?: readonly [string, string];
	/** Characters that open a string. */
	readonly quotes: string;
	/** Openers whose string may run past a line ending: a JS backtick, a Python triple quote. */
	readonly long: readonly string[];
	readonly keywords: ReadonlySet<string>;
	/** Words that name a type rather than an action. */
	readonly primitives: ReadonlySet<string>;
	/** Whether a capitalised word reads as a type. A convention, not a rule, but a strong one. */
	readonly capitals: boolean;
	/** Whether the word after `<` names a tag. */
	readonly tags: boolean;
	/** Whether a hyphen belongs inside a word, as in CSS and HTML. */
	readonly dashes: boolean;
	/** Whether a keyword may be written in any case, as SQL is. */
	readonly folded: boolean;
	/** Whether a slash in operand position opens a regular expression. */
	readonly regex: boolean;
}

const words = (list: string): ReadonlySet<string> => new Set(list.split(' '));

const CURLY = words(
	'abstract as async await base break case catch class const constructor continue declare default defer delegate '
	+ 'delete do dyn else enum export extends extern false final finally fn for from func function get go goto if impl '
	+ 'implements import in instanceof interface internal is let lock loop match mod module move mut namespace new nil '
	+ 'null of operator override package partial private protected pub public readonly record ref return satisfies '
	+ 'sealed select set static struct super switch this throw throws trait true try type typeof union unsafe use '
	+ 'using var virtual void volatile when where while with yield');

const PRIMITIVES = words(
	'any bool boolean byte char double f32 f64 float i8 i16 i32 i64 int int8 int16 int32 int64 isize long never number '
	+ 'object rune short str string symbol u8 u16 u32 u64 uint uint8 uint16 uint32 uint64 undefined unknown usize');

const PYTHON = words(
	'and as assert async await break case class continue def del elif else except False finally for from global if '
	+ 'import in is lambda match None nonlocal not or pass raise return self True try while with yield');

const SHELL = words(
	'alias case cd declare do done echo elif else esac exit export fi for function if in local read readonly return '
	+ 'select set shift source then trap unset until while');

const SQL = words(
	'all alter and as asc between by case cast create cross delete desc distinct drop else end exists from full group '
	+ 'having if in inner insert into is join left like limit not null offset on or order outer primary references '
	+ 'right select set table then union unique update values when where with');

const LITERALS = words('true false null');

const BASE: Grammar = {
	line: [], quotes: '"\'', long: [], keywords: new Set(), primitives: new Set(),
	capitals: false, tags: false, dashes: false, folded: false, regex: false,
};

const CURLY_GRAMMAR: Grammar = {
	...BASE,
	line: ['//'], block: ['/*', '*/'], quotes: '"\'`', long: ['`'],
	keywords: CURLY, primitives: PRIMITIVES, capitals: true, regex: true,
};

const GRAMMARS: Readonly<Record<string, Grammar>> = {
	curly: CURLY_GRAMMAR,
	// A hash comment and no backtick, so the C-family profile would read `#` as an operator and
	// swallow a docstring as three empty strings.
	python: { ...BASE, line: ['#'], long: ['"""', '\'\'\''], keywords: PYTHON, capitals: true },
	shell: { ...BASE, line: ['#'], keywords: SHELL },
	sql: { ...BASE, line: ['--'], block: ['/*', '*/'], keywords: SQL, folded: true },
	json: { ...BASE, quotes: '"', keywords: LITERALS },
	yaml: { ...BASE, line: ['#'], keywords: LITERALS, dashes: true },
	css: { ...BASE, block: ['/*', '*/'], dashes: true },
	html: { ...BASE, block: ['<!--', '-->'], tags: true, dashes: true },
	// What is left when the fence names a language nobody here models: a string and a number look
	// the same everywhere, and guessing at a comment marker is how a whole file turns grey.
	plain: BASE,
};

const OF: Readonly<Record<string, string>> = {
	ts: 'curly', tsx: 'curly', typescript: 'curly', typescriptreact: 'curly', mts: 'curly', cts: 'curly',
	js: 'curly', jsx: 'curly', javascript: 'curly', javascriptreact: 'curly', mjs: 'curly', cjs: 'curly',
	java: 'curly', kotlin: 'curly', kt: 'curly', scala: 'curly', swift: 'curly', dart: 'curly', groovy: 'curly',
	c: 'curly', h: 'curly', cpp: 'curly', 'c++': 'curly', cc: 'curly', hpp: 'curly', objc: 'curly',
	cs: 'curly', csharp: 'curly', go: 'curly', golang: 'curly', rust: 'curly', rs: 'curly', php: 'curly',
	proto: 'curly', graphql: 'curly', gql: 'curly',
	python: 'python', py: 'python', python3: 'python',
	sh: 'shell', bash: 'shell', zsh: 'shell', shell: 'shell', shellscript: 'shell', console: 'shell', ps1: 'shell', powershell: 'shell',
	sql: 'sql', postgres: 'sql', postgresql: 'sql', mysql: 'sql',
	json: 'json', jsonc: 'json', json5: 'json',
	yaml: 'yaml', yml: 'yaml', toml: 'yaml', ini: 'yaml',
	css: 'css', scss: 'css', less: 'css', sass: 'css',
	html: 'html', htm: 'html', xml: 'html', svg: 'html', vue: 'html', svelte: 'html',
};

function grammarOf(language: string): Grammar {
	return GRAMMARS[OF[language.trim().toLowerCase()] ?? 'plain'];
}

const LETTER = /[A-Za-z_$]/;
const WORD = /[A-Za-z0-9_$]/;
const DIGIT = /[0-9]/;
/** Where a slash opens a pattern rather than dividing. `return /x/` is a regex; `a / b` is not. */
const BEFORE_REGEX = /[([{,;:=!&|?+\-*%~^<>]$/;

/**
 * The tokens of one block of code. Every character of the input comes back exactly once, in order,
 * so a block can be drawn from these alone.
 */
export function highlight(code: string, language: string): Token[] {
	const grammar = grammarOf(language);
	const tokens: Token[] = [];
	let plain = '';
	let previous = '';

	const flush = () => {
		if (plain) {
			tokens.push({ kind: 'plain', text: plain });
			plain = '';
		}
	};
	const take = (kind: TokenKind, text: string) => {
		flush();
		tokens.push({ kind, text });
		previous = text;
	};
	const keep = (text: string) => {
		plain += text;
		if (text.trim()) {
			previous = text;
		}
	};

	let at = 0;
	while (at < code.length) {
		const here = code[at];

		if (grammar.block && code.startsWith(grammar.block[0], at)) {
			const end = closingAt(code, at + grammar.block[0].length, grammar.block[1]);
			take('comment', code.slice(at, end));
			at = end;
			continue;
		}

		const line = grammar.line.find(one => code.startsWith(one, at));
		if (line) {
			const end = code.indexOf('\n', at);
			take('comment', code.slice(at, end < 0 ? code.length : end));
			at = end < 0 ? code.length : end;
			continue;
		}

		const long = grammar.long.find(one => code.startsWith(one, at));
		if (long) {
			const end = closingAt(code, at + long.length, long);
			take('string', code.slice(at, end));
			at = end;
			continue;
		}

		if (grammar.quotes.includes(here)) {
			const end = quoteEnd(code, at);
			take('string', code.slice(at, end));
			at = end;
			continue;
		}

		// A pattern, not a division: without this the slash inside `replace(/\//g, '-')` opens a
		// comment that eats the rest of the line.
		if (grammar.regex && here === '/' && (!previous || BEFORE_REGEX.test(previous) || grammar.keywords.has(previous))) {
			const end = regexEnd(code, at);
			if (end > 0) {
				take('string', code.slice(at, end));
				at = end;
				continue;
			}
		}

		if (DIGIT.test(here) || (here === '.' && DIGIT.test(code[at + 1] ?? ''))) {
			const end = numberEnd(code, at);
			take('number', code.slice(at, end));
			at = end;
			continue;
		}

		if (LETTER.test(here)) {
			let end = at;
			while (end < code.length && (WORD.test(code[end]) || (grammar.dashes && code[end] === '-'))) {
				end++;
			}
			const word = code.slice(at, end);
			const kind = kindOfWord(word, code, end, grammar);
			if (kind === 'plain') {
				keep(word);
			} else {
				take(kind, word);
			}
			at = end;
			continue;
		}

		keep(here);
		at++;
	}

	flush();
	return tokens;
}

function kindOfWord(word: string, code: string, end: number, grammar: Grammar): TokenKind {
	const looked = grammar.folded ? word.toLowerCase() : word;
	if (grammar.keywords.has(looked)) {
		return 'keyword';
	}
	if (grammar.primitives.has(looked)) {
		return 'type';
	}
	// Read off the source rather than the last token, because the `/` of a closing tag is a token
	// of its own and `</` never arrives as one thing.
	if (grammar.tags && /<\/?$/.test(code.slice(0, end - word.length))) {
		return 'type';
	}
	if (code[end] === '(') {
		return 'function';
	}
	if (grammar.capitals && /^[A-Z]/.test(word)) {
		return 'type';
	}
	return 'plain';
}

/** Where a closing marker leaves off. One that never arrives runs to the end, as the editor draws it. */
function closingAt(code: string, from: number, marker: string): number {
	const found = code.indexOf(marker, from);
	return found < 0 ? code.length : found + marker.length;
}

/** Where a quoted string ends. An unterminated one stops at the line ending rather than eating the rest. */
function quoteEnd(code: string, from: number): number {
	const quote = code[from];
	let at = from + 1;
	while (at < code.length) {
		if (code[at] === '\\') {
			at += 2;
			continue;
		}
		if (code[at] === '\n') {
			return at;
		}
		if (code[at] === quote) {
			return at + 1;
		}
		at++;
	}
	return code.length;
}

/** Where a pattern ends, or 0 where what looked like one is not one after all. */
function regexEnd(code: string, from: number): number {
	let at = from + 1;
	let inClass = false;
	while (at < code.length) {
		const here = code[at];
		if (here === '\\') {
			at += 2;
			continue;
		}
		if (here === '\n') {
			return 0;
		}
		if (here === '[') {
			inClass = true;
		} else if (here === ']') {
			inClass = false;
		} else if (here === '/' && !inClass) {
			at++;
			while (at < code.length && /[a-z]/.test(code[at])) {
				at++;
			}
			return at;
		}
		at++;
	}
	return 0;
}

function numberEnd(code: string, from: number): number {
	let at = from;
	if (code[at] === '0' && /[xbo]/i.test(code[at + 1] ?? '')) {
		at += 2;
		while (at < code.length && /[0-9a-fA-F_]/.test(code[at])) {
			at++;
		}
		return at;
	}
	while (at < code.length && /[0-9_]/.test(code[at])) {
		at++;
	}
	if (code[at] === '.' && DIGIT.test(code[at + 1] ?? '')) {
		at++;
		while (at < code.length && /[0-9_]/.test(code[at])) {
			at++;
		}
	}
	if (/[eE]/.test(code[at] ?? '') && /[0-9+-]/.test(code[at + 1] ?? '')) {
		at += 2;
		while (at < code.length && DIGIT.test(code[at])) {
			at++;
		}
	}
	// A suffix or a unit: `10n`, `1.5f`, `16px`, `2rem`.
	while (at < code.length && /[a-zA-Z%]/.test(code[at])) {
		at++;
	}
	return at;
}
