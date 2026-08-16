/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { AnthropicProvider } from '../anthropicProvider';
import { ModelInfo, ModelProvider } from '../modelProvider';
import { ModelRouter } from '../modelRouter';
import { OpenAiProvider } from '../openAiProvider';

interface Asked {
	url: string;
	headers: Record<string, string>;
	body: Record<string, unknown>;
}

/** A fetch that answers with the given body, remembering exactly what it was asked. */
function answering(body: string, options: { ok?: boolean; status?: number; json?: unknown } = {}): { fetch: typeof fetch; asked: Asked[] } {
	const asked: Asked[] = [];
	const fetchImpl = (async (url: string, init?: RequestInit) => {
		asked.push({
			url: String(url),
			headers: (init?.headers ?? {}) as Record<string, string>,
			body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {},
		});
		return {
			ok: options.ok !== false,
			status: options.status ?? 200,
			body: streamOf(body),
			json: async () => options.json ?? JSON.parse(body),
			text: async () => body,
		};
	}) as unknown as typeof fetch;
	return { fetch: fetchImpl, asked };
}

/** A body delivered in awkward pieces, because a chunk boundary is not a line boundary. */
function streamOf(text: string): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	const pieces: Uint8Array[] = [];
	for (let at = 0; at < text.length; at += 7) {
		pieces.push(encoder.encode(text.slice(at, at + 7)));
	}
	let next = 0;
	return {
		[Symbol.asyncIterator]() {
			return {
				async next() {
					return next < pieces.length ? { value: pieces[next++], done: false } : { value: undefined, done: true };
				},
			};
		},
	} as unknown as ReadableStream<Uint8Array>;
}

const ANTHROPIC_STREAM = [
	'event: message_start',
	'data: {"type":"message_start","message":{"usage":{"input_tokens":11}}}',
	'',
	'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"PO"}}',
	'',
	'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"NG"}}',
	'',
	'data: {"type":"message_delta","usage":{"output_tokens":2}}',
	'',
].join('\n');

const OPENAI_STREAM = [
	'data: {"choices":[{"delta":{"content":"PO"}}]}',
	'',
	'data: {"choices":[{"delta":{"content":"NG"}}]}',
	'',
	'data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":2}}',
	'',
	'data: [DONE]',
	'',
].join('\n');

function anthropic(fetchImpl: typeof fetch): AnthropicProvider {
	return new AnthropicProvider('Anthropic', () => 'sk-ant-test', () => 'https://api.anthropic.com', fetchImpl);
}

function openAi(fetchImpl: typeof fetch, key = 'sk-test'): OpenAiProvider {
	return new OpenAiProvider('openai', 'OpenAI', () => key, () => 'https://api.openai.com/v1', fetchImpl);
}

async function collect(provider: ModelProvider, fetchImpl: typeof fetch): Promise<string> {
	let said = '';
	await provider.chat('m', [{ role: 'user', content: 'hi' }], token => { said += token; }, new AbortController().signal);
	void fetchImpl;
	return said;
}

