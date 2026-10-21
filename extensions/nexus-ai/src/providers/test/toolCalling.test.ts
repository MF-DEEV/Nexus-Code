/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { AnthropicProvider } from '../anthropicProvider';
import { CliProvider } from '../cliProvider';
import { ChatMessage, ToolCall, ToolDefinition } from '../modelProvider';
import { ModelRouter } from '../modelRouter';
import { OllamaProvider } from '../ollamaProvider';
import { OpenAiProvider } from '../openAiProvider';

const UNROUTABLE = 'http://127.0.0.1:1';

interface Asked {
	readonly url: string;
	readonly body: Record<string, unknown>;
}

function answering(body: string, json?: unknown): { fetch: typeof fetch; asked: Asked[] } {
	const asked: Asked[] = [];
	const fetchImpl = (async (url: string, init?: RequestInit) => {
		asked.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {} });
		return {
			ok: true,
			status: 200,
			body: streamOf(body),
			json: async () => json ?? JSON.parse(body),
			text: async () => body,
		};
	}) as unknown as typeof fetch;
	return { fetch: fetchImpl, asked };
}

/** Seven bytes at a time, because a chunk boundary is not a line boundary. */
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

const READ_FILE: ToolDefinition = {
	name: 'filesystem__read_file',
	description: 'Read a file.',
	inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
	server: 'filesystem',
	serverName: 'filesystem',
	tool: 'read_file',
};

const CONVERSATION: ChatMessage[] = [
	{ role: 'user', content: 'What is in a.ts?' },
	{ role: 'assistant', content: '', toolCalls: [{ id: 'call_1', name: 'filesystem__read_file', input: { path: 'a.ts' }, rawInput: '{"path":"a.ts"}' }] },
	{ role: 'tool', content: 'export const a = 1;', toolCallId: 'call_1', toolName: 'filesystem__read_file' },
];

function anthropic(fetchImpl: typeof fetch): AnthropicProvider {
	return new AnthropicProvider('Anthropic', () => 'sk-ant-test', () => 'https://api.anthropic.com', fetchImpl);
}

function openAi(fetchImpl: typeof fetch): OpenAiProvider {
	return new OpenAiProvider('openai', 'OpenAI', () => 'sk-test', () => 'https://api.openai.com/v1', fetchImpl);
}

