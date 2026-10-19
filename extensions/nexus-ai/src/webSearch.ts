/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The one thing in this extension that searches the web, and it exists only once somebody has
// connected a search engine in the Cloud tab: `CloudConnections.searcher()` hands one out for a
// connected `searxng` and nothing otherwise, so `@web` and `web_search` cannot reach the network on
// their own. Everything about the shape of what is asked and what comes back is `pure/webSearch.ts`.

import { mayReadPage, pageText, resultsOf, searxngUrl, WebFound } from './pure/webSearch';

/** How long the engine has to answer. A search is part of a question somebody is waiting on. */
const SEARCH_MS = 8000;
/** How long one page has to arrive. Read side by side, so this is the whole wait, not a sum. */
const PAGE_MS = 6000;
/** No page is read past this. The text that matters is near the top, and the rest is a cost. */
const MOST_PAGE_BYTES = 1_000_000;
/** A page that has moved is followed this many times and no further. */
const MOST_REDIRECTS = 3;
/** What is kept of one page before the block is fitted: enough to cut down, not a whole manual. */
const MOST_PAGE_CHARS = 12_000;

/** What `@web` and the agent are given: a search, by somebody who connected one. */
export interface WebSearcher {
	search(query: string, signal: AbortSignal): Promise<WebFound>;
}

/** How many hits to list and how many of their pages to read, from the settings at the moment of asking. */
export interface WebSearchSettings {
	readonly results: number;
	readonly readPages: number;
}

export class SearxngSearch implements WebSearcher {

	constructor(
		private readonly baseUrl: string,
		private readonly settings: () => WebSearchSettings,
		private readonly fetchImpl: typeof fetch = fetch,
	) { }

	/**
	 * Whether the instance answers JSON, which is what connecting proves before anything is kept.
	 *
	 * SearXNG ships with JSON switched off, and the answer to a JSON request is then a 403 - which
	 * read as it stands says "forbidden" about a server that is merely configured for browsers. So
	 * that one is said as the setting that fixes it.
	 */
	async status(): Promise<{ readonly available: boolean; readonly error?: string }> {
		try {
			const response = await this.fetchImpl(searxngUrl(this.baseUrl, 'nexus code'), {
				signal: AbortSignal.timeout(SEARCH_MS),
				headers: { 'Accept': 'application/json' },
			});
			if (response.status === 403) {
				return { available: false, error: 'It answered, but JSON is turned off. Add json under search: formats: in its settings.yml and restart it.' };
			}
			if (!response.ok) {
				return { available: false, error: `It answered HTTP ${response.status}.` };
			}
			const json: unknown = await response.json().catch(() => undefined);
			if (typeof json !== 'object' || json === null || !Array.isArray((json as { results?: unknown }).results)) {
				return { available: false, error: 'It answered, but not with search results. Is this the address of a SearXNG instance?' };
			}
			return { available: true };
		} catch (error) {
			return { available: false, error: `It did not answer: ${error instanceof Error ? error.message : String(error)}` };
		}
	}

	async search(query: string, signal: AbortSignal): Promise<WebFound> {
		const { results: most, readPages } = this.settings();
		const response = await this.fetchImpl(searxngUrl(this.baseUrl, query), {
			signal: AbortSignal.any([signal, AbortSignal.timeout(SEARCH_MS)]),
			headers: { 'Accept': 'application/json' },
		});
		if (!response.ok) {
			throw new Error(`The search engine answered HTTP ${response.status}.`);
		}
		const results = resultsOf(await response.json(), clamp(most, 1, 20));
		const toRead = results.filter(one => mayReadPage(one.url)).slice(0, clamp(readPages, 0, 10));
		const read = await Promise.all(toRead.map(async one => [one.url, await this.page(one.url, signal)] as const));
		return { query, results, pages: new Map(read.filter((one): one is readonly [string, string] => !!one[1])) };
	}

	/** One page's text, or nothing where it could not be read in time or is not a page of text. */
	private async page(url: string, signal: AbortSignal): Promise<string | undefined> {
		try {
			const deadline = AbortSignal.any([signal, AbortSignal.timeout(PAGE_MS)]);
			let at = url;
			let response: Response | undefined;
			// Redirects are followed by hand, and only to somewhere that could have been read in the
			// first place: a redirect is the other way a public address ends up on this machine's
			// own network.
			for (let hop = 0; hop <= MOST_REDIRECTS; hop++) {
				response = await this.fetchImpl(at, { signal: deadline, headers: { 'Accept': 'text/html,text/plain' }, redirect: 'manual' });
				const next = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
				if (!next) {
					break;
				}
				void response.body?.cancel().catch(() => undefined);
				at = new URL(next, at).toString();
				if (!mayReadPage(at) || hop === MOST_REDIRECTS) {
					return undefined;
				}
			}
			if (!response || !response.ok || !response.body) {
				return undefined;
			}
			const type = response.headers.get('content-type') ?? '';
			if (!/text\/(html|plain)|application\/xhtml/i.test(type)) {
				void response.body.cancel().catch(() => undefined);
				return undefined;
			}
			const text = await readUpTo(response.body, MOST_PAGE_BYTES);
			const body = /html/i.test(type) ? pageText(text, MOST_PAGE_CHARS) : text.slice(0, MOST_PAGE_CHARS);
			return body.trim().length > 0 ? body : undefined;
		} catch {
			return undefined;
		}
	}
}

async function readUpTo(body: ReadableStream<Uint8Array>, most: number): Promise<string> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let text = '';
	let bytes = 0;
	try {
		while (bytes < most) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			bytes += value.byteLength;
			text += decoder.decode(value, { stream: true });
		}
	} finally {
		void reader.cancel().catch(() => undefined);
	}
	return text + decoder.decode();
}

function clamp(value: number, low: number, high: number): number {
	return Math.max(low, Math.min(high, Math.floor(Number.isFinite(value) ? value : low)));
}
