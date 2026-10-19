/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { SearxngSearch } from '../webSearch';

const SETTINGS = () => ({ results: 5, readPages: 2 });

/** A fetch that answers from a table by address and writes down every address it was asked. */
function fakeWeb(pages: Record<string, () => Response>): { fetch: typeof fetch; asked: string[] } {
	const asked: string[] = [];
	const answer = async (input: string | URL | Request) => {
		const url = String(input);
		asked.push(url);
		const page = Object.entries(pages).find(([prefix]) => url.startsWith(prefix))?.[1];
		return page ? page() : new Response('not found', { status: 404 });
	};
	return { fetch: answer as typeof fetch, asked };
}

const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const html = (body: string) => () => new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });

suite('Nexus AI - the search engine the reader connected', () => {

	test('connecting proves JSON comes back, and says what to change where it is switched off', async () => {
		const up = fakeWeb({ 'http://searx.test/search': json({ results: [] }) });
		const off = fakeWeb({ 'http://searx.test/search': () => new Response('Forbidden', { status: 403 }) });
		const notSearx = fakeWeb({ 'http://searx.test/search': json({ hello: 'world' }) });
		const down = { fetch: (async () => { throw new Error('ECONNREFUSED'); }) as typeof fetch };
		assert.deepStrictEqual(await Promise.all([
			new SearxngSearch('http://searx.test', SETTINGS, up.fetch).status(),
			new SearxngSearch('http://searx.test', SETTINGS, off.fetch).status(),
			new SearxngSearch('http://searx.test', SETTINGS, notSearx.fetch).status(),
			new SearxngSearch('http://searx.test', SETTINGS, down.fetch).status(),
		]), [
			{ available: true },
			{ available: false, error: 'It answered, but JSON is turned off. Add json under search: formats: in its settings.yml and restart it.' },
			{ available: false, error: 'It answered, but not with search results. Is this the address of a SearXNG instance?' },
			{ available: false, error: 'It did not answer: ECONNREFUSED' },
		]);
	});

	test('a search lists the hits and reads the first pages, never one on this machine, never past a redirect inward', async () => {
		const web = fakeWeb({
			'http://searx.test/search': json({
				results: [
					{ url: 'http://127.0.0.1:3000/admin', title: 'Local', content: 'mine' },
					{ url: 'https://docs.example.com/timers', title: 'Timers', content: 'about timers' },
					{ url: 'https://moved.example.com/', title: 'Moved', content: 'a redirect inward' },
					{ url: 'https://pdf.example.com/x.pdf', title: 'A PDF', content: 'not text' },
				],
			}),
			'https://docs.example.com/timers': html('<body><main><p>Advance the clock.</p></main></body>'),
			'https://moved.example.com/': () => new Response(null, { status: 302, headers: { location: 'http://192.168.0.1/' } }),
		});
		const found = await new SearxngSearch('http://searx.test', () => ({ results: 5, readPages: 3 }), web.fetch).search('timers', new AbortController().signal);
		assert.deepStrictEqual({
			results: found.results.map(one => one.title),
			pages: [...found.pages],
			asked: web.asked,
		}, {
			results: ['Local', 'Timers', 'Moved', 'A PDF'],
			pages: [['https://docs.example.com/timers', 'Advance the clock.']],
			asked: ['http://searx.test/search?q=timers&format=json', 'https://docs.example.com/timers', 'https://moved.example.com/', 'https://pdf.example.com/x.pdf'],
		});
	});

	test('no page is opened where the setting says none', async () => {
		const web = fakeWeb({ 'http://searx.test/search': json({ results: [{ url: 'https://docs.example.com/a', title: 'A', content: '' }] }) });
		await new SearxngSearch('http://searx.test', () => ({ results: 5, readPages: 0 }), web.fetch).search('a', new AbortController().signal);
		assert.deepStrictEqual(web.asked, ['http://searx.test/search?q=a&format=json']);
	});

	// The gate, read where it is kept: nothing hands out a search but a connection made by hand, and
	// both paths that search ask for it at the moment they search.
	test('both paths search only through what the Cloud tab connected', () => {
		const source = (...parts: string[]) => readFileSync(join(__dirname, '..', '..', 'src', ...parts), 'utf8');
		const connections = source('cloudConnections.ts');
		const panel = source('chatViewProvider.ts');
		const runner = source('agent', 'toolRunner.ts');
		const extension = source('extension.ts');
		assert.deepStrictEqual({
			searchersFilledOnlyByConnectAndRestore: [...connections.matchAll(/this\.searchers\.set\(/g)].length,
			handedOutFromTheConnections: extension.includes('() => connections.searcher()'),
			panelAsksBeforeSearching: /const searcher = this\.webSearch\(\);\n\t\tif \(!searcher\) \{/.test(panel),
			toolTaughtOnlyWithASearcher: panel.includes('const webSpecs = working && this.webSearch() ? [WEB_SEARCH_TOOL] : [];'),
			runnerAsksAtTheCall: runner.includes('const searcher = call.name === WEB_SEARCH_TOOL.name ? this.web() : undefined;'),
			noOtherFetchInThePanel: !/fetch\(/.test(panel),
		}, {
			searchersFilledOnlyByConnectAndRestore: 2,
			handedOutFromTheConnections: true,
			panelAsksBeforeSearching: true,
			toolTaughtOnlyWithASearcher: true,
			runnerAsksAtTheCall: true,
			noOtherFetchInThePanel: true,
		});
	});
});
