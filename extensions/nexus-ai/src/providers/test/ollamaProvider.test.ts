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

	/**
	 * The request shape, pinned.
	 *
	 * `/api/generate` rather than `/api/chat`, both halves of the file as their own fields rather
	 * than markers written by hand, and the knobs where Ollama expects them. The two halves are the
	 * part worth pinning: Ollama decides between filling a hole and holding a conversation by
	 * testing whether both are non-empty, so an empty one silently turns a code completion into a
	 * chat answer. Measured against a real model, an empty suffix returned a JSON object describing
	 * the function instead of the code to go in it - and a cursor at the end of a file is the
	 * ordinary way to arrive there.
	 */
	test('filling a hole asks /api/generate, and neither half is ever empty', () => {
		const cases: Record<string, unknown> = {};
		const run = async (label: string, prefix: string, suffix: string) => {
			const { fetch, requests } = recordingFetch([ndjsonResponse(['{"response":"x","done":true}\n'])]);
			await new OllamaProvider(UNROUTABLE, fetch).infill('m', prefix, suffix, () => { }, new AbortController().signal, {
				maxTokens: 128, contextWindow: 4096, temperature: 0.1, topP: 0.9, keepAlive: '30m', stop: ['<|fim_pad|>'],
			});
			cases[label] = { url: requests[0].url, body: requests[0].body };
		};

		return (async () => {
			await run('both halves', 'before', 'after');
			await run('cursor at the end of the file', 'before', '');
			await run('cursor at the start of the file', '', 'after');

			assert.deepStrictEqual(cases, {
				'both halves': {
					url: 'http://127.0.0.1:1/api/generate',
					body: {
						model: 'm', prompt: 'before', suffix: 'after', stream: true, keep_alive: '30m',
						options: { temperature: 0.1, num_predict: 128, num_ctx: 4096, top_p: 0.9, stop: ['<|fim_pad|>'] },
					},
				},
				'cursor at the end of the file': {
					url: 'http://127.0.0.1:1/api/generate',
					body: {
						model: 'm', prompt: 'before', suffix: '\n', stream: true, keep_alive: '30m',
						options: { temperature: 0.1, num_predict: 128, num_ctx: 4096, top_p: 0.9, stop: ['<|fim_pad|>'] },
					},
				},
				'cursor at the start of the file': {
					url: 'http://127.0.0.1:1/api/generate',
					body: {
						model: 'm', prompt: '\n', suffix: 'after', stream: true, keep_alive: '30m',
						options: { temperature: 0.1, num_predict: 128, num_ctx: 4096, top_p: 0.9, stop: ['<|fim_pad|>'] },
					},
				},
			});
		})();
	});

	/**
	 * A model trained on a prompt format of its own is handed that prompt untouched: `raw`, and no
	 * `suffix`, which Ollama refuses alongside it.
	 */
	test('a raw prompt asks /api/generate with raw set and no suffix', async () => {
		const { fetch, requests } = recordingFetch([ndjsonResponse(['{"response":"x","done":true}\n'])]);
		const written: string[] = [];
		await new OllamaProvider(UNROUTABLE, fetch).generate('m', '<|file_sep|>a', token => written.push(token), new AbortController().signal, {
			maxTokens: 256, contextWindow: 8192, temperature: 0, stop: ['<|file_sep|>'],
		});
		assert.deepStrictEqual({ url: requests[0].url, body: requests[0].body, written }, {
			url: 'http://127.0.0.1:1/api/generate',
			body: { model: 'm', prompt: '<|file_sep|>a', raw: true, stream: true, options: { temperature: 0, num_predict: 256, num_ctx: 8192, stop: ['<|file_sep|>'] } },
			written: ['x'],
		});
	});

	test('what the model writes arrives a piece at a time, and the measurements come back with it', async () => {
		const { fetch } = recordingFetch([ndjsonResponse([
			'{"response":"return "}\n{"response":"1;"}\n',
			'{"done":true,"done_reason":"stop","prompt_eval_count":1200,"eval_count":4,"eval_duration":8000000,"total_duration":300000000}\n',
		])]);
		const written: string[] = [];
		const stats = await new OllamaProvider(UNROUTABLE, fetch)
			.infill('m', 'a', 'b', token => written.push(token), new AbortController().signal);
		assert.deepStrictEqual({ written, stats }, {
			written: ['return ', '1;'],
			stats: { promptTokens: 1200, replyTokens: 4, replyMs: 8, totalMs: 300, loadMs: undefined, requests: 1, counted: 1 },
		});
	});

	test('a stream stopped part way through keeps what had already arrived', async () => {
		const abort = new AbortController();
		const { fetch } = recordingFetch([abortAwareResponse(
			['{"response":"one"}\n', '{"response":"two"}\n', '{"response":"three"}\n'], abort.signal)]);
		const written: string[] = [];
		await assert.rejects(new OllamaProvider(UNROUTABLE, fetch).infill('m', 'a', 'b', token => {
			written.push(token);
			if (written.length === 2) { abort.abort(); }
		}, abort.signal));
		assert.ok(written.length >= 2 && written[0] === 'one', 'what had arrived before the abort is kept');
	});

	/**
	 * Capability is asked of the server once per model and remembered. It sits on the path a
	 * keystroke takes, so asking again per character would be a request per character.
	 */
	test('whether a model can fill a hole is asked once and remembered', async () => {
		const { fetch, requests } = recordingFetch([
			new Response(JSON.stringify({ capabilities: ['completion', 'insert'], model_info: { 'qwen2.context_length': 32768 } }), { status: 200 }),
		]);
		const provider = new OllamaProvider(UNROUTABLE, fetch);
		const answers = [await provider.canInfill('m'), await provider.canInfill('m'), await provider.contextLimit('m')];
		assert.deepStrictEqual({ answers, calls: requests.length, url: requests[0].url, body: requests[0].body }, {
			answers: [true, true, 32768],
			calls: 1,
			url: 'http://127.0.0.1:1/api/show',
			body: { model: 'm' },
		});
	});

	test('a server that will not answer means the model cannot fill holes, rather than an error', async () => {
		const { fetch } = recordingFetch([new Response('nope', { status: 500 })]);
		const provider = new OllamaProvider(UNROUTABLE, fetch);
		assert.strictEqual(await provider.canInfill('m'), false);
		assert.strictEqual(await provider.contextLimit('m'), undefined);
	});

	/**
	 * A server that could not be reached has not said a model cannot fill holes - it has said
	 * nothing. Remembering that as "no" would leave every model on the machine marked incapable for
	 * the rest of the session, so restarting Ollama would not bring completions back and there would
	 * be nothing on screen explaining why. Found by stopping Ollama under a running editor.
	 */
	test('a server that could not be reached is asked again, unlike one that answered', async () => {
		const unreachable = (async () => { throw new Error('connect ECONNREFUSED'); }) as unknown as typeof fetch;
		let calls = 0;
		const recovering = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
			calls++;
			void input; void init;
			return new Response(JSON.stringify({ capabilities: ['insert'] }), { status: 200 });
		}) as typeof fetch;

		const down = new OllamaProvider(UNROUTABLE, unreachable);
		assert.strictEqual(await down.canInfill('m'), false);

		const up = new OllamaProvider(UNROUTABLE, recovering);
		assert.strictEqual(await up.canInfill('m'), true);
		assert.strictEqual(await up.canInfill('m'), true);
		assert.strictEqual(calls, 1, 'an answer is remembered');

		// A model the server does not have is a real answer, and is remembered as one.
		let missing = 0;
		const notFound = (async () => { missing++; return new Response('not found', { status: 404 }); }) as typeof fetch;
		const provider = new OllamaProvider(UNROUTABLE, notFound);
		assert.strictEqual(await provider.canInfill('gone'), false);
		assert.strictEqual(await provider.canInfill('gone'), false);
		assert.strictEqual(missing, 1, 'a refusal is an answer and is remembered');
	});

	test('a refusal from the server is carried up with what it said', async () => {
		const { fetch } = recordingFetch([new Response(JSON.stringify({ error: 'model "m" does not support insert' }), { status: 400 })]);
		await assert.rejects(
			new OllamaProvider(UNROUTABLE, fetch).infill('m', 'a', 'b', () => { }, new AbortController().signal),
			/does not support insert/);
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

		assert.deepStrictEqual(stats, { promptTokens: 812, replyTokens: 128, replyMs: 1600, totalMs: 2500, loadMs: 400, requests: 1, counted: 1 });
	});

	test('a server that measured nothing reports nothing rather than zeroes', async () => {
		const { fetch } = recordingFetch([ndjsonResponse(['{"message":{"content":"hi"}}\n', '{"done":true}\n'])]);

		const stats = await new OllamaProvider(UNROUTABLE, fetch).chat('m', [], () => { }, new AbortController().signal);

		// `counted: 0` and not a missing field: a request that answered with no measurements is a
		// request that reported nothing, which the panel has to be able to tell from zero tokens.
		assert.deepStrictEqual(stats, { promptTokens: undefined, replyTokens: undefined, replyMs: undefined, totalMs: undefined, loadMs: undefined, requests: 1, counted: 0 });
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
