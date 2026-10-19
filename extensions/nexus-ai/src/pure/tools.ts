/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What the agent is allowed to ask for, and how it asks.
//
// One catalogue, read twice: once to write the part of the system prompt that teaches the shape,
// once to read what came back. Two lists would drift, and the day they drift the model is told
// about a tool that no longer exists and its calls land nowhere.
//
// The parser is deliberately generous about shape and strict about names. That is not politeness -
// it is the difference between working and not, and it is the failure every local-model agent hits
// first. A parser locked to one syntax loops forever the moment the model answers in another, and
// the models people actually run locally each have their own: Qwen was trained on Hermes-style
// `<tool_call>{"name":...}</tool_call>`, plenty of others reach for a bare JSON object, and the
// tag-per-parameter shape below is the one that survives a payload of code. So all of them are
// read, and only a call naming a tool that exists is a call at all.
//
// Tag-per-parameter is what the prompt teaches, for one reason: the parameters here carry code.
// JSON needs every newline, quote and backslash in a file escaped correctly, and a small model
// gets that wrong constantly - the same finding that put conflict-block markers rather than JSON
// in `edits.ts`. Between tags, code is written exactly as it appears in the file.

// Every tool is named `verb_noun`, and no tool shares a name with any parameter. That is not a
// style rule, it is the fix for a bug this had: `edit_file` takes a `<search>` parameter, and while
// the call was still streaming in, the closed `<search>…</search>` inside it read as a complete
// call to a tool that was then called `search`. The model asked to change a file and the loop went
// and searched for the old lines instead. Nesting is handled below as well, but two things that
// cannot collide cannot collide in a way nobody thought of either.
export type BuiltInToolName = 'read_file' | 'list_files' | 'search_files' | 'search_codebase' | 'get_problems' | 'run_command' | 'edit_file' | 'write_file';

/**
 * A tool the agent may call, built in or reached through MCP.
 *
 * A string rather than the union, because the tools of a connected server are named
 * `server__tool` and are known only at runtime. What keeps that safe is unchanged and is the rule
 * this file is built on: a call is a call only if its name is one of the tools that were *offered*,
 * and the offered list is passed in rather than assumed.
 */
export type ToolName = BuiltInToolName | (string & {});

export interface ToolParam {
	readonly name: string;
	readonly required: boolean;
	/** As it reads in the prompt, so it says what the value is rather than what the type is. */
	readonly note: string;
	/**
	 * Other tags this parameter is read from, never taught.
	 *
	 * A model writes the parameter name it was trained on, not the one it was told: Playwright's
	 * click took `ref` in every version until it took `target`, so a model with last year's weights
	 * writes `<ref>` under a tool that was taught `target`, and a parameter read by its exact name
	 * alone reports `target` missing. Read under any of its names, the value is the same value.
	 */
	readonly aliases?: readonly string[];
}

export interface ToolSpec {
	readonly name: ToolName;
	/** The one line that says when to reach for it. */
	readonly summary: string;
	readonly params: readonly ToolParam[];
	/**
	 * A worked call with real values in it. Never placeholder prose: a template that says
	 * `the path here` comes back copied verbatim, which is the lesson the edit prompt already
	 * paid for once.
	 */
	readonly example: string;
	/**
	 * Other names this same tool answers to.
	 *
	 * A server's tool is taught by its qualified name, and a model writes the short one anyway -
	 * measured, `qwen2.5-coder:7b` was taught `files__get_file_info` and wrote `<get_file_info>`,
	 * which is not a call, so the run ended having done nothing. The same finding the bridge
	 * already acts on, where a tool is found by its real name, its flattened one or its id. An
	 * alias is only ever set where exactly one tool would answer to it.
	 */
	readonly aliases?: readonly string[];
	/**
	 * The trail row while it runs - "Opening the page" - where the tool is not one of the eight the
	 * loop knows by name. Left out, the row shows the bare identifier for as long as the call takes.
	 */
	readonly running?: string;
	/**
	 * Whether the same call twice is a thing to do rather than a sign of going round in circles.
	 *
	 * The loop ends a run on the third identical call, because a model that asks for the same
	 * file three times has stopped reasoning. A page is not a file: `open_page` with nothing in
	 * it opens whatever is running now, and `read_console` after a change is the whole point of
	 * the change. Those are the same call and a different answer, and are exempt from the rule.
	 */
	readonly repeatable?: boolean;
}

