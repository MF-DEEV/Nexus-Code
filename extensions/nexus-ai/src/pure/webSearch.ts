/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Searching the web, for `@web` in a question and for the agent's `web_search`.
//
// **It goes through a search engine the reader connected by hand, and nothing else.** The engine is
// a SearXNG instance at an address they gave in the Cloud tab (`searxng` in `pure/cloud.ts`): no
// key, no account, nothing that is on until somebody presses Connect, and with nothing connected
// neither path makes a request of any kind. That is the same gate every remote model sits behind,
// and this file is only the shaping on either side of it - what is asked, and what comes back as
// context - so it stays pure and the one class that reaches the network is `webSearch.ts`.
//
// A search result is a title, an address and a sentence or two. That is enough to say where
// something is documented and not enough to answer from, so the first few pages are also read and
// cut down to their text. Both are given to the model as *sources*, numbered, with the address on
// each: an answer about the web that cannot say which page it came from is an answer nobody can
// check.

import { decodeEntities, textOf } from './catalog';
import { ToolSpec } from './tools';

/** One hit, as the engine named it. */
export interface WebResult {
	readonly title: string;
	readonly url: string;
	readonly snippet: string;
}

/** What one search turned up: the hits, and the text of whichever of their pages could be read. */
export interface WebFound {
	readonly query: string;
	readonly results: readonly WebResult[];
	/** Keyed by the result's address. A page that could not be read is simply absent. */
	readonly pages: ReadonlyMap<string, string>;
}

/** The tool the agent is taught, only where a search engine is connected. */
export const WEB_SEARCH_TOOL: ToolSpec = {
	name: 'web_search',
	// What it is for, and the one thing it must not be used for, in the same line: the query leaves
	// this machine, and a model that pastes the reader's code into it has published that code.
	summary: 'Search the web for documentation, an error message or a library\'s current API, when the answer is not in this project. The query leaves this machine: write it in your own words and never paste code, file contents, paths or names from this project into it.',
	params: [
		{ name: 'query', required: true, note: 'what to look for, as you would type it into a search engine' },
	],
	example: '<web_search>\n<query>vitest mock timers advanceTimersByTime</query>\n</web_search>',
	running: 'Searching the web',
};

/** The engine's JSON search endpoint for a query. `format=json` is what SearXNG answers JSON to. */
export function searxngUrl(baseUrl: string, query: string): string {
	return `${baseUrl.replace(/\/+$/, '')}/search?q=${encodeURIComponent(query)}&format=json`;
}

/**
 * The hits out of SearXNG's answer, best first, at most `most`, each one usable.
 *
 * Read defensively: this is another program's JSON over the network. A result without a web address
 * is dropped rather than shown, and the same page listed twice by two engines is listed once.
 */
export function resultsOf(json: unknown, most: number): WebResult[] {
	const raw = typeof json === 'object' && json !== null && Array.isArray((json as { results?: unknown }).results)
		? (json as { results: unknown[] }).results
		: [];
	const seen = new Set<string>();
	const found: WebResult[] = [];
	for (const one of raw) {
		if (found.length >= Math.max(0, most)) {
			break;
		}
		if (typeof one !== 'object' || one === null) {
			continue;
		}
		const { url, title, content } = one as { url?: unknown; title?: unknown; content?: unknown };
		if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || seen.has(url)) {
			continue;
		}
		seen.add(url);
		found.push({
			url,
			title: typeof title === 'string' ? oneLine(decodeEntities(title)) : url,
			snippet: typeof content === 'string' ? oneLine(textOf(content)) : '',
		});
	}
	return found;
}

/**
 * Whether a result's page may be read from this machine.
 *
 * Only an ordinary address on the public web. A search engine is somebody else's index, and an
 * address in it that points at this machine or the network it sits on is not a page about the
 * question - it is a request to something here that nobody asked to make.
 */
