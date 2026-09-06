/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { AnthropicProvider } from '../anthropicProvider';
import { CLOUD_SERVICES } from '../../pure/cloud';
import { CompletionStats } from '../modelProvider';
import { OllamaProvider } from '../ollamaProvider';
import { OpenAiProvider } from '../openAiProvider';
import { openRouterPrice, pricedServices } from '../../pure/prices';

/** A fetch that answers with one body, streamed in pieces that are not line boundaries. */
function answering(body: string, json?: unknown): typeof fetch {
	return (async () => ({
		ok: true,
		status: 200,
		body: streamOf(body),
		json: async () => json ?? JSON.parse(body),
		text: async () => body,
	})) as unknown as typeof fetch;
}

function streamOf(text: string): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	const pieces: Uint8Array[] = [];
	for (let at = 0; at < text.length; at += 9) {
		pieces.push(encoder.encode(text.slice(at, at + 9)));
	}
	let next = 0;
	return {
		[Symbol.asyncIterator]() {
			return {
				next: async () => next < pieces.length ? { value: pieces[next++], done: false } : { value: undefined, done: true },
			};
		},
	} as unknown as ReadableStream<Uint8Array>;
}

async function counted(stats: Promise<CompletionStats>): Promise<Partial<CompletionStats>> {
	const { promptTokens, cachedPromptTokens, cacheWriteTokens, replyTokens, counted: seen, requests } = await stats;
	return { promptTokens, cachedPromptTokens, cacheWriteTokens, replyTokens, counted: seen, requests };
}

suite('Nexus AI - the wires all count the same way', () => {

	test('Anthropic reports the prompt without its cache, so the cache is added back on', async () => {
		// Measured shape: `input_tokens` on `message_start` counts only what was *not* served from
		// or written to the cache. Left as-is, a cached conversation reports a prompt of nine tokens
		// and an estimate a hundredth of the real one.
		const stream = [
			'data: {"type":"message_start","message":{"usage":{"input_tokens":9,"cache_creation_input_tokens":17319,"cache_read_input_tokens":13615}}}',
			'',
			'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}',
			'',
			'data: {"type":"message_delta","usage":{"output_tokens":557}}',
			'',
		].join('\n');
		const provider = new AnthropicProvider('Anthropic', () => 'k', () => 'https://x', answering(stream));
		assert.deepStrictEqual(
			await counted(provider.chat('claude-opus-5', [{ role: 'user', content: 'hi' }], () => { }, new AbortController().signal)),
			{ promptTokens: 9 + 17319 + 13615, cacheWriteTokens: 17319, cachedPromptTokens: 13615, replyTokens: 557, counted: 1, requests: 1 });
	});

	test('the OpenAI wire reports the prompt *with* its cache, so the cache stays a subset', async () => {
		const stream = [
			'data: {"choices":[{"delta":{"content":"hi"}}]}',
			'',
			'data: {"choices":[],"usage":{"prompt_tokens":18489,"completion_tokens":6,"prompt_tokens_details":{"cached_tokens":11264}}}',
			'',
			'data: [DONE]',
			'',
		].join('\n');
		const provider = new OpenAiProvider('openai', 'OpenAI', () => 'k', () => 'https://x/v1', answering(stream));
		assert.deepStrictEqual(
			await counted(provider.chat('gpt-5.6-terra', [{ role: 'user', content: 'hi' }], () => { }, new AbortController().signal)),
			{ promptTokens: 18489, cachedPromptTokens: 11264, cacheWriteTokens: undefined, replyTokens: 6, counted: 1, requests: 1 });
	});

	test('a wire that answered with no usage at all counted nothing, which is not zero', async () => {
		const stream = ['data: {"choices":[{"delta":{"content":"hi"}}]}', '', 'data: [DONE]', ''].join('\n');
		const provider = new OpenAiProvider('custom', 'A gateway', () => '', () => 'https://x/v1', answering(stream));
		const stats = await provider.chat('whatever', [{ role: 'user', content: 'hi' }], () => { }, new AbortController().signal);
		assert.deepStrictEqual([stats.promptTokens, stats.counted, stats.requests], [undefined, 0, 1]);
	});

	test('Ollama counts its own two fields and says the request was counted', async () => {
		const body = [
			'{"message":{"content":"hi"},"done":false}',
			'{"done":true,"prompt_eval_count":5137,"eval_count":342,"eval_duration":2000000000,"total_duration":3400000000}',
			'',
		].join('\n');
		const provider = new OllamaProvider(() => 'http://localhost:11434', answering(body));
		const stats = await provider.chat('qwen2.5-coder:7b', [{ role: 'user', content: 'hi' }], () => { }, new AbortController().signal);
		assert.deepStrictEqual(
			[stats.promptTokens, stats.replyTokens, stats.replyMs, stats.counted],
			[5137, 342, 2000, 1]);
	});

	// The payoff of taking the counts off the wire rather than out of the return value. Agent mode
	// aborts a request the moment a whole tool call has arrived, and Anthropic reports the prompt on
	// `message_start` - long before that could happen - so the expensive half of a cut step is
	// counted anyway. On a wire that only speaks at the end, the same request counts nothing and says
	// so; both are correct and neither is a zero.
	test('a request cut off part way through reports whatever the wire had already said', async () => {
		const stream = [
			'data: {"type":"message_start","message":{"usage":{"input_tokens":9,"cache_read_input_tokens":13615}}}',
			'',
			'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"<read_file>"}}',
			'',
			'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"never read"}}',
			'',
		].join('\n');
		const seen: CompletionStats[] = [];
		const abort = new AbortController();
		const provider = new AnthropicProvider('Anthropic', () => 'k', () => 'https://x', answering(stream));
		await provider.chat('claude-opus-5', [{ role: 'user', content: 'hi' }], token => {
			// What the agent loop does: the call is whole, so stop reading.
			if (token.includes('<read_file>')) { abort.abort(); }
		}, abort.signal, { onUsage: one => seen.push(one) }).catch(() => undefined);

		assert.deepStrictEqual(seen.at(-1), { promptTokens: 9 + 13615, cachedPromptTokens: 13615, requests: 1, counted: 1 });
	});

	test('OpenRouter prices arrive per token as strings and are read per million', () => {
		// The exact shape of one row of its `/models` response, which is the same call the picker
		// already makes - so an exact price for several hundred models costs no extra request.
		const price = openRouterPrice({
			prompt: '0.00001', completion: '0.00005',
			input_cache_read: '0.000001', input_cache_write: '0.0000125',
		});
		assert.deepStrictEqual(price, {
			inputPerMTok: 10, outputPerMTok: 50, cachedInputPerMTok: 1, cacheWritePerMTok: 12.5,
		});
	});

	test('a free model is priced at zero and a missing field is priced at nothing', () => {
		assert.strictEqual(openRouterPrice({ prompt: '0', completion: '0' })!.inputPerMTok, 0);
		assert.strictEqual(openRouterPrice({ prompt: '0.001' }), undefined);
		assert.strictEqual(openRouterPrice(undefined), undefined);
	});

	test('every service the price table names is a service somebody can actually connect', () => {
		// A typo here would price nothing at all and say nothing about it, which is the one failure
		// mode a table of numbers has.
		const known = new Set(CLOUD_SERVICES.filter(one => one.kind === 'key').map(one => one.id));
		assert.deepStrictEqual(pricedServices().filter(one => !known.has(one)), []);
	});
});