/** Every name a tool answers to, its own first. */
export function namesOf(spec: ToolSpec): string[] {
	return [spec.name, ...(spec.aliases ?? [])];
}

export const TOOLS: readonly ToolSpec[] = [
	{
		name: 'read_file',
		summary: 'Read a file in the workspace. Read before you change anything.',
		params: [
			{ name: 'path', required: true, note: 'relative to the workspace root' },
			{ name: 'start', required: false, note: 'first line to read, counting from 1' },
			{ name: 'end', required: false, note: 'last line to read' },
		],
		example: '<read_file>\n<path>src/checkout.ts</path>\n</read_file>',
	},
	{
		name: 'list_files',
		summary: 'List what is in a folder. Use it to find your way around before searching.',
		params: [
			{ name: 'path', required: false, note: 'folder relative to the workspace root; the root itself when left out' },
			{ name: 'depth', required: false, note: 'how many folders deep to go, 1 by default' },
		],
		example: '<list_files>\n<path>src</path>\n<depth>2</depth>\n</list_files>',
	},
	{
		name: 'search_files',
		summary: 'Find text across the workspace. This is how you locate a name when you cannot guess its file.',
		params: [
			{ name: 'query', required: true, note: 'the text to find' },
			{ name: 'glob', required: false, note: 'narrow it to matching files, such as src/**/*.ts' },
			{ name: 'regex', required: false, note: 'true to read the query as a regular expression' },
		],
		example: '<search_files>\n<query>createCheckout</query>\n<glob>src/**/*.ts</glob>\n</search_files>',
	},
	{
		name: 'search_codebase',
		// The one line that decides whether it is ever reached. A model that has `search_files` will
		// use `search_files` for everything unless it is told, in the same breath, what the other one
		// is *for* - so the summary is a contrast rather than a description, and it names the shape of
		// question this answers, which is the one nobody can grep for.
		summary: 'Find code by what it does, in your own words, when you cannot guess the identifier to grep for. Ask it "where is X handled?" and it answers with passages from anywhere in the workspace. Use search_files instead when you know the exact name.',
		params: [
			{ name: 'query', required: true, note: 'the question in plain words, as you would ask a colleague' },
			{ name: 'path', required: false, note: 'narrow it to one folder, such as src/payments' },
		],
		// Deliberately a *sentence*, not an identifier. The example is the strongest instruction in
		// the whole spec - measured on the file listing, the model copies what it is shown - and one
		// showing `<query>createCheckout</query>` would teach that this is a second grep.
		example: '<search_codebase>\n<query>where are expired sessions cleaned up?</query>\n</search_codebase>',
		// What a model trained on the other editors writes. `codebase_search` is the name Cursor,
		// Roo Code and Kilo Code all give this, so it is the name that arrives out of the weights;
		// `verb_noun` is the house rule and stays the real one. The alias costs nothing and is the
		// same fix the MCP path already needed, where a model taught `files__get_file_info` wrote
		// `<get_file_info>` and the run ended having done nothing.
		aliases: ['codebase_search'],
	},
	{
		name: 'get_problems',
		summary: 'Read the errors and warnings the editor is already showing — the red underlines. Free, instant, and it knows about code nobody has compiled yet.',
		params: [
			{ name: 'path', required: false, note: 'one file relative to the workspace root; every file with a problem in it when left out' },
		],
		example: '<get_problems>\n<path>src/checkout.ts</path>\n</get_problems>',
	},
	{
		name: 'run_command',
		summary: 'Run a command in the workspace root and read what it prints. This is how you run the tests.',
		params: [
			{ name: 'command', required: true, note: 'one command line, run from the workspace root' },
		],
		example: '<run_command>\n<command>npm test</command>\n</run_command>',
	},
	{
		name: 'edit_file',
		summary: 'Change lines in a file you have read. The search text must appear in the file exactly once.',
		params: [
			{ name: 'path', required: true, note: 'relative to the workspace root' },
			{ name: 'search', required: true, note: 'the lines as they are in the file now, copied exactly' },
			{ name: 'replace', required: true, note: 'what those lines become' },
		],
		example: [
			'<edit_file>',
			'<path>src/checkout.ts</path>',
			'<search>',
			'\tif (!card.ok) {',
			'\t\treturn null;',
			'\t}',
			'</search>',
			'<replace>',
			'\tif (!card.ok) {',
			'\t\treturn { ok: false, reason: card.reason };',
			'\t}',
			'</replace>',
			'</edit_file>',
		].join('\n'),
	},
	{
		name: 'write_file',
		summary: 'Create a new file, or replace one whole. For a change inside a file use edit_file.',
		params: [
			{ name: 'path', required: true, note: 'relative to the workspace root' },
			{ name: 'content', required: true, note: 'the whole file' },
		],
		example: [
			'<write_file>',
			'<path>src/total.ts</path>',
			'<content>',
			'export function total(prices: number[]): number {',
			'\treturn prices.reduce((sum, one) => sum + one, 0);',
			'}',
			'</content>',
			'</write_file>',
		].join('\n'),
	},
];