export function mayReadPage(url: string): boolean {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return false;
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		return false;
	}
	// Without the trailing dot a fully-qualified name may be written with: `localhost.` is localhost,
	// and `URL` keeps the dot.
	const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
	if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || !host.includes('.') && !host.includes(':')) {
		return false;
	}
	if (isPrivateIpv4(host)) {
		return false;
	}
	// IPv6: loopback, unspecified, link-local, unique-local - and an IPv4 address written as IPv6
	// (`[::ffff:127.0.0.1]`, which `URL` hands back as `::ffff:7f00:1`), judged as the IPv4 it is.
	if (host.includes(':')) {
		const mapped = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/.exec(host);
		if (mapped) {
			const v4 = mapped[1] ?? [parseInt(mapped[2], 16) >> 8, parseInt(mapped[2], 16) & 255, parseInt(mapped[3], 16) >> 8, parseInt(mapped[3], 16) & 255].join('.');
			return !isPrivateIpv4(v4);
		}
		return !(host === '::1' || host === '::' || /^(fe[89ab]|fc|fd|::ffff:)/.test(host));
	}
	return true;
}

/**
 * Loopback, private, link-local, carrier-grade NAT and "this network". `URL` has already turned
 * `0x7f000001` and `2130706433` into `127.0.0.1`, so the dotted form is the only one to read. A
 * public name that resolves to one of these is not caught here: that would take a lookup of every
 * address before connecting, and is the limit of this check.
 */
function isPrivateIpv4(host: string): boolean {
	const parts = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host)?.slice(1).map(Number);
	if (!parts) {
		return false;
	}
	const [a, b] = parts;
	return a === 127 || a === 10 || a === 0 || (a === 169 && b === 254) || (a === 192 && b === 168)
		|| (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127);
}

/** The elements that are never prose, removed whole with whatever is inside them. */
const NOT_PROSE = ['script', 'style', 'noscript', 'svg', 'template', 'iframe', 'head', 'nav', 'footer', 'header', 'form'];

/**
 * An opening tag of one of these names: the name ends at whitespace, `>` or `/`, so `<nav-item>` and
 * `<header-bar>` - custom elements, everywhere on the modern web - are not `<nav>` and `<header>`.
 */
function openingTag(names: readonly string[]): RegExp {
	return new RegExp(`<(${names.join('|')})(?=[\\s>/])`, 'gi');
}

/**
 * The page with these elements cut out, in one pass.
 *
 * Done by hand rather than with one lazy regex, which is what this was and what it cost: a page
 * whose closing tags are missing made every opening tag scan to the end of the page - measured at
 * nine seconds for 800 KB, on the extension host's only thread, where no deadline can interrupt it.
 * Here each opening tag looks for its closing one once, and one that has none ends the page there.
 */
function withoutElements(html: string, names: readonly string[]): string {
	const lower = html.toLowerCase();
	const open = openingTag(names);
	let kept = '';
	let from = 0;
	for (let found = open.exec(html); found; found = open.exec(html)) {
		kept += `${html.slice(from, found.index)} `;
		const close = closingTag(lower, found[1].toLowerCase(), open.lastIndex);
		if (close < 0) {
			return kept;
		}
		const after = lower.indexOf('>', close);
		from = after < 0 ? html.length : after + 1;
		open.lastIndex = from;
	}
	return kept + html.slice(from);
}

/** Where `</name>` is, from `from` on, and not `</name-item>`; -1 where it is nowhere. */
function closingTag(lower: string, name: string, from: number): number {
	for (let at = lower.indexOf(`</${name}`, from); at >= 0; at = lower.indexOf(`</${name}`, at + 1)) {
		if (/[\s>/]/.test(lower.charAt(at + name.length + 2) || '>')) {
			return at;
		}
	}
	return -1;
}

/**
 * The text between the tags, in one pass. `textOf` does this with `/<[^>]*>/`, which is right for
 * the catalogue it was written for and quadratic on a page full of `<` with no `>` after them; a
 * page is somebody else's, so it is read by a loop that only ever moves forward.
 */
function textBetweenTags(html: string): string {
	let text = '';
	let from = 0;
	for (let open = html.indexOf('<'); open >= 0; open = html.indexOf('<', from)) {
		text += `${html.slice(from, open)} `;
		const close = html.indexOf('>', open);
		if (close < 0) {
			return text;
		}
		from = close + 1;
	}
	return text + html.slice(from);
}

/** What is inside the first of these elements that has both its tags, or nothing where none does. */
function innerOf(html: string, names: readonly string[]): string | undefined {
	const lower = html.toLowerCase();
	const open = openingTag(names);
	const found = open.exec(html);
	if (!found) {
		return undefined;
	}
	const start = lower.indexOf('>', open.lastIndex);
	if (start < 0) {
		return undefined;
	}
	const close = closingTag(lower, found[1].toLowerCase(), start);
	// A body that is never closed - common, and legal - runs to the end of the page.
	return close < 0 ? html.slice(start + 1) : html.slice(start + 1, close);
}

