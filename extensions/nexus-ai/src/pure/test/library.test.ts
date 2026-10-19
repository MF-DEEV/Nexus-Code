/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { BUNDLED_CATALOG, CatalogVariant, parseCatalog, parseVariants } from '../catalog';
import { cloudNote, installedTagsOf, libraryState, LibraryInput, noteFor } from '../library';
import { CLOUD_SERVICES, CloudConnectionState } from '../cloud';

const FIXTURES = join(__dirname, '../../../src/pure/test/fixtures');

function fixture(name: string): string {
	return readFileSync(join(FIXTURES, name), 'utf8');
}

function input(over: Partial<LibraryInput> = {}): LibraryInput {
	return {
		entries: parseCatalog(fixture('library.html')),
		source: 'site',
		loading: false,
		query: '',
		filter: 'all',
		tab: 'local',
		installed: [],
		variants: new Map<string, readonly CatalogVariant[]>(),
		connections: [],
		chosen: '',
		...over,
	};
}

suite('Nexus AI - what the model library is told to draw', () => {

	test('every model comes across with the one size a click would install', () => {
		const state = libraryState(input());

		assert.deepStrictEqual(state.entries.map(one => `${one.name}:${one.recommended} ${one.chats ? 'chat' : 'mute'}`), [
			'qwen2.5-coder:7b chat',
			'llama3.1:8b chat',
			'internlm2:7b chat',
			'nomic-embed-text:latest mute',
		]);
	});

	test('what is installed is named against the model it belongs to, tag by tag', () => {
		const state = libraryState(input({
			installed: ['qwen2.5-coder:7b', 'qwen2.5-coder:1.5b', 'llama3.1:latest', 'qwen2.5-coder-extra:7b'],
		}));

		assert.deepStrictEqual(state.entries.map(one => ({ name: one.name, installed: one.installed })), [
			{ name: 'qwen2.5-coder', installed: ['qwen2.5-coder:7b', 'qwen2.5-coder:1.5b'] },
			{ name: 'llama3.1', installed: ['llama3.1:latest'] },
			{ name: 'internlm2', installed: [] },
			{ name: 'nomic-embed-text', installed: [] },
		]);
	});

	test('the models the picker offers up front are marked and drawn first, however the list is narrowed', () => {
		const marked = (over: Partial<LibraryInput>) => libraryState(input({ entries: BUNDLED_CATALOG, ...over })).entries
			.map(one => `${one.name}${one.suggested ? ' *' : ''}`);

		assert.deepStrictEqual({
			everything: marked({}).slice(0, 6),
			searched: marked({ query: 'llama' }),
			filtered: marked({ filter: 'code' }),
		}, {
			everything: ['qwen2.5-coder *', 'codellama *', 'llama3.2 *', 'deepseek-r1 *', 'qwen3', 'gemma3'],
			searched: ['codellama *', 'llama3.2 *', 'llama3.1'],
			filtered: ['qwen2.5-coder *', 'codellama *', 'codegemma', 'starcoder2', 'deepseek-coder-v2', 'granite-code'],
		});
	});

	test('a model installed without a tag at all still counts as installed', () => {
		assert.deepStrictEqual({
			bare: installedTagsOf('mistral', ['mistral']),
			tagged: installedTagsOf('mistral', ['mistral:7b']),
			neighbour: installedTagsOf('mistral', ['mistral-nemo:12b']),
		}, {
			bare: ['mistral'],
			tagged: ['mistral:7b'],
			neighbour: [],
		});
	});

	test('the sizes measured for a model reach the card that shows them', () => {
		const variants = new Map([['qwen2.5-coder', parseVariants(fixture('tags.html'))]]);
		const state = libraryState(input({ variants }));
		const coder = state.entries.find(one => one.name === 'qwen2.5-coder');

		assert.deepStrictEqual({
			measured: coder?.variants?.map(one => `${one.tag} ${one.size}`),
			others: state.entries.filter(one => one.variants !== undefined).map(one => one.name),
		}, {
			measured: ['latest 4.7 GB', '7b 4.7 GB', '0.5b 398 MB', '1.5b-base-q4_K_M 986 MB'],
			others: ['qwen2.5-coder'],
		});
	});

	test('a search narrows what is drawn but never what is counted', () => {
		const state = libraryState(input({ query: 'qwen' }));

		assert.deepStrictEqual({ drawn: state.entries.map(one => one.name), total: state.total, query: state.query }, {
			drawn: ['qwen2.5-coder'],
			total: 4,
			query: 'qwen',
		});
	});

	test('a filter and a search apply together', () => {
		assert.deepStrictEqual({
			code: libraryState(input({ filter: 'code' })).entries.map(one => one.name),
			codeAndSearch: libraryState(input({ filter: 'code', query: 'llama' })).entries.map(one => one.name),
			embeddings: libraryState(input({ filter: 'embedding' })).entries.map(one => one.name),
		}, {
			code: ['qwen2.5-coder'],
			codeAndSearch: [],
			embeddings: ['nomic-embed-text'],
		});
	});

	test('what is being downloaded and how it went are carried through', () => {
		const state = libraryState(input({
			pulling: { model: 'qwen2.5-coder:7b', status: 'pulling manifest', completed: 12, total: 48 },
			settled: { model: 'llama3.1:8b', error: 'no space left on device' },
			chosen: 'llama3.1:latest',
		}));

		assert.deepStrictEqual({ pulling: state.pulling, settled: state.settled, chosen: state.chosen }, {
			pulling: { model: 'qwen2.5-coder:7b', status: 'pulling manifest', completed: 12, total: 48 },
			settled: { model: 'llama3.1:8b', error: 'no space left on device' },
			chosen: 'llama3.1:latest',
		});
	});

	test('the note says where the list came from, and admits when it is not the site', () => {
		const four = parseCatalog(fixture('library.html'));

		assert.deepStrictEqual({
			site: noteFor({ entries: four, source: 'site', loading: false }),
			cache: noteFor({ entries: four, source: 'cache', loading: false }),
			stale: noteFor({ entries: four, source: 'cache', loading: false, error: 'offline' }),
			bundled: noteFor({ entries: four, source: 'bundled', loading: false, error: 'ENOTFOUND' }),
			off: noteFor({ entries: four, source: 'bundled', loading: false }),
			starting: noteFor({ entries: [], source: 'bundled', loading: true }),
			one: noteFor({ entries: four.slice(0, 1), source: 'site', loading: false }),
		}, {
			site: '4 models from ollama.com',
			cache: '4 models from ollama.com',
			stale: '4 models from the last time ollama.com answered — offline',
			bundled: '4 models Nexus Code knows of — ollama.com could not be reached (ENOTFOUND)',
			off: '4 models Nexus Code knows of — browsing online is off',
			starting: 'Asking ollama.com what it has…',
			one: '1 model from ollama.com',
		});
	});
	// A search engine connected is not a question leaving this machine, so the line that says every
	// question is answered here stays true - and the count is of the services that answer.
	test('the Cloud tab counts the services that answer, and a connected search engine apart', () => {
		const state = (service: string): CloudConnectionState => ({ service, connected: true, busy: false, detail: '', error: '', baseUrl: '', models: [] });
		const answering = CLOUD_SERVICES.filter(one => one.kind !== 'search').length;
		assert.deepStrictEqual([
			cloudNote([]),
			cloudNote([state('searxng')]),
			cloudNote([state('anthropic'), state('searxng')]),
		], [
			`Nothing connected — every question is answered on this machine. ${answering} services can be connected.`,
			`Nothing connected — every question is answered on this machine. ${answering} services can be connected. Web search is connected, for @web and the agent.`,
			`1 of ${answering} services connected. Web search is connected, for @web and the agent.`,
		]);
	});
});