export function toolNamed(name: string, available: readonly ToolSpec[] = TOOLS): ToolSpec | undefined {
	const wanted = name.trim().toLowerCase();
	return available.find(one => one.name.toLowerCase() === wanted)
		?? available.find(one => namesOf(one).some(alias => alias.toLowerCase() === wanted));
}

export interface ToolCall {
	readonly name: ToolName;
	readonly args: Readonly<Record<string, string>>;
	/** Where in the reply the call begins, so the prose before it can be kept and shown. */
	readonly start: number;
	/** Where it ends, so a stream can be cut the moment one whole call has arrived. */
	readonly end: number;
	/** Set where the call names a tool that exists but leaves out something it needs. */
	readonly missing?: readonly string[];
}

/**
 * The first whole tool call in the text, or nothing.
 *
 * One at a time, deliberately. A model that writes three calls in one breath has written the
 * second and third against results it has not seen, and the small models this is built for do
 * that constantly. Taking the first and cutting the stream there costs a little latency on a
 * strong model and is the difference between coherent and not on a weak one.
 */
export function firstToolCall(text: string, available: readonly ToolSpec[] = TOOLS): ToolCall | undefined {
	const found = [tagCall(text, available), hermesCall(text, available), jsonCall(text, available)]
		.filter((one): one is ToolCall => one !== undefined)
		.sort((left, right) => left.start - right.start);
	return found[0];
}

/**
 * A call the model started and never closed, at the very end of a reply that is over.
 *
 * Only for a tool with nothing required to fill in, and only where the tag is the last thing
 * written: measured against `qwen2.5-coder:7b`, one reply in three to "The page is blank. Why?"
 * ended with `<open_page>` and nothing after it - the model stopped generating with the intent
 * plainly written and the closing tag never reached. While the reply is still arriving that is
 * an unfinished call and is held; once the reply is finished it is the whole of what the model
 * meant, and reading it as prose ended the run with the page never opened.
 */
export function danglingCall(text: string, available: readonly ToolSpec[] = TOOLS): ToolCall | undefined {
	const tail = /<([\w.-]+)(\s+[^<>]*?)?\s*\/?>?\s*$/.exec(text);
	if (!tail) {
		return undefined;
	}
	const spec = toolNamed(tail[1], available);
	if (!spec) {
		return undefined;
	}
	// The attribute form the opening tag also accepts: `<open_page url="…">` at the end of a reply
	// is as much a call as `<open_page>` is, and was read as prose while the other was not.
	const args = attributesOf(spec, tail[2]);
	if (spec.params.some(one => one.required && args[one.name] === undefined)) {
		return undefined;
	}
	return { name: spec.name, args, start: tail.index, end: text.length };
}

