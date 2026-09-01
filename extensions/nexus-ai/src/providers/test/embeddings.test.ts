/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { canEmbedFromShow } from '../../pure/fimFamilies';
import { ModelProvider } from '../modelProvider';
import { ModelRouter } from '../modelRouter';
import { OllamaProvider } from '../ollamaProvider';

// Never the real base URL: the default fetch would otherwise reach a live Ollama on localhost and a
// test that forgot its fake would pass for the wrong reason.
const UNROUTABLE = () => 'http://127.0.0.1:1';

interface Recorded {
	url: string;
	body: Record<string, unknown>;
}

function recordingFetch(responses: Response[]): { fetch: typeof fetch; requests: Recorded[] } {
	const requests: Recorded[] = [];
	let index = 0;
	const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
		requests.push({
			url: String(input),
			body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {},
		});
		return responses[Math.min(index++, responses.length - 1)];
	}) as typeof fetch;
	return { fetch: fetchImpl, requests };
}

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** A backend with nothing but the parts the router needs to dispatch. */
function backend(overrides: Partial<ModelProvider>): ModelProvider {
	return {
		id: 'fake',
		displayName: 'Some Service',
		status: async () => ({ available: true, baseUrl: '' }),
		listModels: async () => [],
		pullModel: async () => { },
		chat: async () => ({}),
		complete: async () => '',
		...overrides,
	};
}

suite('embeddings', () => {

	test('a batch goes in one request, with the window and truncation the endpoint needs', async () => {
		const { fetch: fetchImpl, requests } = recordingFetch([json({ embeddings: [[1, 0], [0, 1]] })]);
		const provider = new OllamaProvider(UNROUTABLE, fetchImpl);

		const vectors = await provider.embed('nomic-embed-text', ['first', 'second'], AbortSignal.timeout(1000), {
			contextWindow: 2048, truncate: true, keepAlive: '5m',
		});

		assert.deepStrictEqual({
			url: requests[0].url,
			body: requests[0].body,
			// The array arrives as it went in, in order, and as floats rather than as JSON numbers.
			vectors: vectors.map(one => [...one]),
			widths: vectors.map(one => one.length),
		}, {
			url: 'http://127.0.0.1:1/api/embed',
			body: {
				model: 'nomic-embed-text',
				input: ['first', 'second'],
				truncate: true,
				keep_alive: '5m',
				options: { num_ctx: 2048 },
			},
			vectors: [[1, 0], [0, 1]],
			widths: [2, 2],
		});
	});

	test('an answer with the wrong number of rows is refused rather than stored', () => {
		// Every row after a missing one would be attributed to the wrong passage, and nothing on
		// screen would ever say so. There is no recovering from that, only rebuilding.
		const { fetch: fetchImpl } = recordingFetch([json({ embeddings: [[1, 0]] })]);
		const provider = new OllamaProvider(UNROUTABLE, fetchImpl);
		return assert.rejects(
			() => provider.embed('nomic-embed-text', ['first', 'second'], AbortSignal.timeout(1000)),
			/2 vectors and got 1/);
	});

	test('nothing to embed is not a request', async () => {
		const { fetch: fetchImpl, requests } = recordingFetch([json({ embeddings: [] })]);
		const provider = new OllamaProvider(UNROUTABLE, fetchImpl);
		assert.deepStrictEqual({
			vectors: await provider.embed('m', [], AbortSignal.timeout(1000)),
			requests: requests.length,
		}, { vectors: [], requests: 0 });
	});

	test('an error in the body is an error, not an empty answer', () => {
		const { fetch: fetchImpl } = recordingFetch([json({ error: 'model requires more system memory' })]);
		const provider = new OllamaProvider(UNROUTABLE, fetchImpl);
		return assert.rejects(
			() => provider.embed('m', ['x'], AbortSignal.timeout(1000)),
			/more system memory/);
	});

	test('whether a model embeds is read from what the server said, not from its name', () => {
		assert.deepStrictEqual({
			modern: canEmbedFromShow({ capabilities: ['embedding'] }),
			modernGenerative: canEmbedFromShow({ capabilities: ['completion', 'tools', 'insert'] }),
			// Older servers report no capabilities at all. An embedding model pools its token
			// vectors into one and says so in its metadata; a generative model has no reason to.
			olderEmbedder: canEmbedFromShow({ model_info: { 'bert.pooling_type': 2 } }),
			olderGenerative: canEmbedFromShow({ model_info: { 'qwen2.context_length': 32768 } }),
			nothingAnswered: canEmbedFromShow(undefined),
		}, {
			modern: true, modernGenerative: false,
			olderEmbedder: true, olderGenerative: false, nothingAnswered: false,
		});
	});

	test('a backend with no embeddings refuses rather than approximating', async () => {
		const router = new ModelRouter(backend({}), {
			providerFor: () => backend({ displayName: 'Anthropic' }),
			models: () => [],
			ready: async () => { },
		});
		await assert.rejects(
			() => router.embed('anthropic/claude-sonnet-4', ['x'], AbortSignal.timeout(1000)),
			/Anthropic cannot make embeddings/);
		assert.strictEqual(await router.canEmbed('anthropic/claude-sonnet-4'), false);
	});

	test('the local backend is where an embedding is asked for', async () => {
		const asked: string[][] = [];
		const local = backend({
			embed: async (_model, texts) => { asked.push([...texts]); return [new Float32Array([1])]; },
			canEmbed: async () => true,
		});
		const router = new ModelRouter(local, { providerFor: () => undefined, models: () => [], ready: async () => { } });

		const vectors = await router.embed('nomic-embed-text', ['passage'], AbortSignal.timeout(1000));
		assert.deepStrictEqual({
			asked,
			vectors: vectors.map(one => [...one]),
			capable: await router.canEmbed('nomic-embed-text'),
		}, { asked: [['passage']], vectors: [[1]], capable: true });
	});
});
