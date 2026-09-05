/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import {
	AnthropicCallAccumulator, looksToolless, ollamaCall, OpenAiCallAccumulator, parseToolInput,
	toAnthropicMessages, toAnthropicTools, toOllamaMessages, toOllamaTools, toOpenAiMessages,
	toOpenAiTools, ToolCall, ToolDefinition, WireMessage,
} from '../toolWire';

function definition(over: Partial<ToolDefinition> = {}): ToolDefinition {
	return {
		name: 'filesystem__read_file',
		description: 'Read a file.',
		inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
		server: 'filesystem',
		serverName: 'filesystem',
		tool: 'read_file',
		...over,
	};
}

function call(over: Partial<ToolCall> = {}): ToolCall {
	return { id: 'call_1', name: 'filesystem__read_file', input: { path: 'a.ts' }, rawInput: '{"path":"a.ts"}', ...over };
}

suite('Nexus AI - a picture, on three wires that agree about nothing', () => {

	const shot = { mediaType: 'image/png' as const, data: 'QUJD' };
	const asked: WireMessage[] = [{ role: 'user', content: 'what is wrong here?', images: [shot] }];

	// Ollama takes bare base64 in a sibling of `content` - no data URL, no media type, no wrapper.
	// A `data:image/png;base64,` prefix left on the front is decoded as image data and fails several
	// layers below anything that names the field.
	test('Ollama takes bare base64 beside the content', () => {
		assert.deepStrictEqual(toOllamaMessages(asked), [
			{ role: 'user', content: 'what is wrong here?', images: ['QUJD'] },
		]);
	});

	// A plain question must stay a plain string. `[{type:'text',…}]` is legal OpenAI and is rejected
	// outright by several of the gateways that share this wire - which is a question that used to
	// work failing for every reader who never attached anything.
	test('the OpenAI wire only becomes an array of parts when there is something to put in it', () => {
		assert.deepStrictEqual({
			with: toOpenAiMessages(asked),
			without: toOpenAiMessages([{ role: 'user', content: 'plain' }]),
			empty: toOpenAiMessages([{ role: 'user', content: 'plain', images: [] }]),
		}, {
			with: [{
				role: 'user',
				content: [
					{ type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
					{ type: 'text', text: 'what is wrong here?' },
				],
			}],
			without: [{ role: 'user', content: 'plain' }],
			empty: [{ role: 'user', content: 'plain' }],
		});
	});

	// `media_type` has to be the truth about the bytes: this is the one wire that checks, and it
	// answers a mismatch with a 400 that names neither the image nor the field.
	test('Anthropic takes blocks, pictures first, and refuses an empty text block', () => {
		assert.deepStrictEqual({
			withWords: toAnthropicMessages(asked),
			// A screenshot with nothing typed is a real question, and an empty text block is a 400.
			wordless: toAnthropicMessages([{ role: 'user', content: '', images: [shot] }]),
			// A question with no picture keeps its text block even when the text is empty, because
			// that is what the shape was before any of this and nothing here should change it.
			wordlessAndPictureless: toAnthropicMessages([{ role: 'user', content: '' }]),
		}, {
			withWords: [{
				role: 'user',
				content: [
					{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
					{ type: 'text', text: 'what is wrong here?' },
				],
			}],
			wordless: [{
				role: 'user',
				content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } }],
			}],
			wordlessAndPictureless: [{ role: 'user', content: [{ type: 'text', text: '' }] }],
		});
	});

	// Nothing but a user turn carries one, and a turn that carries none must be spelled exactly as
	// it was before this existed - a key present and undefined is not the same as no key to a
	// template that branches on it.
	test('a turn with no pictures is spelled exactly as it always was', () => {
		const plain: WireMessage[] = [
			{ role: 'system', content: 'be helpful' },
			{ role: 'user', content: 'hello' },
			{ role: 'assistant', content: 'hi' },
		];

		assert.deepStrictEqual({
			ollama: toOllamaMessages(plain),
			openAi: toOpenAiMessages(plain),
		}, {
			ollama: [
				{ role: 'system', content: 'be helpful' },
				{ role: 'user', content: 'hello' },
				{ role: 'assistant', content: 'hi' },
			],
			openAi: [
				{ role: 'system', content: 'be helpful' },
				{ role: 'user', content: 'hello' },
				{ role: 'assistant', content: 'hi' },
			],
		});
	});
});

