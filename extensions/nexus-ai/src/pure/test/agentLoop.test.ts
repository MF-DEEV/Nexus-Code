/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { adviseCall, budgetFor, callKey, fitTranscript, refusalMessage, resultMessage, trimResult } from '../agentLoop';
import { ChatMessage } from '../../providers/modelProvider';
import { ToolCall } from '../tools';

const call = (name: ToolCall['name'], args: Record<string, string>): ToolCall => ({ name, args, start: 0, end: 0 });

suite('Nexus AI - keeping the agent loop sane', () => {

	test('a long result keeps both ends, because the assertion is at one and the summary at the other', () => {
		const text = `${'HEAD'.repeat(50)}${'x'.repeat(5000)}${'TAIL'.repeat(50)}`;
		const cut = trimResult(text, 1000);
		assert.ok(cut.length < text.length);
		assert.ok(cut.startsWith('HEAD'));
		assert.ok(cut.endsWith('TAIL'));
		assert.ok(cut.includes('cut from the middle'));
	});

	test('a result that fits is untouched', () => {
		assert.strictEqual(trimResult('all of it', 1000), 'all of it');
	});

	test('a tool result is tagged so the model can tell it from something a person wrote', () => {
		const message = resultMessage(call('read_file', { path: 'a.ts' }), 'export const a = 1;');
		assert.deepStrictEqual(message, {
			role: 'user',
			content: '<tool_result tool="read_file">\nexport const a = 1;\n</tool_result>',
		});
	});

	test('a refusal says what happened, because an empty result reads as an empty file', () => {
		assert.ok(refusalMessage(call('run_command', { command: 'x' }), 'it is not on the list').content.includes('it is not on the list'));
	});

	test('the same call twice is noted, three times is the end of it', () => {
		const key = callKey(call('read_file', { path: 'a.ts' }));
		assert.strictEqual(adviseCall([], key), 'go');
		assert.strictEqual(adviseCall([key], key), 'repeated');
		assert.strictEqual(adviseCall([key, key], key), 'stuck');
	});

	test('two calls to the same tool for different things are different calls', () => {
		assert.notStrictEqual(callKey(call('read_file', { path: 'a.ts' })), callKey(call('read_file', { path: 'b.ts' })));
		assert.strictEqual(
			callKey(call('search_files', { query: 'x', glob: '*.ts' })),
			callKey(call('search_files', { glob: '*.ts', query: 'x' })),
			'the order the model wrote the parameters in is not part of what it asked for',
		);
	});

	test('a transcript that fits is handed over as it is', () => {
		const messages: ChatMessage[] = [
			{ role: 'system', content: 'rules' },
			{ role: 'user', content: 'do the thing' },
			{ role: 'assistant', content: 'looking' },
			{ role: 'user', content: '<tool_result tool="read_file">\nfile\n</tool_result>' },
		];
		assert.deepStrictEqual(fitTranscript(messages, 10000), messages);
	});

	test('when it does not fit, the oldest results fold and the newest two stay whole', () => {
		const body = 'x'.repeat(3000);
		const messages: ChatMessage[] = [
			{ role: 'system', content: 'rules' },
			{ role: 'user', content: 'do the thing' },
		];
		for (let at = 0; at < 5; at++) {
			messages.push({ role: 'assistant', content: `step ${at}` });
			messages.push({ role: 'user', content: `<tool_result tool="read_file">\nfile${at}\n${body}\n</tool_result>` });
		}
		const fitted = fitTranscript(messages, 8000);

		const results = fitted.filter(one => one.content.startsWith('<tool_result'));
		assert.strictEqual(results.length, 5, 'a folded result still leaves a trace');
		assert.deepStrictEqual(results.map(one => one.content.includes('dropped to make room')), [true, true, true, false, false]);
		assert.ok(results[0].content.includes('file0'), 'what was read is still named after folding');
		assert.deepStrictEqual(fitted[0], messages[0], 'the system prompt is never touched');
		assert.deepStrictEqual(fitted[1], messages[1], 'the question is never touched');
	});

	test('the budget leaves room for the reply and never goes to nothing', () => {
		assert.ok(budgetFor(16384, 4096) > budgetFor(8192, 4096));
		assert.ok(budgetFor(2048, 4096) >= 2000);
	});
});
