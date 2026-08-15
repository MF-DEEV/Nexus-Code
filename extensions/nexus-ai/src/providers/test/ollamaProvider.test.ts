/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { OllamaProvider, supportsSchemaFormat } from '../ollamaProvider';

// Never the real base URL: the default fetch would otherwise reach a live Ollama on localhost
// and a test that forgot its fake would pass for the wrong reason.
const UNROUTABLE = () => 'http://127.0.0.1:1';

interface RecordedRequest {
	url: string;
	body: Record<string, unknown>;
}

function recordingFetch(responses: Response[]): { fetch: typeof fetch; requests: RecordedRequest[] } {
	const requests: RecordedRequest[] = [];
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

function ndjsonResponse(chunks: string[]): Response {
	const encoder = new TextEncoder();
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) {
				controller.enqueue(encoder.encode(chunk));
			}
			controller.close();
		},
	});
	return new Response(stream, { status: 200 });
}

/**
 * A stream that stops when the caller aborts. A fake that ignores the signal delivers every
 * token after abort and makes the assertion meaningless.
 */
function abortAwareResponse(lines: string[], signal: AbortSignal): Response {
	const encoder = new TextEncoder();
	let index = 0;
	const stream = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (signal.aborted) {
				controller.error(signal.reason);
				return;
			}
			if (index >= lines.length) {
				controller.close();
				return;
			}
			controller.enqueue(encoder.encode(lines[index++]));
		},
	});
	return new Response(stream, { status: 200 });
}