suite('Nexus AI - answering over the network', () => {

	// A token split across two reads is the normal case, not an edge one: it happens several times
	// in any answer long enough to be worth reading.
	test('a stream chopped anywhere still comes out as the words that were sent', async () => {
		const fromAnthropic = answering(ANTHROPIC_STREAM);
		const fromOpenAi = answering(OPENAI_STREAM);

		assert.deepStrictEqual({
			anthropic: await collect(anthropic(fromAnthropic.fetch), fromAnthropic.fetch),
			openai: await collect(openAi(fromOpenAi.fetch), fromOpenAi.fetch),
		}, { anthropic: 'PONG', openai: 'PONG' });
	});

	test('what each backend measured is reported, and nothing else is invented', async () => {
		const fromAnthropic = answering(ANTHROPIC_STREAM);
		const fromOpenAi = answering(OPENAI_STREAM);
		const stats = async (provider: ModelProvider) => {
			const measured = await provider.chat('m', [{ role: 'user', content: 'hi' }], () => { }, new AbortController().signal);
			return { promptTokens: measured.promptTokens, replyTokens: measured.replyTokens };
		};

		assert.deepStrictEqual({
			anthropic: await stats(anthropic(fromAnthropic.fetch)),
			openai: await stats(openAi(fromOpenAi.fetch)),
		}, {
			anthropic: { promptTokens: 11, replyTokens: 2 },
			openai: { promptTokens: 11, replyTokens: 2 },
		});
	});

	// Anthropic takes the system prompt in a field of its own and rejects it outright as a message.
	test('Anthropic is sent its system prompt where it wants it, with the required ceiling', async () => {
		const { fetch: fetchImpl, asked } = answering(ANTHROPIC_STREAM);

		await anthropic(fetchImpl).chat('claude-opus-5', [
			{ role: 'system', content: 'Be brief.' },
			{ role: 'user', content: 'hi' },
		], () => { }, new AbortController().signal, { maxTokens: 900 });

		assert.deepStrictEqual({
			system: asked[0].body.system,
			roles: (asked[0].body.messages as { role: string }[]).map(one => one.role),
			maxTokens: asked[0].body.max_tokens,
			version: asked[0].headers['anthropic-version'],
			keyHeader: Object.keys(asked[0].headers).includes('x-api-key'),
			// Sent as a bearer token it is simply not authenticated, and the failure is a flat 401.
			bearer: Object.keys(asked[0].headers).includes('Authorization'),
		}, {
			system: 'Be brief.',
			roles: ['user'],
			maxTokens: 900,
			version: '2023-06-01',
			keyHeader: true,
			bearer: false,
		});
	});

	// `max_tokens` is required on that wire and has no default; without it every request is a 400.
	test('Anthropic is never asked without a ceiling, even when nobody set one', async () => {
		const { fetch: fetchImpl, asked } = answering(ANTHROPIC_STREAM);

		await anthropic(fetchImpl).chat('claude-opus-5', [{ role: 'user', content: 'hi' }], () => { }, new AbortController().signal);

		assert.deepStrictEqual(typeof asked[0].body.max_tokens, 'number');
	});

	// A server on this machine may want no key, and `Bearer ` with nothing after it is rejected by
	// some of them rather than ignored.
	test('no key means no authorization header at all', async () => {
		const { fetch: fetchImpl, asked } = answering(OPENAI_STREAM);

		await openAi(fetchImpl, '').chat('m', [{ role: 'user', content: 'hi' }], () => { }, new AbortController().signal);

		assert.deepStrictEqual(Object.keys(asked[0].headers).includes('Authorization'), false);
	});

	// Google names every model `models/gemini-…` in its list and then will not answer to that name.
	test('a listed model is named the way it can be asked for', async () => {
		const { fetch: fetchImpl } = answering('', { json: { data: [{ id: 'models/gemini-2.5-pro' }, { id: 'gpt-5.1' }] } });

		const listed = await openAi(fetchImpl).listModels();

		assert.deepStrictEqual(listed.map(one => ({ name: one.name, remote: one.remote, via: one.via })), [
			{ name: 'gemini-2.5-pro', remote: true, via: 'OpenAI' },
			{ name: 'gpt-5.1', remote: true, via: 'OpenAI' },
		]);
	});

	// Every one of these explains a refused key, an unknown model and an exhausted quota in the
	// body, and all three arrive as the same status code.
	test('a refusal is reported with what the service said, not just its status', async () => {
		const { fetch: fetchImpl } = answering('{"error":{"message":"invalid x-api-key"}}', { ok: false, status: 401 });

		const failure = await anthropic(fetchImpl)
			.chat('m', [{ role: 'user', content: 'hi' }], () => { }, new AbortController().signal)
			.then(() => '', error => (error as Error).message);

		assert.deepStrictEqual(failure, 'Anthropic /v1/messages failed: HTTP 401 — invalid x-api-key');
	});
});

