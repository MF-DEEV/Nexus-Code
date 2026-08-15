/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { CatalogStore, ModelCatalog } from '../modelCatalog';
import { BUNDLED_CATALOG } from '../pure/catalog';

const FIXTURES = join(__dirname, '../../src/pure/test/fixtures');

function fixture(name: string): string {
	return readFileSync(join(FIXTURES, name), 'utf8');
}

class Store implements CatalogStore {

	readonly held = new Map<string, unknown>();

	get<T>(key: string, fallback?: T): T | undefined {
		return this.held.has(key) ? this.held.get(key) as T : fallback;
	}

	update(key: string, value: unknown): Thenable<void> {
		this.held.set(key, value);
		return Promise.resolve();
	}
}

function answering(pages: Record<string, string | Error>, asked: string[] = []): typeof fetch {
	return (async (url: string | URL) => {
		const address = String(url);
		asked.push(address);
		const page = Object.entries(pages).find(([part]) => address.includes(part))?.[1];
		if (page === undefined) {
			throw new Error(`nothing served for ${address}`);
		}
		if (page instanceof Error) {
			throw page;
		}
		return { ok: true, status: 200, text: async () => page } as Response;
	}) as unknown as typeof fetch;
}

const LIBRARY_ENOUGH = Array.from({ length: 24 }, (_, at) =>
	`<a href="/library/model${at}"><p>A model</p><span>7b</span>`).join('\n');