suite('Nexus AI - a tool call, on three wires that agree about nothing', () => {

	test('whatever the wire sent, the arguments come out as an object', () => {
		assert.deepStrictEqual([
			parseToolInput({ path: 'a.ts' }),
			parseToolInput('{"path":"a.ts"}'),
			parseToolInput(''),
			parseToolInput(undefined),
			parseToolInput('not json'),
			parseToolInput('[1,2]'),
		], [
			{ path: 'a.ts' },
			{ path: 'a.ts' },
			{},
			{},
			{},
			[1, 2],
		]);
	});

	test('a tool definition is spelled the way each wire spells it', () => {
		assert.deepStrictEqual(toOpenAiTools([definition()]), [{
			type: 'function',
			function: { name: 'filesystem__read_file', description: 'Read a file.', parameters: definition().inputSchema },
		}]);
		assert.deepStrictEqual(toOllamaTools([definition()]), toOpenAiTools([definition()]));
		assert.deepStrictEqual(toAnthropicTools([definition()]), [{
			name: 'filesystem__read_file',
			description: 'Read a file.',
			input_schema: definition().inputSchema,
		}]);
	});

	const conversation: WireMessage[] = [
		{ role: 'system', content: 'Be brief.' },
		{ role: 'user', content: 'What is in a.ts?' },
		{ role: 'assistant', content: 'Reading it.', toolCalls: [call()], reasoning: 'thinking' },
		{ role: 'tool', content: 'export const a = 1;', toolCallId: 'call_1', toolName: 'filesystem__read_file' },
		{ role: 'assistant', content: 'It exports a.' },
	];

	test('Ollama matches a result by name, because its wire carries no id at all', () => {
		assert.deepStrictEqual(toOllamaMessages(conversation), [
			{ role: 'system', content: 'Be brief.' },
			{ role: 'user', content: 'What is in a.ts?' },
			{ role: 'assistant', content: 'Reading it.', tool_calls: [{ function: { name: 'filesystem__read_file', arguments: { path: 'a.ts' } } }] },
			{ role: 'tool', tool_name: 'filesystem__read_file', content: 'export const a = 1;' },
			{ role: 'assistant', content: 'It exports a.' },
		]);
	});

	test('the OpenAI wire matches by id, and replays reasoning only beside the calls that needed it', () => {
		assert.deepStrictEqual(toOpenAiMessages(conversation), [
			{ role: 'system', content: 'Be brief.' },
			{ role: 'user', content: 'What is in a.ts?' },
			{
				role: 'assistant',
				content: 'Reading it.',
				tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'filesystem__read_file', arguments: '{"path":"a.ts"}' } }],
				reasoning_content: 'thinking',
			},
			{ role: 'tool', tool_call_id: 'call_1', content: 'export const a = 1;' },
			{ role: 'assistant', content: 'It exports a.' },
		]);
	});

	test('a turn that made no calls carries no reasoning, because services on this wire reject it there', () => {
		assert.deepStrictEqual(toOpenAiMessages([{ role: 'assistant', content: 'Just talking.', reasoning: 'thinking' }]), [
			{ role: 'assistant', content: 'Just talking.' },
		]);
	});

	test('Anthropic replays the calls as blocks, drops the system turn, and never sends an empty text block', () => {
		assert.deepStrictEqual(toAnthropicMessages(conversation), [
			{ role: 'user', content: [{ type: 'text', text: 'What is in a.ts?' }] },
			{
				role: 'assistant',
				content: [
					{ type: 'text', text: 'Reading it.' },
					{ type: 'tool_use', id: 'call_1', name: 'filesystem__read_file', input: { path: 'a.ts' } },
				],
			},
			{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'export const a = 1;' }] },
			{ role: 'assistant', content: [{ type: 'text', text: 'It exports a.' }] },
		]);
		const silent = toAnthropicMessages([{ role: 'assistant', content: '', toolCalls: [call()] }]);
		assert.deepStrictEqual(silent, [{ role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'filesystem__read_file', input: { path: 'a.ts' } }] }]);
	});

	test('Anthropic merges results of calls that were asked for together into one turn', () => {
		const merged = toAnthropicMessages([
			{ role: 'assistant', content: '', toolCalls: [call(), call({ id: 'call_2', input: { path: 'b.ts' } })] },
			{ role: 'tool', content: 'a', toolCallId: 'call_1' },
			{ role: 'tool', content: 'b', toolCallId: 'call_2', isError: true },
		]);
		assert.deepStrictEqual(merged[1], {
			role: 'user',
			content: [
				{ type: 'tool_result', tool_use_id: 'call_1', content: 'a' },
				{ type: 'tool_result', tool_use_id: 'call_2', content: 'b', is_error: true },
			],
		});
	});

	test('the OpenAI accumulator joins fragments keyed on index', () => {
		const calls = new OpenAiCallAccumulator();
		calls.add({ index: 0, id: 'call_abc', function: { name: 'filesystem__read_file', arguments: '{"pa' } });
		calls.add({ index: 0, function: { arguments: 'th":"a' } });
		calls.add({ index: 0, function: { arguments: '.ts"}' } });
		assert.deepStrictEqual(calls.finish(), [
			{ id: 'call_abc', name: 'filesystem__read_file', input: { path: 'a.ts' }, rawInput: '{"path":"a.ts"}' },
		]);
	});

	// Google's OpenAI-compatible endpoint sends the whole call in one fragment and omits `index`.
	// A map keyed on index drops it without a word, which is the bug this pins.
	test('a fragment with no index is still a call', () => {
		const calls = new OpenAiCallAccumulator();
		calls.add({ id: 'call_g', function: { name: 'filesystem__read_file', arguments: '{"path":"a.ts"}' } });
		assert.deepStrictEqual(calls.finish(), [
			{ id: 'call_g', name: 'filesystem__read_file', input: { path: 'a.ts' }, rawInput: '{"path":"a.ts"}' },
		]);
	});

	test('two whole calls with neither index nor id stay two calls', () => {
		const calls = new OpenAiCallAccumulator();
		calls.add({ function: { name: 'a__one', arguments: '{"x":1}' } });
		calls.add({ function: { name: 'a__two', arguments: '{"x":2}' } });
		assert.deepStrictEqual(calls.finish().map(one => [one.id, one.name, one.input]), [
			['call_1', 'a__one', { x: 1 }],
			['call_2', 'a__two', { x: 2 }],
		]);
	});

	test('the Anthropic accumulator joins partial json, and a tool with no arguments is not lost', () => {
		const calls = new AnthropicCallAccumulator();
		calls.start(1, { id: 'toolu_1', name: 'filesystem__read_file' });
		calls.delta(1, '{"path":');
		calls.delta(1, '"a.ts"}');
		calls.start(2, { id: 'toolu_2', name: 'clock__now' });
		assert.deepStrictEqual(calls.finish(), [
			{ id: 'toolu_1', name: 'filesystem__read_file', input: { path: 'a.ts' }, rawInput: '{"path":"a.ts"}' },
			{ id: 'toolu_2', name: 'clock__now', input: {}, rawInput: '' },
		]);
	});

	test('Ollama sends a whole call per chunk, object arguments or string', () => {
		assert.deepStrictEqual(ollamaCall({ function: { name: 'a__one', arguments: { x: 1 } } }, 0), {
			id: 'call_1', name: 'a__one', input: { x: 1 }, rawInput: '{"x":1}',
		});
		assert.deepStrictEqual(ollamaCall({ function: { name: 'a__one', arguments: '{"x":1}' } }, 1), {
			id: 'call_2', name: 'a__one', input: { x: 1 }, rawInput: '{"x":1}',
		});
		assert.strictEqual(ollamaCall({ function: {} }, 0), undefined);
	});

	test('the one model known to reject tools on a wire that cannot be asked', () => {
		assert.deepStrictEqual(
			['deepseek-reasoner', 'deepseek-chat', 'gpt-4o'].map(looksToolless),
			[true, false, false]);
	});
});