/** A backend that records which model it was asked about, and answers with its own name. */
function naming(name: string): ModelProvider & { asked: string[] } {
	const asked: string[] = [];
	return {
		id: name,
		displayName: name,
		asked,
		status: async () => ({ available: true, baseUrl: name }),
		listModels: async () => [{ name: `${name}-model` }],
		pullModel: async () => { },
		chat: async (model, _messages, onToken) => { asked.push(model); onToken(name); return {}; },
		complete: async model => { asked.push(model); return name; },
	};
}

suite('Nexus AI - which backend a model belongs to', () => {

	const cloudModels: ModelInfo[] = [{ name: 'anthropic/claude-opus-5', remote: true, via: 'Anthropic' }];

	function router(local: ModelProvider, cloud: ModelProvider | undefined, models: ModelInfo[] = cloudModels, ready = Promise.resolve()): ModelRouter {
		return new ModelRouter(local, {
			providerFor: service => (cloud && service === 'anthropic' ? cloud : undefined),
			models: () => models,
			ready: () => ready,
		});
	}

	// The panel takes the first list it is given as the truth about what exists and writes down the
	// model it settled on. Answered while the keychain is still being read, that list says the
	// connected account has nothing - and the reader's remembered choice is replaced with a local
	// one, every restart, with nothing anywhere saying why.
	test('the list is not answered until what was connected last time is back', async () => {
		// A backend that has nothing until it has been restored, which is the startup order.
		let connected: readonly ModelInfo[] = [];
		let finishRestoring = () => { };
		const restored = new Promise<void>(resolve => { finishRestoring = resolve; });
		const under = new ModelRouter(naming('local'), {
			providerFor: () => undefined,
			models: () => connected,
			ready: () => restored,
		});

		const asked = under.listModels();
		connected = cloudModels;
		finishRestoring();

		assert.deepStrictEqual((await asked).map(one => one.name), ['local-model', 'anthropic/claude-opus-5']);
	});

	// The whole of the routing rule, and the reason it is a closed set of service names rather than
	// "a slash means remote": Ollama's own names have slashes in them.
	test('a name is routed on its service, and the backend is asked without the prefix', async () => {
		const local = naming('local');
		const cloud = naming('cloud');
		const under = router(local, cloud);

		const said: string[] = [];
		for (const model of ['qwen2.5-coder:7b', 'hf.co/bartowski/Qwen2.5-7B-GGUF:Q4_K_M', 'anthropic/claude-opus-5', 'unconnected/thing']) {
			await under.chat(model, [], token => said.push(token), new AbortController().signal);
		}

		assert.deepStrictEqual({ said, localAsked: local.asked, cloudAsked: cloud.asked }, {
			said: ['local', 'local', 'cloud', 'local'],
			localAsked: ['qwen2.5-coder:7b', 'hf.co/bartowski/Qwen2.5-7B-GGUF:Q4_K_M', 'unconnected/thing'],
			cloudAsked: ['claude-opus-5'],
		});
	});

	// Ollama not running is not news that a connected account has no models. Emptying the picker
	// over it would refuse to send a question that could perfectly well have been answered.
	test('one backend being down does not take the other\'s models off the list', async () => {
		const broken: ModelProvider = { ...naming('local'), status: async () => ({ available: false, baseUrl: 'local', error: 'refused' }), listModels: async () => { throw new Error('refused'); } };

		const under = router(broken, naming('cloud'));

		assert.deepStrictEqual({
			models: (await under.listModels()).map(one => one.name),
			available: (await under.status()).available,
			// And with nothing connected either, the local failure is still the reader's answer.
			aloneModels: await router(broken, undefined, []).listModels().then(() => 'listed', error => (error as Error).message),
			aloneAvailable: (await router(broken, undefined, []).status()).available,
		}, {
			models: ['anthropic/claude-opus-5'],
			available: true,
			aloneModels: 'refused',
			aloneAvailable: false,
		});
	});
});