/**
 * The readable text of a page, at most `most` characters.
 *
 * What is not prose is removed before the tags are: a script's source or a stylesheet left in reads
 * as a page that is mostly code, which to a model asked about code is the worst kind of noise. The
 * article where the page marks one, else the body.
 */
export function pageText(html: string, most: number): string {
	const bare = withoutElements(html.replace(/<!--[\s\S]*?(-->|$)/g, ' '), NOT_PROSE);
	const main = innerOf(bare, ['article', 'main']) ?? innerOf(bare, ['body']) ?? bare;
	const text = decodeEntities(textBetweenTags(main)).replace(/\s+/g, ' ').trim();
	return text.length > most ? `${text.slice(0, most).replace(/\s+\S*$/, '')} …` : text;
}

/**
 * What the model is given: every hit numbered with its address, and under each the text of its page
 * where that was read, all of it inside `budget` characters.
 *
 * The page text is what gets cut, never the list: a model that knows a page exists and what it is
 * called can say so, and the addresses are what the answer cites.
 */
export function webBlock(found: WebFound, budget: number): string {
	if (found.results.length === 0) {
		return `The web was searched for "${found.query}" and nothing came back.`;
	}
	const head = `What a web search for "${found.query}" found. These are pages on the web, not this project; say which one an answer comes from by its number and address.`;
	const listed = found.results.map((one, at) => `[${at + 1}] ${one.title}\n${one.url}${one.snippet ? `\n${one.snippet}` : ''}`);
	const fixed = [head, ...listed].join('\n\n').length;
	const read = found.results.filter(one => found.pages.has(one.url));
	const share = read.length === 0 ? 0 : Math.floor(Math.max(0, budget - fixed - read.length * 40) / read.length);
	const blocks = found.results.map((one, at) => {
		const page = share >= 200 ? found.pages.get(one.url) : undefined;
		const cut = page && page.length > share ? `${page.slice(0, share).replace(/\s+\S*$/, '')} …` : page;
		return cut ? `${listed[at]}\nFrom the page:\n${cut}` : listed[at];
	});
	return [head, ...blocks].join('\n\n');
}

/** The longest query sent. An engine reads a few words, and a pasted page is not a search. */
const MOST_QUERY_CHARS = 200;

/**
 * What to search for, out of the question as the model will read it.
 *
 * The pill reads as "the web" in the sentence ("how do I mock timers in vitest, from the web"), and
 * those words are about where to look rather than what for, so they are taken out; so is anything
 * fenced as code, which is the reader's own and is not sent to somebody else's search engine
 * because it happened to be in the same message.
 */
export function webQueryOf(question: string): string {
	return question
		// Fenced code, in either fence, and an indented block: the reader's own, and not a query.
		.replace(/(```|~~~)[\s\S]*?(\1|$)/g, ' ')
		.replace(/(^|\n)(?: {4}|\t)[^\n]*/g, ' ')
		.replace(/`[^`\n]*`/g, ' ')
		// The pill's words where they are about where to look: after a verb or a preposition, or at
		// a break in the sentence. "the web worker API" is a question about a web worker.
		.replace(/\b(?:search|look|check|find|ask)\s+(?:(?:on|in|from|at|across|through)\s+)?the web(?:\s+for)?\b/gi, ' ')
		.replace(/\b(?:on|in|from|at|across|through)\s+the web\b/gi, ' ')
		.replace(/(^|[,.;:!?(]\s*)the web(?=\s*([,.;:!?)]|$))/gi, '$1')
		// The pill put first, which is where most people put it: "the web what does X take".
		.replace(/^\s*the web\s+(?=(?:what|how|why|when|where|which|who|is|are|does|do|can|should)\b)/i, '')
		.replace(/\s+/g, ' ')
		.replace(/^[\s,.;:!?-]+|[\s,;:-]+$/g, '')
		.slice(0, MOST_QUERY_CHARS)
		.trim();
}

/** The addresses that went over, for the trail. */
export function sourcesOf(found: WebFound): string[] {
	return found.results.map(one => one.url);
}

function oneLine(text: string): string {
	return text.replace(/\s+/g, ' ').trim();
}
