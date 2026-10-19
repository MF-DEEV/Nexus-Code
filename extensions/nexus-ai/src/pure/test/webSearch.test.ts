/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { mayReadPage, pageText, resultsOf, searxngUrl, sourcesOf, webBlock, webQueryOf } from '../webSearch';

/** SearXNG's answer, as its JSON format writes it - trimmed to the fields that are read. */
const ANSWER = {
	query: 'vitest fake timers',
	results: [
		{ url: 'https://vitest.dev/guide/mocking', title: 'Mocking | Guide &amp; Vitest', content: 'Use <b>vi.useFakeTimers()</b>  to\n control time.', engine: 'duckduckgo' },
		{ url: 'https://vitest.dev/guide/mocking', title: 'Same page, second engine', content: '', engine: 'brave' },
		{ url: 'ftp://files.example.com/x', title: 'Not a web page', content: '' },
		{ title: 'No address at all' },
		'not even an object',
		{ url: 'https://stackoverflow.com/q/1', content: 'advanceTimersByTime moves the clock.' },
	],
};

suite('Nexus AI - searching the web', () => {

	test('the engine is asked its JSON endpoint, with the query encoded', () => {
		assert.deepStrictEqual(
			[searxngUrl('http://localhost:8888/', 'a&b c'), searxngUrl('https://searx.example.org/searx', 'x')],
			['http://localhost:8888/search?q=a%26b%20c&format=json', 'https://searx.example.org/searx/search?q=x&format=json'],
		);
	});

	test('its answer is read defensively: web addresses only, each once, best first, at most so many', () => {
		assert.deepStrictEqual({
			all: resultsOf(ANSWER, 10),
			two: resultsOf(ANSWER, 1).length,
			none: [resultsOf(undefined, 5), resultsOf({ results: 'no' }, 5), resultsOf(ANSWER, 0)],
		}, {
			all: [
				{ url: 'https://vitest.dev/guide/mocking', title: 'Mocking | Guide & Vitest', snippet: 'Use vi.useFakeTimers() to control time.' },
				{ url: 'https://stackoverflow.com/q/1', title: 'https://stackoverflow.com/q/1', snippet: 'advanceTimersByTime moves the clock.' },
			],
			two: 1,
			none: [[], [], []],
		});
	});

	// A result pointing back at this machine or its network is not a page about the question; it is
	// a request to something here that nobody asked to make.
	test('only an ordinary public address is opened', () => {
		const urls = [
			'https://vitest.dev/guide', 'http://example.com:8080/a',
			'http://localhost:3000', 'http://app.localhost', 'http://127.0.0.1/', 'http://10.1.2.3/', 'http://192.168.1.1',
			'http://172.16.0.1', 'http://169.254.169.254/latest/meta-data', 'http://[::1]:80/', 'http://[fd00::1]/', 'http://router/',
			'http://printer.local/', 'file:///etc/passwd', 'not a url',
			// The same addresses spelled otherwise, which `URL` normalises or this check reads through.
			'http://0x7f000001/', 'http://2130706433/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:192.168.0.1]/', 'http://100.64.0.1/', 'http://[fe90::1]/',
			// And their public neighbours, which are pages like any other.
			'http://[::ffff:8.8.8.8]/', 'http://100.128.0.1/', 'http://172.32.0.1/',
			// A name written fully qualified, with its trailing dot, is the same name.
			'http://localhost./', 'http://foo.localhost.:8080/', 'http://printer.local./', 'http://router./',
		];
		assert.deepStrictEqual(urls.filter(mayReadPage), ['https://vitest.dev/guide', 'http://example.com:8080/a', 'http://[::ffff:8.8.8.8]/', 'http://100.128.0.1/', 'http://172.32.0.1/']);
	});

	test('a page is cut down to its prose: the article where it marks one, no scripts or styles, at most so many characters', () => {
		const html = '<html><head><title>T</title><style>body{}</style></head><body><nav>Home | Docs</nav>'
			+ '<script>var secret = 1;</script><main><h1>Fake timers</h1><p>Call <code>vi.useFakeTimers()</code> first &amp; then advance.</p></main>'
			+ '<footer>© someone</footer></body></html>';
		assert.deepStrictEqual([
			pageText(html, 1000),
			pageText('<body><p>one two three four five</p></body>', 12),
			pageText('<p>no body at all</p>', 1000),
		], [
			'Fake timers Call vi.useFakeTimers() first & then advance.',
			'one two …',
			'no body at all',
		]);
	});

	// A custom element is not the element its name starts with, and a page that never closes its tags
	// is read in one pass: a lazy regex over it took nine seconds for 800 KB on the extension host.
	test('a page is read in one pass whatever its tags, and a custom element is not the element it starts with', () => {
		const started = Date.now();
		const pathological = [
			pageText('<nav-item>link</nav-item>'.repeat(32_000), 12_000).length,
			pageText('<nav '.repeat(200_000), 12_000),
			pageText('<a'.repeat(500_000), 12_000),
			pageText('<script>x'.repeat(100_000), 12_000),
		];
		assert.deepStrictEqual({
			pathological,
			quick: Date.now() - started < 1000,
			customElements: pageText('<header-bar>Top</header-bar><p>IMPORTANT CONTENT</p><header>h</header>', 1000),
			closedByItsOwnName: pageText('<nav><a>x</a></nav-item>still nav</nav><p>after</p>', 1000),
		}, {
			pathological: [12_001, '', '', ''],
			quick: true,
			customElements: 'Top IMPORTANT CONTENT',
			closedByItsOwnName: 'after',
		});
	});

	test('what the model is given numbers every source with its address, and cuts the pages to fit rather than the list', () => {
		const results = resultsOf(ANSWER, 10);
		const found = { query: 'vitest fake timers', results, pages: new Map([[results[0].url, 'word '.repeat(2000).trim()]]) };
		const block = webBlock(found, 1500);
		assert.deepStrictEqual({
			starts: block.split('\n')[0],
			numbered: ['[1] Mocking | Guide & Vitest\nhttps://vitest.dev/guide/mocking', '[2] https://stackoverflow.com/q/1\nhttps://stackoverflow.com/q/1'].every(one => block.includes(one)),
			pageCut: block.includes('From the page:\nword word') && block.endsWith('advanceTimersByTime moves the clock.'),
			fits: block.length <= 1500,
			tooSmallForPages: webBlock(found, 100).includes('From the page'),
			nothing: webBlock({ query: 'q', results: [], pages: new Map() }, 1000),
			sources: sourcesOf(found),
		}, {
			starts: 'What a web search for "vitest fake timers" found. These are pages on the web, not this project; say which one an answer comes from by its number and address.',
			numbered: true,
			pageCut: true,
			fits: true,
			tooSmallForPages: false,
			nothing: 'The web was searched for "q" and nothing came back.',
			sources: ['https://vitest.dev/guide/mocking', 'https://stackoverflow.com/q/1'],
		});
	});

	// The pill reads as "the web" in the sentence, and the reader's own code is not sent to somebody
	// else's search engine because it was in the same message.
	test('the query is the question without the pill\'s words or any code in it', () => {
		assert.deepStrictEqual([
			webQueryOf('how do I mock timers in vitest, search the web'),
			webQueryOf('the web: what does ERR_REQUIRE_ESM mean'),
			webQueryOf('why does `const secret = load()` throw\n```ts\nconst key = "sk-123";\n```\nfrom the web'),
			webQueryOf('the web'),
			webQueryOf('x'.repeat(500)).length,
			webQueryOf('what does the web worker API do'),
			webQueryOf('search the web for vitest fake timers'),
			webQueryOf('why does this fail\n~~~\nconst key = "sk-123";\n~~~'),
			webQueryOf('why does this fail:\n    const key = "sk-123";\nthe web'),
			// As the composer sends it with the pill first - measured in the window, this went out
			// as "the web what options does frobnicate take".
			webQueryOf('the web what options does frobnicate take in Zorblax 4.2?'),
			webQueryOf('the web worker API'),
		], [
			'how do I mock timers in vitest',
			'what does ERR_REQUIRE_ESM mean',
			'why does throw',
			'',
			200,
			'what does the web worker API do',
			'vitest fake timers',
			'why does this fail',
			'why does this fail',
			'what options does frobnicate take in Zorblax 4.2?',
			'the web worker API',
		]);
	});
});
