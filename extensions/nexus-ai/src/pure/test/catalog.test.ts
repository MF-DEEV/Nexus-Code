/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
	BUNDLED_CATALOG, CatalogEntry, matchesFilter, parametersOfTag, parseCatalog, parseVariants,
	popularModels, readPulls, recommendedTag, searchCatalog,
} from '../catalog';

const FIXTURES = join(__dirname, '../../../src/pure/test/fixtures');

function fixture(name: string): string {
	return readFileSync(join(FIXTURES, name), 'utf8');
}

function shape(entry: CatalogEntry) {
	return `${entry.name} [${entry.sizes.join(' ')}] ${entry.purpose}${entry.capabilities.length ? ` (${entry.capabilities.join(',')})` : ''} ${entry.pulls ?? '?'}`;
}

suite('Nexus AI - the model catalog', () => {

	test('a library page is read as models, sizes, capabilities and pulls', () => {
		assert.deepStrictEqual(parseCatalog(fixture('library.html')).map(shape), [
			'llama3.1 [8b 70b 405b] general (tools) 118500000',
			'nomic-embed-text [] embedding (embedding) 82400000',
			'qwen2.5-coder [0.5b 1.5b 3b 7b 14b 32b] code (tools) 20300000',
			'internlm2 [1m 1.8b 7b 20b] general 996000',
		]);
	});

	test('the description and the state of a model come across whole', () => {
		const [llama, nomic] = parseCatalog(fixture('library.html'));

		assert.deepStrictEqual({
			description: llama.description,
			family: llama.family,
			updated: llama.updated,
			embeddingsCannotChat: nomic.chats,
			chatCan: llama.chats,
		}, {
			description: 'Llama 3.1 is a new state-of-the-art model from Meta available in 8B, 70B and 405B parameter sizes.',
			family: 'llama',
			updated: '1 year ago',
			embeddingsCannotChat: false,
			chatCan: true,
		});
	});

	test('a pull count is never mistaken for a parameter size', () => {
		const card = `<a href="/library/counted"><p>A model</p>
			<span>tools</span><span>3b</span>
			<p class="my-4 flex"><span>118.5M</span><span>&nbsp;Pulls</span><span>93</span><span>&nbsp;Tags</span></p>`;
		const [entry] = parseCatalog(card);

		assert.deepStrictEqual({ sizes: entry.sizes, capabilities: entry.capabilities, pulls: entry.pulls }, {
			sizes: ['3b'],
			capabilities: ['tools'],
			pulls: 118500000,
		});
	});

	test('nothing that is not a library page yields a model', () => {
		assert.deepStrictEqual({
			empty: parseCatalog('').length,
			prose: parseCatalog('<html><body><p>Nothing to see</p></body></html>').length,
			cut: parseCatalog('<a href="/library/').length,
			variantsOfNothing: parseVariants('<html></html>').length,
		}, { empty: 0, prose: 0, cut: 0, variantsOfNothing: 0 });
	});

	test('a tags page is read as the variants a person picks between', () => {
		assert.deepStrictEqual(parseVariants(fixture('tags.html')), [
			{ tag: 'latest', size: '4.7 GB', context: '32K' },
			{ tag: '7b', size: '4.7 GB', context: '32K' },
			{ tag: '0.5b', size: '398 MB', context: '32K' },
			{ tag: '1.5b-base-q4_K_M', size: '986 MB', context: '32K' },
		]);
	});

	test('a variant is still listed when the one before it is the same download', () => {
		const tags = parseVariants(fixture('tags.html')).map(one => one.tag);

		assert.deepStrictEqual({ hasLatest: tags.includes('latest'), hasSeven: tags.includes('7b') }, { hasLatest: true, hasSeven: true });
	});

	test('one click installs a size that runs on a laptop', () => {
		const entries = parseCatalog(fixture('library.html'));

		assert.deepStrictEqual(entries.map(entry => `${entry.name}:${recommendedTag(entry)}`), [
			'llama3.1:8b',
			'nomic-embed-text:latest',
			'qwen2.5-coder:7b',
			'internlm2:7b',
		]);
	});

	test('a model that only comes big offers its smallest', () => {
		const huge = parseCatalog('<a href="/library/behemoth"><p>Big</p><span>70b</span><span>405b</span>');

		assert.strictEqual(recommendedTag(huge[0]), '70b');
	});

	test('sizes and pull counts are read as the numbers they say', () => {
		assert.deepStrictEqual({
			pulls: ['118.5M', '2.3B', '996K', '93', '1,024', 'plenty'].map(readPulls),
			parameters: ['7b', '1.5b', '405b', '135m', '8x7b', 'latest', ''].map(parametersOfTag),
		}, {
			pulls: [118500000, 2300000000, 996000, 93, 1024, undefined],
			parameters: [7, 1.5, 405, 0.135, 56, undefined, undefined],
		});
	});

	test('a filter keeps only what it names', () => {
		const entries = parseCatalog(fixture('library.html'));
		const kept = (filter: Parameters<typeof matchesFilter>[1]) => entries.filter(entry => matchesFilter(entry, filter)).map(entry => entry.name);

		assert.deepStrictEqual({
			all: kept('all').length,
			code: kept('code'),
			tools: kept('tools'),
			embedding: kept('embedding'),
			vision: kept('vision'),
			reasoning: kept('reasoning'),
		}, {
			all: 4,
			code: ['qwen2.5-coder'],
			tools: ['llama3.1', 'qwen2.5-coder'],
			embedding: ['nomic-embed-text'],
			vision: [],
			reasoning: [],
		});
	});

	test('search reads the name, the description and the badges, every word of it', () => {
		const entries = parseCatalog(fixture('library.html'));
		const found = (query: string, filter?: Parameters<typeof searchCatalog>[2]) => searchCatalog(entries, query, filter).map(entry => entry.name);

		assert.deepStrictEqual({
			byName: found('qwen'),
			byDescription: found('meta'),
			bothWords: found('code fixing'),
			bySize: found('405b'),
			withFilter: found('qwen', 'embedding'),
			nothing: found('nothing here matches'),
			blank: found('  ').length,
		}, {
			byName: ['qwen2.5-coder'],
			byDescription: ['llama3.1'],
			bothWords: ['qwen2.5-coder'],
			bySize: ['llama3.1'],
			withFilter: [],
			nothing: [],
			blank: 4,
		});
	});

	test('the models offered up front are ones that fit, coding models first', () => {
		const entries = parseCatalog(fixture('library.html'));

		assert.deepStrictEqual(popularModels(entries, 3), [
			{ model: 'qwen2.5-coder:7b', family: 'qwen' },
			{ model: 'llama3.1:8b', family: 'llama' },
			{ model: 'internlm2:7b', family: 'internlm' },
		]);
	});

	test('the built-in list stands in for the site, and says the same kind of thing', () => {
		const names = BUNDLED_CATALOG.map(entry => entry.name);

		assert.deepStrictEqual({
			duplicates: names.filter((name, at) => names.indexOf(name) !== at),
			withoutDescription: BUNDLED_CATALOG.filter(entry => entry.description.length < 20).map(entry => entry.name),
			chats: BUNDLED_CATALOG.filter(entry => !entry.chats).map(entry => entry.name),
			offered: popularModels(BUNDLED_CATALOG, 4).map(one => one.model),
		}, {
			duplicates: [],
			withoutDescription: [],
			chats: ['nomic-embed-text'],
			offered: ['qwen2.5-coder:7b', 'codellama:7b', 'llama3.2:3b', 'deepseek-r1:8b'],
		});
	});

	test('what the page writes as an entity is read as the character it means', () => {
		const entries = parseCatalog('<a href="/library/x"><p>Tools &amp; things &#8212; &quot;quoted&quot;, caf&#233;</p>');

		assert.strictEqual(entries[0].description, 'Tools & things — "quoted", café');
	});
});