suite('Nexus AI - tools over the three wires', () => {

	test('Ollama is offered tools only when there are some, and reports a whole call per chunk', async () => {
		const stream = [
			'{"message":{"content":"Reading."}}',
			'{"message":{"tool_calls":[{"function":{"name":"filesystem__read_file","arguments":{"path":"a.ts"}}}]}}',
			'{"done":true}',
			'',
		].join('\n');
		const { fetch, asked } = answering(stream);
		const seen: ToolCall[] = [];
		await new OllamaProvider(() => UNROUTABLE, fetch).chat('m', [{ role: 'user', content: 'hi' }], () => { }, new AbortController().signal, {
			tools: [READ_FILE],
			onToolCall: call => seen.push(call),
		});
		assert.deepStrictEqual(asked[0].body.tools, [{
			type: 'function',
			function: { name: 'filesystem__read_file', description: 'Read a file.', parameters: READ_FILE.inputSchema },
		}]);
		assert.deepStrictEqual(seen, [{ id: 'call_1', name: 'filesystem__read_file', input: { path: 'a.ts' }, rawInput: '{"path":"a.ts"}' }]);
	});

	test('a turn with no tools carries no tools field at all, since an empty one changes the answer', async () => {
		const { fetch, asked } = answering('{"done":true}\n');
		await new OllamaProvider(() => UNROUTABLE, fetch).chat('m', [{ role: 'user', content: 'hi' }], () => { }, new AbortController().signal, { tools: [] });
		assert.strictEqual(asked[0].body.tools, undefined);
	});

	test('Ollama is sent a result by name and never an id, which its wire does not have', async () => {
		const { fetch, asked } = answering('{"done":true}\n');
		await new OllamaProvider(() => UNROUTABLE, fetch).chat('m', CONVERSATION, () => { }, new AbortController().signal);
		assert.deepStrictEqual(asked[0].body.messages, [
			{ role: 'user', content: 'What is in a.ts?' },
			{ role: 'assistant', content: '', tool_calls: [{ function: { name: 'filesystem__read_file', arguments: { path: 'a.ts' } } }] },
			{ role: 'tool', tool_name: 'filesystem__read_file', content: 'export const a = 1;' },
		]);
	});

	test('Ollama says whether a model takes tools, and a server that never answered is not remembered as no', async () => {
		const capable = answering('', { capabilities: ['completion', 'tools'] });
		assert.strictEqual(await new OllamaProvider(() => UNROUTABLE, capable.fetch).supportsTools('qwen3'), true);
		const plain = answering('', { capabilities: ['completion'] });
		assert.strictEqual(await new OllamaProvider(() => UNROUTABLE, plain.fetch).supportsTools('qwen2.5-coder:1.5b'), false);

		let attempts = 0;
		const recovering = (async () => {
			attempts++;
			if (attempts === 1) {
				throw new Error('connection refused');
			}
			return { ok: true, status: 200, json: async () => ({ capabilities: ['tools'] }) };
		}) as unknown as typeof fetch;
		const provider = new OllamaProvider(() => UNROUTABLE, recovering);
		assert.strictEqual(await provider.supportsTools('m'), false);
		assert.strictEqual(await provider.supportsTools('m'), true);
	});

	test('the OpenAI wire joins argument fragments and answers a result by id', async () => {
		const stream = [
			'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_abc","function":{"name":"filesystem__read_file","arguments":"{\\"pa"}}]}}]}',
			'',
			'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\\":\\"a.ts\\"}"}}]}}]}',
			'',
			'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
			'',
			'data: [DONE]',
			'',
		].join('\n');
		const { fetch, asked } = answering(stream);
		const seen: ToolCall[] = [];
		await openAi(fetch).chat('gpt-4o', CONVERSATION, () => { }, new AbortController().signal, {
			tools: [READ_FILE],
			onToolCall: call => seen.push(call),
		});
		assert.deepStrictEqual(seen, [{ id: 'call_abc', name: 'filesystem__read_file', input: { path: 'a.ts' }, rawInput: '{"path":"a.ts"}' }]);
		assert.deepStrictEqual(asked[0].body.messages, [
			{ role: 'user', content: 'What is in a.ts?' },
			{ role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'filesystem__read_file', arguments: '{"path":"a.ts"}' } }] },
			{ role: 'tool', tool_call_id: 'call_1', content: 'export const a = 1;' },
		]);
		assert.strictEqual(asked[0].body.tool_choice, 'auto');
	});

	// Google's OpenAI-compatible endpoint sends the whole call in one chunk with no `index`.
	test('a call arriving whole and unindexed is still a call', async () => {
		const stream = [
			'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_g","function":{"name":"filesystem__read_file","arguments":"{\\"path\\":\\"a.ts\\"}"}}]}}]}',
			'',
			'data: [DONE]',
			'',
		].join('\n');
		const { fetch } = answering(stream);
		const seen: ToolCall[] = [];
		await openAi(fetch).chat('gemini-2.5-pro', [{ role: 'user', content: 'hi' }], () => { }, new AbortController().signal, {
			tools: [READ_FILE],
			onToolCall: call => seen.push(call),
		});
		assert.deepStrictEqual(seen.map(one => [one.name, one.input]), [['filesystem__read_file', { path: 'a.ts' }]]);
	});

	test('Anthropic rebuilds a call from partial json, and replays the turn that made it verbatim', async () => {
		const stream = [
			'event: content_block_start',
			'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"filesystem__read_file"}}',
			'',
			'event: content_block_delta',
			'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":"}}',
			'',
			'event: content_block_delta',
			'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"\\"a.ts\\"}"}}',
			'',
			'event: content_block_stop',
			'data: {"type":"content_block_stop","index":0}',
			'',
			'event: message_stop',
			'data: {"type":"message_stop"}',
			'',
		].join('\n');
		const { fetch, asked } = answering(stream);
		const seen: ToolCall[] = [];
		await anthropic(fetch).chat('claude-sonnet-5', CONVERSATION, () => { }, new AbortController().signal, {
			tools: [READ_FILE],
			onToolCall: call => seen.push(call),
		});
		assert.deepStrictEqual(seen, [{ id: 'toolu_1', name: 'filesystem__read_file', input: { path: 'a.ts' }, rawInput: '{"path":"a.ts"}' }]);
		assert.deepStrictEqual(asked[0].body.tools, [{ name: 'filesystem__read_file', description: 'Read a file.', input_schema: READ_FILE.inputSchema }]);
		assert.deepStrictEqual(asked[0].body.messages, [
			{ role: 'user', content: [{ type: 'text', text: 'What is in a.ts?' }] },
			{ role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'filesystem__read_file', input: { path: 'a.ts' } }] },
			{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'export const a = 1;' }] },
		]);
	});

	test('a system prompt still becomes its own field once tools are in play', async () => {
		const { fetch, asked } = answering('event: message_stop\ndata: {"type":"message_stop"}\n\n');
		await anthropic(fetch).chat('claude-sonnet-5', [
			{ role: 'system', content: 'Be brief.' },
			{ role: 'user', content: 'hi' },
		], () => { }, new AbortController().signal, { tools: [READ_FILE] });
		assert.strictEqual(asked[0].body.system, 'Be brief.');
		assert.deepStrictEqual(asked[0].body.messages, [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]);
	});

	test('a CLI refuses tools outright rather than dropping them, and says so before it is asked', async () => {
		const provider = new CliProvider('claude', 'Claude Code', 'claudeCli', 'claude', async () => ({ code: 0 }));
		assert.strictEqual(await provider.supportsTools(), false);
		await assert.rejects(
			provider.chat('claude-sonnet-5', [{ role: 'user', content: 'hi' }], () => { }, new AbortController().signal, { tools: [READ_FILE] }),
			/runs its own tools/);
	});

	test('the router asks the backend holding the model, and answers false for one that cannot say', async () => {
		const local = { supportsTools: async (model: string) => model === 'qwen3' } as never;
		const router = new ModelRouter(local, {
			ready: async () => { },
			providerFor: () => undefined,
			models: async () => [],
		} as never);
		assert.strictEqual(await router.supportsTools('qwen3'), true);
		assert.strictEqual(await router.supportsTools('qwen2.5-coder'), false);
	});

	// The same three rules as tools, for the one capability where getting it wrong is a wait
	// followed by a jargon 400 - measured on Ollama 0.32.15, `qwen2.5-coder:7b` handed an image
	// answers "Multimodal data provided, but model does not support multimodal requests."
	test('Ollama says whether a model can look at a picture, and a failed read is not remembered as no', async () => {
		const seeing = answering('', { capabilities: ['completion', 'vision'] });
		assert.strictEqual(await new OllamaProvider(() => UNROUTABLE, seeing.fetch).supportsVision('moondream'), true);
		const blind = answering('', { capabilities: ['completion', 'tools', 'insert'] });
		assert.strictEqual(await new OllamaProvider(() => UNROUTABLE, blind.fetch).supportsVision('qwen2.5-coder:7b'), false);

		let attempts = 0;
		const recovering = (async () => {
			attempts++;
			if (attempts === 1) {
				throw new Error('connection refused');
			}
			return { ok: true, status: 200, json: async () => ({ capabilities: ['vision'] }) };
		}) as unknown as typeof fetch;
		const provider = new OllamaProvider(() => UNROUTABLE, recovering);
		assert.strictEqual(await provider.supportsVision('m'), false);
		assert.strictEqual(await provider.supportsVision('m'), true);
	});

	test('the router asks about pictures too, and a backend that cannot say answers false', async () => {
		const local = { supportsVision: async (model: string) => model === 'moondream' } as never;
		const router = new ModelRouter(local, {
			ready: async () => { },
			providerFor: () => undefined,
			models: async () => [],
		} as never);
		assert.strictEqual(await router.supportsVision('moondream'), true);
		assert.strictEqual(await router.supportsVision('qwen2.5-coder:7b'), false);
		// A backend with no answer at all is unable, not unknown: the panel refuses on this.
		assert.strictEqual(await new ModelRouter({} as never, {
			ready: async () => { }, providerFor: () => undefined, models: async () => [],
		} as never).supportsVision('anything'), false);
	});

	// Claude Code takes a user message on stdin that holds the bytes; the other two read a picture
	// only from a path in the workspace, so they refuse it rather than answer about nothing.
	test('Claude Code is handed the picture, and the other CLIs refuse it outright', async () => {
		let stdin = '';
		const claude = new CliProvider('claude', 'Claude Code', 'claudeCli', 'claude', async (_command, _args, input) => {
			stdin = input;
			return { code: 0 };
		});
		const codex = new CliProvider('codex', 'Codex', 'codexCli', 'codex', async () => ({ code: 0 }));
		const asking: ChatMessage[] = [{ role: 'user', content: 'what is this?', images: [{ mediaType: 'image/png', data: 'QUJD' }] }];
		await claude.chat('haiku', asking, () => { }, new AbortController().signal);
		assert.deepStrictEqual({ claude: await claude.supportsVision(), codex: await codex.supportsVision(), sent: JSON.parse(stdin) }, {
			claude: true,
			codex: false,
			sent: {
				type: 'user', message: {
					role: 'user', content: [
						{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
						{ type: 'text', text: 'what is this?' },
					],
				},
			},
		});
		await assert.rejects(codex.chat('gpt-5.1-codex', asking, () => { }, new AbortController().signal), /cannot be handed an image/);
	});
});