suite('Nexus AI - fetching the catalog', () => {

	test('what the site answers is what the library shows, and it is kept', async () => {
		const store = new Store();
		const catalog = new ModelCatalog(store, () => true, answering({ '/library': LIBRARY_ENOUGH }), 1000, () => 1000);

		const answer = await catalog.entries();

		assert.deepStrictEqual({
			source: answer.source,
			count: answer.entries.length,
			error: answer.error,
			stored: (store.get<unknown[]>('nexusAi.catalog.entries') ?? []).length,
			at: store.get<number>('nexusAi.catalog.at'),
		}, { source: 'site', count: 24, error: undefined, stored: 24, at: 1000 });
	});

	test('a second look inside the day is answered from what was kept, without asking again', async () => {
		const store = new Store();
		const asked: string[] = [];
		const catalog = new ModelCatalog(store, () => true, answering({ '/library': LIBRARY_ENOUGH }, asked), 1000, () => 1000);
		await catalog.entries();

		const later = new ModelCatalog(store, () => true, answering({ '/library': LIBRARY_ENOUGH }, asked), 1000, () => 1000 + 60_000);
		const answer = await later.entries();

		assert.deepStrictEqual({ source: answer.source, count: answer.entries.length, requests: asked.length }, {
			source: 'cache',
			count: 24,
			requests: 1,
		});
	});

	test('a day later it looks again', async () => {
		const store = new Store();
		const asked: string[] = [];
		await new ModelCatalog(store, () => true, answering({ '/library': LIBRARY_ENOUGH }, asked), 1000, () => 0).entries();
		const stale = new ModelCatalog(store, () => true, answering({ '/library': LIBRARY_ENOUGH }, asked), 1000, () => 13 * 60 * 60 * 1000);

		assert.strictEqual((await stale.entries()).source, 'site');
		assert.strictEqual(asked.length, 2);
	});

	test('with the site unreachable and nothing kept, the built-in list stands in and says why', async () => {
		const catalog = new ModelCatalog(new Store(), () => true, answering({ '/library': new Error('getaddrinfo ENOTFOUND') }), 1000, () => 0);

		const answer = await catalog.entries();

		assert.deepStrictEqual({ source: answer.source, count: answer.entries.length, error: answer.error }, {
			source: 'bundled',
			count: BUNDLED_CATALOG.length,
			error: 'getaddrinfo ENOTFOUND',
		});
	});

	test('with the site unreachable but something kept, what was kept stands', async () => {
		const store = new Store();
		await new ModelCatalog(store, () => true, answering({ '/library': LIBRARY_ENOUGH }), 1000, () => 0).entries();
		const offline = new ModelCatalog(store, () => true, answering({ '/library': new Error('offline') }), 1000, () => 13 * 60 * 60 * 1000);

		const answer = await offline.entries();

		assert.deepStrictEqual({ source: answer.source, count: answer.entries.length, error: answer.error }, {
			source: 'cache',
			count: 24,
			error: 'offline',
		});
	});

	test('a page that parses to almost nothing is a broken read, not an empty catalogue', async () => {
		const catalog = new ModelCatalog(new Store(), () => true, answering({ '/library': '<html><body>Sorry</body></html>' }), 1000, () => 0);

		const answer = await catalog.entries();

		assert.deepStrictEqual({ source: answer.source, error: answer.error }, {
			source: 'bundled',
			error: 'ollama.com listed 0 models',
		});
	});

	test('an HTTP error says so rather than being read as a page', async () => {
		const failing = (async () => ({ ok: false, status: 503, text: async () => '' } as Response)) as unknown as typeof fetch;
		const catalog = new ModelCatalog(new Store(), () => true, failing, 1000, () => 0);

		assert.strictEqual((await catalog.entries()).error, 'HTTP 503');
	});

	test('with browsing online off, nothing is asked of the site at all', async () => {
		const asked: string[] = [];
		const catalog = new ModelCatalog(new Store(), () => false, answering({ '/library': LIBRARY_ENOUGH }, asked), 1000, () => 0);

		const answer = await catalog.entries();

		assert.deepStrictEqual({
			source: answer.source,
			requests: asked.length,
			variants: (await catalog.variants('qwen2.5-coder')).length,
			search: (await catalog.search('qwen')).length,
		}, { source: 'bundled', requests: 0, variants: 0, search: 0 });
	});

	test('two looks at once make one request', async () => {
		const asked: string[] = [];
		const catalog = new ModelCatalog(new Store(), () => true, answering({ '/library': LIBRARY_ENOUGH }, asked), 1000, () => 0);

		const [first, second] = await Promise.all([catalog.entries(), catalog.entries()]);

		assert.deepStrictEqual({ requests: asked.length, same: first.entries.length === second.entries.length }, { requests: 1, same: true });
	});

	test('the variants of a model are read once, kept, and offered without asking again', async () => {
		const store = new Store();
		const asked: string[] = [];
		const catalog = new ModelCatalog(store, () => true, answering({ '/tags': fixture('tags.html') }, asked), 1000, () => 0);

		const first = await catalog.variants('qwen2.5-coder');
		const again = await catalog.variants('qwen2.5-coder');
		const remembered = new ModelCatalog(store, () => true, answering({}, asked), 1000, () => 0);

		assert.deepStrictEqual({
			tags: first.map(one => one.tag),
			requests: asked.length,
			sameTwice: first === again,
			afterRestart: remembered.knownVariants('qwen2.5-coder')?.map(one => one.tag),
			askedFor: asked[0],
		}, {
			tags: ['latest', '7b', '0.5b', '1.5b-base-q4_K_M'],
			requests: 1,
			sameTwice: true,
			afterRestart: ['latest', '7b', '0.5b', '1.5b-base-q4_K_M'],
			askedFor: 'https://ollama.com/library/qwen2.5-coder/tags',
		});
	});

	test('a model whose tags cannot be read reports no variants rather than failing', async () => {
		const catalog = new ModelCatalog(new Store(), () => true, answering({ '/tags': new Error('nope') }), 1000, () => 0);

		assert.deepStrictEqual(await catalog.variants('ghost'), []);
	});

	test('searching asks the site for what the local list may not have', async () => {
		const asked: string[] = [];
		const catalog = new ModelCatalog(new Store(), () => true, answering({ '/search': fixture('library.html') }, asked), 1000, () => 0);

		const found = await catalog.search('qwen coder');

		assert.deepStrictEqual({ names: found.map(one => one.name), askedFor: asked[0] }, {
			names: ['llama3.1', 'nomic-embed-text', 'qwen2.5-coder', 'internlm2'],
			askedFor: 'https://ollama.com/search?q=qwen%20coder',
		});
	});

	test('an empty search asks nothing', async () => {
		const asked: string[] = [];
		const catalog = new ModelCatalog(new Store(), () => true, answering({ '/search': fixture('library.html') }, asked), 1000, () => 0);

		assert.deepStrictEqual({ found: (await catalog.search('   ')).length, requests: asked.length }, { found: 0, requests: 0 });
	});
});