/**
 * The prose the model wrote before it reached for a tool.
 *
 * A fence that opens and never closes is dropped along with the call. Measured against
 * `qwen2.5-coder:1.5b`: it wraps its tool calls in ```` ```markdown ```` fences, so every turn left
 * a dangling opener in the answer and six turns produced six of them - an answer that read as
 * broken when the run had gone fine. The fence is only dropped where a call follows it, because
 * with nothing after it, an unclosed fence is a code block still being written.
 */
export function proseBefore(text: string, call: ToolCall | undefined): string {
	if (!call) {
		return text.trim();
	}
	return withoutOpenFence(text.slice(0, call.start)).trim();
}

function withoutOpenFence(text: string): string {
	const lines = text.split('\n');
	let open = -1;
	for (let at = 0; at < lines.length; at++) {
		if (/^\s*(```|~~~)/.test(lines[at])) {
			open = open < 0 ? at : -1;
		}
	}
	return open < 0 ? text : lines.slice(0, open).join('\n');
}

function openersOf(available: readonly ToolSpec[]): string[] {
	return [...available.flatMap(namesOf).map(one => `${one}>`), 'tool_call>'];
}

function opensALine(available: readonly ToolSpec[]): RegExp {
	return new RegExp(`^[ \\t]*<(${[...available.flatMap(namesOf).map(escapeName), 'tool_call'].join('|')})(\\s+[^<>]*?)?\\s*/?>`, 'im');
}

/** A tool's name inside a pattern. Built-in names are word characters; a server's may not be. */
function escapeName(name: string): string {
	return name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The opening patterns, kept.
 *
 * `firstToolCall` runs twice on every streamed token, over the whole answer so far, and used to
 * compile one regex per name each time. Measured over a 1500-token turn: 16ms with the six built-in
 * tools, 150ms with those plus twenty-four from a server. The names are fixed for the length of a
 * run, so the patterns are built once per name and kept.
 */
const openPatterns = new Map<string, RegExp>();

/**
 * `<open_page>`, and also `<open_page/>`, `<open_page />` and `<open_page url="…">`.
 *
 * A tool with nothing to fill in is one a model writes as a single tag as often as a pair - that
 * is what every markup it was trained on does with an empty element - and a parser that read only
 * the pair took the single tag as prose, cut it off the end of the answer as an unfinished call,
 * and ended the run with the model having plainly asked for the page. Attributes are read as
 * parameters for the same reason: `<open_page url="http://localhost:5173/">` is a call whichever
 * way it is written.
 */
function openPattern(name: string): RegExp {
	let pattern = openPatterns.get(name);
	if (!pattern) {
		pattern = new RegExp(`<${escapeName(name)}(\\s+[^<>]*?)?\\s*(/?)>`, 'i');
		openPatterns.set(name, pattern);
	}
	return pattern;
}

/** `url="http://x/" level='error'` → the parameters written as attributes, by their declared names. */
function attributesOf(spec: ToolSpec, written: string | undefined): Record<string, string> {
	const args: Record<string, string> = {};
	if (!written) {
		return args;
	}
	for (const match of written.matchAll(/([\w.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
		const name = match[1].toLowerCase();
		const value = match[2] ?? match[3] ?? match[4] ?? '';
		const param = spec.params.find(one => one.name.toLowerCase() === name || one.aliases?.some(alias => alias.toLowerCase() === name));
		if (param) {
			args[param.name] = value;
		}
	}
	return args;
}

/**
 * The answer with a tool call that never finished arriving cut off the end of it.
 *
 * Only for the settled text, and only for a call that starts its own line. A run that ends while
 * the model is half-way through writing a call - it was told to stop, it ran out of tokens, the
 * reader pressed Stop - leaves an opening tag and a few lines of arguments with nothing to close
 * them, and `firstToolCall` correctly says there is no call there. Which leaves the fragment sitting
 * in the answer, where it reads as the panel having broken. Prose that mentions `<read_file>` mid
 * sentence is untouched: a call is written at the start of a line, and that is the difference.
 */
const A_RESULT = /^[ \t]*<tool_result\b[^>]*>/im;

/** The same envelope, still being written: it starts a line and its own tag has not closed. */
const HALF_A_RESULT = /^[ \t]*<tool_result\b[^>]*$/im;

/**
 * The answer with any tool result the **model** wrote taken out of it.
 *
 * Results come back in a `<tool_result>` envelope, and a model that has seen a few of them starts
 * writing its own - measured on `qwen2.5-coder:7b`, the final answer of a successful run ended with
 * a hand-copied `<tool_result tool="run_command">` repeating what `npm test` had really printed.
 * Harmless that time. Not harmless in general: the one thing that must never appear in an answer
 * is a result the model made up, dressed as one this code produced. The envelope belongs to the
 * harness, so anywhere it turns up in prose it is removed rather than shown.
 */
export function withoutFakeResults(text: string): string {
	let out = text;
	for (let guard = 0; guard < 8 && A_RESULT.test(out); guard++) {
		const open = A_RESULT.exec(out)!;
		const after = out.slice(open.index + open[0].length);
		const close = /<\/tool_result\s*>/i.exec(after);
		out = out.slice(0, open.index) + (close ? after.slice(close.index + close[0].length) : '');
	}
	// And an envelope the model was still half-way through writing when the run ended. The opener
	// above needs its own `>` to be recognised, so a reply cut off at `<tool_result tool="get` is
	// left sitting in the answer, which reads as the panel having broken - the same failure
	// `withoutUnfinishedCall` fixes for a call, seen in a real window the moment there was a tool
	// whose results were worth imitating.
	const half = HALF_A_RESULT.exec(out);
	return (half ? out.slice(0, half.index) : out).trimEnd();
}

export function withoutUnfinishedCall(text: string, available: readonly ToolSpec[] = TOOLS): string {
	const at = opensALine(available).exec(text);
	if (!at || firstToolCall(text.slice(at.index), available)) {
		return text;
	}
	return text.slice(0, at.index).trimEnd();
}

/**
 * The same prose, with a tag that has only half arrived held back.
 *
 * A call is recognised when it is whole, so while it is arriving it is prose, and prose is drawn.
 * Without this the reader watches `<read_f` appear in the answer and vanish again a frame later,
 * which is the same thing `splitReasoning` holds back a half-written `<think>` for.
 */
export function withoutPartialCall(text: string, available: readonly ToolSpec[] = TOOLS): string {
	const cut = text.lastIndexOf('<');
	if (cut < 0) {
		return text;
	}
	const tail = text.slice(cut + 1).toLowerCase();
	if (tail.includes('>') || tail.includes('\n')) {
		return text;
	}
	return openersOf(available).some(one => one.toLowerCase().startsWith(tail)) ? text.slice(0, cut) : text;
}

/**
 * `<read_file><path>src/a.ts</path></read_file>` — the shape the prompt teaches.
 *
 * The **earliest** tag opened wins, and if it has not closed yet there is no call at all - rather
 * than looking past it for one that has. That rule is what makes this safe while the reply is
 * still arriving: anything opened after it is inside it, and a tag inside a call is a parameter,
 * not a second call. Taking the first *complete* tag instead is what turned a half-arrived
 * `edit_file` into a call to something else entirely.
 */
function tagCall(text: string, available: readonly ToolSpec[]): ToolCall | undefined {
	let first: { spec: ToolSpec; written: string; at: number; length: number; attributes: string | undefined; closed: boolean } | undefined;
	for (const spec of available) {
		for (const written of namesOf(spec)) {
			const open = openPattern(written).exec(text);
			if (open && (!first || open.index < first.at)) {
				first = { spec, written, at: open.index, length: open[0].length, attributes: open[1], closed: open[2] === '/' };
			}
		}
	}
	if (!first) {
		return undefined;
	}
	const fromAttributes = attributesOf(first.spec, first.attributes);
	if (first.closed) {
		// `<open_page/>`: whole the moment it is written.
		return { ...withArgs(first.spec, fromAttributes), start: first.at, end: first.at + first.length };
	}
	const bodyAt = first.at + first.length;
	// Closed by the name it was opened with. A call written short closes short.
	const closed = new RegExp(`</${escapeName(first.written)}\\s*>`, 'i').exec(text.slice(bodyAt));
	if (!closed) {
		return undefined;
	}
	return {
		...withArgs(first.spec, { ...fromAttributes, ...paramsFrom(first.spec, text.slice(bodyAt, bodyAt + closed.index)) }),
		start: first.at,
		end: bodyAt + closed.index + closed[0].length,
	};
}

/**
 * Each parameter is read to its **last** closing tag inside the call, not its first. A parameter
 * here holds code, and code holds angle brackets; the only closing tag that is certainly the
 * parameter's own is the final one, because anything after it belongs to another parameter.
 */
function paramsFrom(spec: ToolSpec, body: string): Record<string, string> {
	const args: Record<string, string> = {};
	for (const param of spec.params) {
		// Under its own name first, and under an alias only where its own name is absent.
		for (const written of [param.name, ...(param.aliases ?? [])]) {
			// Escaped, and matched case-insensitively at both ends. Neither mattered while the only
			// parameters were the seven built-in tools' own, which are lowercase words; a server's
			// are whatever its schema says, and MCP schemas are routinely camelCase. Lowercasing the
			// haystack and not the needle meant `<perPage>` opened and never closed, so the value
			// became the whole rest of the call - markup and all - and every check downstream
			// passed it: the key is there and it is a string. And an unescaped `(` in a property
			// name threw out of a function that runs on every streamed token.
			const name = escapeName(written);
			const open = new RegExp(`<${name}\\s*>`, 'i').exec(body);
			if (!open) {
				continue;
			}
			const rest = body.slice(open.index + open[0].length);
			const close = rest.toLowerCase().lastIndexOf(`</${written.toLowerCase()}>`);
			args[param.name] = trimEdges(close < 0 ? rest : rest.slice(0, close));
			break;
		}
	}
	return args;
}

/**
 * One newline either side is the tags' own formatting, not the value. Anything more than that,
 * and any indentation the value itself starts with, belongs to whoever wrote it - a file's first
 * line may genuinely be blank and a quoted line may genuinely be indented.
 */
function trimEdges(value: string): string {
	return value.replace(/^\r?\n/, '').replace(/\r?\n[ \t]*$/, '');
}

/** `<tool_call>{"name": "read_file", "arguments": {…}}</tool_call>` — what Qwen was trained on. */
function hermesCall(text: string, available: readonly ToolSpec[]): ToolCall | undefined {
	const open = /<tool_call\s*>/i.exec(text);
	if (!open) {
		return undefined;
	}
	const bodyAt = open.index + open[0].length;
	const closed = /<\/tool_call\s*>/i.exec(text.slice(bodyAt));
	if (!closed) {
		return undefined;
	}
	const parsed = objectIn(text.slice(bodyAt, bodyAt + closed.index));
	const call = parsed ? fromObject(parsed, available) : undefined;
	return call ? { ...call, start: open.index, end: bodyAt + closed.index + closed[0].length } : undefined;
}

/** A bare or fenced JSON object, which is where a model told to write tags often ends up anyway. */
function jsonCall(text: string, available: readonly ToolSpec[]): ToolCall | undefined {
	for (let at = text.indexOf('{'); at >= 0; at = text.indexOf('{', at + 1)) {
		const whole = balanced(text, at);
		if (!whole) {
			continue;
		}
		const parsed = safeParse(whole);
		const call = parsed ? fromObject(parsed, available) : undefined;
		if (call) {
			return { ...call, start: at, end: at + whole.length };
		}
	}
	return undefined;
}

function objectIn(text: string): Record<string, unknown> | undefined {
	const at = text.indexOf('{');
	if (at < 0) {
		return undefined;
	}
	const whole = balanced(text, at);
	return whole ? safeParse(whole) : undefined;
}

/** The JSON object starting at `from`, counting braces outside strings, or nothing if it never closes. */
function balanced(text: string, from: number): string | undefined {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let at = from; at < text.length; at++) {
		const ch = text[at];
		if (inString) {
			if (escaped) {
				escaped = false;
			} else if (ch === '\\') {
				escaped = true;
			} else if (ch === '"') {
				inString = false;
			}
			continue;
		}
		if (ch === '"') {
			inString = true;
		} else if (ch === '{') {
			depth++;
		} else if (ch === '}') {
			depth--;
			if (depth === 0) {
				return text.slice(from, at + 1);
			}
		}
	}
	return undefined;
}

function safeParse(text: string): Record<string, unknown> | undefined {
	try {
		const value = JSON.parse(text) as unknown;
		return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
	} catch {
		return undefined;
	}
}

/** `{name, arguments}`, `{tool, …}`, `{tool_name, parameters}`, `{function: {name}}` — the shapes seen in the wild. */
function fromObject(object: Record<string, unknown>, available: readonly ToolSpec[]): Omit<ToolCall, 'start' | 'end'> | undefined {
	const candidates = [object['name'], object['tool'], object['tool_name'], object['function']];
	const named = candidates
		.map(one => typeof one === 'string' ? one : nameOf(one))
		.find((one): one is string => typeof one === 'string' && toolNamed(one, available) !== undefined);
	if (!named) {
		return undefined;
	}
	const spec = toolNamed(named, available)!;
	const nested = [object['arguments'], object['parameters'], object['args'], object['input'], argumentsOf(object['function'])]
		.find(one => one !== undefined && one !== null && typeof one === 'object') as Record<string, unknown> | undefined;
	const source = nested ?? object;
	const args: Record<string, string> = {};
	for (const param of spec.params) {
		const written = [param.name, ...(param.aliases ?? [])].find(one => source[one] !== undefined);
		const value = written === undefined ? undefined : source[written];
		if (typeof value === 'string') {
			args[param.name] = value;
		} else if (typeof value === 'number' || typeof value === 'boolean') {
			args[param.name] = String(value);
		}
	}
	return withArgs(spec, args);
}

function nameOf(value: unknown): string | undefined {
	const name = value && typeof value === 'object' ? (value as Record<string, unknown>)['name'] : undefined;
	return typeof name === 'string' ? name : undefined;
}

/** OpenAI's wire nests the call under `function`, and its arguments arrive as a JSON string. */
function argumentsOf(value: unknown): Record<string, unknown> | undefined {
	const inner = value && typeof value === 'object' ? (value as Record<string, unknown>)['arguments'] : undefined;
	if (typeof inner === 'string') {
		return safeParse(inner);
	}
	return inner && typeof inner === 'object' ? inner as Record<string, unknown> : undefined;
}

function withArgs(spec: ToolSpec, args: Record<string, string>): Omit<ToolCall, 'start' | 'end'> {
	const missing = spec.params.filter(one => one.required && args[one.name] === undefined).map(one => one.name);
	return missing.length ? { name: spec.name, args, missing } : { name: spec.name, args };
}

/**
 * The part of the system prompt that teaches the shape. Built from the catalogue so a tool cannot
 * be added without the model being told about it.
 */
export function toolProtocol(available: readonly ToolSpec[] = TOOLS, tellsAboutProblems = true): string {
	const lines: string[] = [
		'You have tools. Work with them: look at the real files and the real output of the real',
		'commands rather than answering from memory about code you have not read.',
		'',
		'A tool is called by writing tags. One call at a time, at the end of what you write:',
		'',
		'<tool_name>',
		'<parameter_name>value</parameter_name>',
		'</tool_name>',
		'',
		'Then stop. The result comes back as the next message and you carry on from there.',
		'Never write a result yourself. Text invented under a tool result is the one thing here that',
		'turns a wrong answer into a confident one.',
		'',
		'The tools:',
		'',
	];
	for (const spec of available) {
		lines.push(`${spec.name} — ${spec.summary}`);
		for (const param of spec.params) {
			lines.push(`  ${param.name}${param.required ? '' : ' (optional)'}: ${param.note}`);
		}
		lines.push('', spec.example, '');
	}
	// Advice built from the same list the tools were, and for the same reason a tool cannot be added
	// without the model being told about it: this section used to be a fixed string, and it went
	// stale the moment the catalogue grew.
	//
	// **Measured against `qwen2.5-coder:7b`, six questions phrased as effects** ("where are expired
	// sessions cleaned up?"), counting what the model did. Every bullet here was about *changing*
	// code - find the file before you change it, edit only what you have read, run the tests after -
	// and a question that asks *where* something is had no bullet at all. So the model answered it
	// from memory: **4 of 6 made no tool call whatever**, and what they produced was confident and
	// wrong about this repository ("the project does not stop a reply from being applied to a file
	// outside the workspace", which `safety.ts` is entirely about doing). One invented a path out of
	// the worked example. The preamble already says not to answer from memory; it says it about code
	// *you have not read*, which a model that believes it knows the answer does not think applies.
	//
	// The other half was the line that used to read `search_files or list_files, then read_file`.
	// That was true while those were the only two; the day a third search arrived it became an
	// instruction not to use it.
	const offers = (name: BuiltInToolName) => available.some(one => one.name === name);
	lines.push(
		'How to work:',
		'- The examples above show the shape of a call. Nothing in them is a real path or a real name',
		'  in this project - never search for or open something because you saw it in an example.',
		'- A question about this project is answered out of this project. Even when you are sure you',
		'  know how a thing is usually done, you do not know how it is done *here* until you have',
		'  looked: search, read what you find, and say which file it was. Answering from memory is how',
		'  a confident description of code that does not exist gets written.',
	);
	if (offers('search_codebase')) {
		// The order is the instruction. Cursor tells its model outright to prefer the semantic search
		// over grep, and the reason is not preference: a literal search needs a name you can already
		// spell, which is exactly what somebody asking where something lives does not have.
		lines.push(
			'- There are two searches and the question decides which: search_codebase when you can only',
			'  say what the code *does* - "where are expired sessions cleaned up?" - and search_files when',
			'  you already know the exact name. Reach for search_codebase first whenever you are not sure',
			'  of the name: a literal search for a name you guessed at finds nothing, and finding nothing',
			'  looks exactly like the code not being there. Then read_file what it points at.',
		);
	} else {
		lines.push('- Find the file before you change it: search_files or list_files, then read_file.');
	}
	if (available.some(one => one.name === 'web_search')) {
		// Only where it is taught, which is only where the reader connected a search engine. The
		// order is the point: the project first, the web for what the project cannot say.
		lines.push(
			'- web_search is for what is not in this project: a library\'s current documentation, an error',
			'  message nobody here has written. Look in the project first. Never put code or names from',
			'  this project in a query - it leaves this machine - and say which page an answer came from.',
		);
	}
	lines.push(
		'- edit_file may only quote lines you have actually read. A search that is not in the file is refused.',
		// Conditional, because it is a promise about what will happen. Said while
		// `nexusAi.agent.problems` is off, it is a promise the harness does not keep: the model is
		// told errors will arrive without asking, none ever do, and it reads that as the change
		// having been clean.
		...(tellsAboutProblems
			? ['- After you change a file you are told about any errors the change caused, without asking. Fix those first.']
			: []),
		'- get_problems is the cheap check and run_command is the thorough one. Use both: an editor error means the',
		'  code does not compile, and no error does not mean the tests pass.',
		'- After changing code, run the tests or the build with run_command, read what it says, and fix what it says.',
		'- Write one call and stop. Never write what you think the result will be: the real result is coming.',
		'- When the work is done, write the answer as ordinary prose with no tool call in it. That is what ends the task.',
	);
	return lines.join('\n');
}