suite('Nexus AI - Ollama provider', () => {

	test('completion options land where Ollama expects them, and json:true is a string', () => {
		const cases: Record<string, unknown> = {};
		const run = async (label: string, options: Parameters<OllamaProvider['complete']>[3]) => {
			const { fetch, requests } = recordingFetch([new Response(JSON.stringify({ message: { content: '{}' } }), { status: 200 })]);
			await new OllamaProvider(UNROUTABLE, fetch).complete('m', [], new AbortController().signal, options);
			cases[label] = requests[0].body;
		};

		return (async () => {
			await run('none', undefined);
			await run('jsonTrue', { json: true });
			await run('schema', { json: { type: 'object' } });
			await run('knobs', { temperature: 0, contextWindow: 4096 });

			assert.deepStrictEqual(cases, {
				none: { model: 'm', messages: [], stream: false },
				jsonTrue: { model: 'm', messages: [], stream: false, format: 'json' },
				schema: { model: 'm', messages: [], stream: false, format: { type: 'object' } },
				knobs: { model: 'm', messages: [], stream: false, options: { temperature: 0, num_ctx: 4096 } },
			});
		})();
	});

	test('a failure carries the server explanation, not just a status code', async () => {
		const { fetch } = recordingFetch([new Response(JSON.stringify({ error: 'invalid format: "true"' }), { status: 500 })]);
		const provider = new OllamaProvider(UNROUTABLE, fetch);

		await assert.rejects(
			() => provider.complete('m', [], new AbortController().signal, { json: true }),
			/HTTP 500 — invalid format: "true"/,
		);
	});

	test('a non-JSON error body is reported verbatim', async () => {
		const { fetch } = recordingFetch([new Response('<html>bad gateway</html>', { status: 502 })]);
		const provider = new OllamaProvider(UNROUTABLE, fetch);

		await assert.rejects(() => provider.complete('m', [], new AbortController().signal), /HTTP 502 — <html>bad gateway<\/html>/);
	});

	test('streamed tokens survive a split line, a split multi-byte character and a missing final newline', async () => {
		const encoded = new TextEncoder().encode(JSON.stringify({ message: { content: 'zażółć' } }));
		const half = Math.floor(encoded.length / 2);
		const { fetch } = recordingFetch([ndjsonResponse([
			'{"message":{"content":"he',
			'llo"}}\n',
			new TextDecoder().decode(encoded.slice(0, half)),
			new TextDecoder('utf-8').decode(encoded.slice(half)) + '\n',
			'{"message":{"content":"!"},"done":false}',
		])]);

		const tokens: string[] = [];
		await new OllamaProvider(UNROUTABLE, fetch).chat('m', [], token => tokens.push(token), new AbortController().signal);

		assert.deepStrictEqual(tokens, ['hello', 'zażółć', '!']);
	});

	// What the reader is shown after a reply lands. Every one of these is measured by the server or
	// left out - a machine running its own model is the whole point, so these must never be guessed.
	test('the final chunk carries what the answer cost, in milliseconds', async () => {
		const { fetch } = recordingFetch([ndjsonResponse([
			'{"message":{"content":"hi"}}\n',
			'{"done":true,"total_duration":2500000000,"load_duration":400000000,"prompt_eval_count":812,"eval_count":128,"eval_duration":1600000000}\n',
		])]);

		const stats = await new OllamaProvider(UNROUTABLE, fetch).chat('m', [], () => { }, new AbortController().signal);

		assert.deepStrictEqual(stats, { promptTokens: 812, replyTokens: 128, replyMs: 1600, totalMs: 2500, loadMs: 400 });
	});

	test('a server that measured nothing reports nothing rather than zeroes', async () => {
		const { fetch } = recordingFetch([ndjsonResponse(['{"message":{"content":"hi"}}\n', '{"done":true}\n'])]);

		const stats = await new OllamaProvider(UNROUTABLE, fetch).chat('m', [], () => { }, new AbortController().signal);

		assert.deepStrictEqual(stats, { promptTokens: undefined, replyTokens: undefined, replyMs: undefined, totalMs: undefined, loadMs: undefined });
	});

	test('a stream cut mid-object ends the answer instead of throwing', async () => {
		const { fetch } = recordingFetch([ndjsonResponse(['{"message":{"content":"partial"}}\n', '{"message":{"con'])]);

		const tokens: string[] = [];
		await new OllamaProvider(UNROUTABLE, fetch).chat('m', [], token => tokens.push(token), new AbortController().signal);

		assert.deepStrictEqual(tokens, ['partial']);
	});

	test('aborting stops the stream instead of delivering the rest', async () => {
		const controller = new AbortController();
		const lines = Array.from({ length: 50 }, (_, index) => `{"message":{"content":"t${index}"}}\n`);
		const fetchImpl = (async () => abortAwareResponse(lines, controller.signal)) as typeof fetch;

		const tokens: string[] = [];
		await assert.rejects(() => new OllamaProvider(UNROUTABLE, fetchImpl).chat('m', [], token => {
			tokens.push(token);
			if (tokens.length === 3) {
				controller.abort();
			}
		}, controller.signal));

		assert.ok(tokens.length < 10, `expected the stream to stop, got ${tokens.length} tokens`);
	});

	test('status never throws, and reports the failure instead', async () => {
		const failing = (async () => { throw new Error('connect ECONNREFUSED'); }) as typeof fetch;

		assert.deepStrictEqual(await new OllamaProvider(UNROUTABLE, failing).status(), {
			available: false,
			baseUrl: 'http://127.0.0.1:1',
			error: 'connect ECONNREFUSED',
		});
	});

	test('the schema-format version gate compares numbers, not strings', () => {
		// '0.32.1' < '0.5.0' as strings, which would declare a modern server too old.
		assert.deepStrictEqual({
			modern: supportsSchemaFormat('0.32.1'),
			exactMinimum: supportsSchemaFormat('0.5.0'),
			tooOld: supportsSchemaFormat('0.4.7'),
			major: supportsSchemaFormat('1.0.0'),
			missing: supportsSchemaFormat(undefined),
			garbage: supportsSchemaFormat('not-a-version'),
		}, {
			modern: true,
			exactMinimum: true,
			tooOld: false,
			major: true,
			missing: false,
			garbage: false,
		});
	});
});
