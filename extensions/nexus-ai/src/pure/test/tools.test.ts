/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { danglingCall, firstToolCall, proseBefore, TOOLS, toolProtocol, withoutFakeResults, withoutPartialCall, withoutUnfinishedCall } from '../tools';

suite('Nexus AI - reading a tool call', () => {

	test('the shape the prompt teaches', () => {
		const call = firstToolCall('Let me look.\n\n<read_file>\n<path>src/checkout.ts</path>\n</read_file>');
		assert.deepStrictEqual(call && { name: call.name, args: call.args }, {
			name: 'read_file',
			args: { path: 'src/checkout.ts' },
		});
	});

	test('a single tag is a call: a tool with nothing to fill in is written that way as often as as a pair', () => {
		const empty = { name: 'open_page', summary: 's', params: [{ name: 'url', required: false, note: 'n' }], example: '<open_page>\n</open_page>' };
		const available = [...TOOLS, empty];
		assert.deepStrictEqual(firstToolCall('Let us look.\n\n<open_page/>\n', available), { name: 'open_page', args: {}, start: 14, end: 26 });
		assert.deepStrictEqual(firstToolCall('<open_page />', available), { name: 'open_page', args: {}, start: 0, end: 13 });
		assert.deepStrictEqual(firstToolCall('<open_page url="http://localhost:5173/" />', available)?.args, { url: 'http://localhost:5173/' });
		assert.deepStrictEqual(firstToolCall('<open_page url=\'http://x/\'>\n</open_page>', available)?.args, { url: 'http://x/' });
		// An attribute nobody declared is ignored; a body wins over an attribute of the same name.
		assert.deepStrictEqual(firstToolCall('<read_file path="a.ts" nope="x">\n<path>b.ts</path>\n</read_file>')?.args, { path: 'b.ts' });
		// A required parameter is still required, however the tag was written.
		assert.deepStrictEqual(firstToolCall('<read_file/>')?.missing, ['path']);
		// And an unfinished single tag is cut off the answer like an unfinished pair.
		assert.strictEqual(withoutUnfinishedCall('Looking.\n<open_page url="x">\n<url>', available), 'Looking.');
		assert.strictEqual(withoutUnfinishedCall('Looking.\n<open_page/>', available), 'Looking.\n<open_page/>');
	});

	test('a reply that ends on an unclosed tag of a tool needing nothing is that call, once the reply is over', () => {
		const empty = { name: 'open_page', summary: 's', params: [{ name: 'url', required: false, note: 'n' }], example: '<open_page>\n</open_page>' };
		const available = [...TOOLS, empty];
		assert.deepStrictEqual(danglingCall('Let us look.\n\n<open_page>', available), { name: 'open_page', args: {}, start: 14, end: 25 });
		assert.deepStrictEqual(danglingCall('Let us look.\n\n<open_page', available), { name: 'open_page', args: {}, start: 14, end: 24 });
		// A tool that needs something is not called with nothing.
		assert.strictEqual(danglingCall('Let me read it.\n<read_file>', available), undefined);
		// The attribute form: what a required parameter needs can be on the tag itself.
		assert.deepStrictEqual(danglingCall('Look.\n<open_page url="http://localhost:5173/">', available), { name: 'open_page', args: { url: 'http://localhost:5173/' }, start: 6, end: 46 });
		assert.deepStrictEqual(danglingCall('Look.\n<open_page url="http://localhost:5173/" />', available), { name: 'open_page', args: { url: 'http://localhost:5173/' }, start: 6, end: 48 });
		assert.deepStrictEqual(danglingCall('Read.\n<read_file path="a.ts">', available)?.args, { path: 'a.ts' });
		assert.strictEqual(danglingCall('Read.\n<read_file line="3">', available), undefined);
		// Only at the very end, and only a tool.
		assert.strictEqual(danglingCall('<open_page>\nand then more words', available), undefined);
		assert.strictEqual(danglingCall('see <b>', available), undefined);
	});

	test('what Qwen was trained on', () => {
		const call = firstToolCall('<tool_call>\n{"name": "search_files", "arguments": {"query": "total", "glob": "src/**/*.ts"}}\n</tool_call>');
		assert.deepStrictEqual(call && { name: call.name, args: call.args }, {
			name: 'search_files',
			args: { query: 'total', glob: 'src/**/*.ts' },
		});
	});

	test('a bare JSON object, which is where a model told to write tags often ends up', () => {
		const call = firstToolCall('I will run the tests.\n{"tool": "run_command", "command": "npm test"}');
		assert.deepStrictEqual(call && { name: call.name, args: call.args }, {
			name: 'run_command',
			args: { command: 'npm test' },
		});
	});

	test('the OpenAI shape, arguments and all, arriving as text', () => {
		const call = firstToolCall('{"function": {"name": "read_file", "arguments": "{\\"path\\": \\"a.ts\\"}"}}');
		assert.deepStrictEqual(call && { name: call.name, args: call.args }, { name: 'read_file', args: { path: 'a.ts' } });
	});

	test('a JSON object that is not a tool call is not one', () => {
		assert.strictEqual(firstToolCall('The config is {"compilerOptions": {"strict": true}} which is fine.'), undefined);
	});

	test('a tool that does not exist is not a call', () => {
		assert.strictEqual(firstToolCall('<delete_everything>\n<path>/</path>\n</delete_everything>'), undefined);
		assert.strictEqual(firstToolCall('{"name": "browser_action", "arguments": {"url": "x"}}'), undefined);
	});

	test('a call that is still arriving is not a call yet', () => {
		assert.strictEqual(firstToolCall('<read_file>\n<path>src/a.ts</p'), undefined);
		assert.strictEqual(firstToolCall('<tool_call>\n{"name": "run_command", "argu'), undefined);
	});

	test('code in a parameter keeps its angle brackets', () => {
		const raw = [
			'<edit_file>',
			'<path>src/a.ts</path>',
			'<search>',
			'const items: Array<string> = [];',
			'if (a < b && c > d) { return; }',
			'</search>',
			'<replace>',
			'const items: ReadonlyArray<string> = [];',
			'</replace>',
			'</edit_file>',
		].join('\n');
		const call = firstToolCall(raw);
		assert.deepStrictEqual(call?.args, {
			path: 'src/a.ts',
			search: 'const items: Array<string> = [];\nif (a < b && c > d) { return; }',
			replace: 'const items: ReadonlyArray<string> = [];',
		});
	});

	test('a parameter that quotes its own closing tag is read to the last one', () => {
		const raw = [
			'<write_file>',
			'<path>docs/protocol.md</path>',
			'<content>',
			'Write `</content>` to close it.',
			'</content>',
			'</write_file>',
		].join('\n');
		assert.strictEqual(firstToolCall(raw)?.args['content'], 'Write `</content>` to close it.');
	});

	test('the first call wins, whichever shape the others are in', () => {
		const raw = 'A\n<run_command>\n<command>npm test</command>\n</run_command>\nB\n<read_file>\n<path>x.ts</path>\n</read_file>';
		const call = firstToolCall(raw);
		assert.strictEqual(call?.name, 'run_command');
		assert.strictEqual(raw.slice(call.end).trim().startsWith('B'), true);
	});

	test('a required parameter left out is reported rather than guessed at', () => {
		const call = firstToolCall('<read_file>\n</read_file>');
		assert.deepStrictEqual(call && { name: call.name, missing: call.missing }, { name: 'read_file', missing: ['path'] });
	});

	test('a path with no folder is left exactly as written', () => {
		assert.strictEqual(firstToolCall('<read_file>\n<path>README.md</path>\n</read_file>')?.args['path'], 'README.md');
	});

	test('the prose before the call is what the reader sees', () => {
		const raw = 'I need to see the file first.\n\n<read_file>\n<path>a.ts</path>\n</read_file>\nand then I will fix it.';
		assert.strictEqual(proseBefore(raw, firstToolCall(raw)), 'I need to see the file first.');
	});

	// Measured against qwen2.5-coder:1.5b: it wraps every call in a ```markdown fence, so without
	// this each turn left a dangling opener in the answer and six turns produced six of them.
	test('a fence the model opened to wrap its call goes with the call', () => {
		const raw = 'Let me look.\n\n```markdown\n<read_file>\n<path>a.ts</path>\n</read_file>\n```';
		assert.strictEqual(proseBefore(raw, firstToolCall(raw)), 'Let me look.');
	});

	test('a fence that closed before the call is part of the answer and stays', () => {
		const raw = 'Here is what is there:\n\n```js\nconst a = 1;\n```\n\n<read_file>\n<path>a.ts</path>\n</read_file>';
		assert.strictEqual(proseBefore(raw, firstToolCall(raw)), 'Here is what is there:\n\n```js\nconst a = 1;\n```');
	});

	test('an unclosed fence with no call after it is a block still being written', () => {
		assert.strictEqual(proseBefore('Here:\n```js\nconst a = 1;', undefined), 'Here:\n```js\nconst a = 1;');
	});

	test('a half-arrived tag is held back rather than shown and taken away again', () => {
		assert.strictEqual(withoutPartialCall('Now I will <read_f'), 'Now I will ');
		assert.strictEqual(withoutPartialCall('Now I will <tool_c'), 'Now I will ');
		assert.strictEqual(withoutPartialCall('a < b is true'), 'a < b is true');
		assert.strictEqual(withoutPartialCall('see <https://example.com>'), 'see <https://example.com>');
		assert.strictEqual(withoutPartialCall('Reading it.'), 'Reading it.');
	});

	// Measured: a run that ended while the model was mid-call left `<write_file>` and half its
	// arguments sitting in the answer, where it reads as the panel having broken.
	test('a call the model never finished writing is cut off the settled answer', () => {
		const raw = 'I will make the file.\n\n<write_file>\n<path>src/total.ts</path>\n<content>\nexport function total(';
		assert.strictEqual(withoutUnfinishedCall(raw), 'I will make the file.');
	});

	test('prose that merely mentions a tool is left alone', () => {
		const said = 'Use <read_file> when you need the source, and search_files when you do not know the path.';
		assert.strictEqual(withoutUnfinishedCall(said), said);
	});

	test('a call that did finish is not cut, because something is going to run it', () => {
		const raw = 'Looking.\n<read_file>\n<path>a.ts</path>\n</read_file>';
		assert.strictEqual(withoutUnfinishedCall(raw), raw);
	});

	// Measured on qwen2.5-coder:7b: a run that went perfectly ended with the model hand-copying the
	// real `npm test` output back into its answer inside a `<tool_result>` envelope of its own.
	// Harmless there; the same habit with a result it invented is the worst thing this can print.
	test('a tool result the model wrote itself never reaches the answer', () => {
		const raw = 'The tests pass now.\n<tool_result tool="run_command">\nnpm test exited 0\n4 passing\n</tool_result>\nThe issue is resolved.';
		assert.strictEqual(withoutFakeResults(raw), 'The tests pass now.\n\nThe issue is resolved.');
	});

	test('an envelope still arriving takes the rest of the answer with it', () => {
		assert.strictEqual(withoutFakeResults('Done.\n<tool_result tool="run_command">\n4 pass'), 'Done.');
	});

	test('prose that mentions the envelope in passing is left alone', () => {
		const said = 'Results come back to you wrapped in a <tool_result> envelope.';
		assert.strictEqual(withoutFakeResults(said), said);
	});

	test('every tool in the catalogue is taught, with an example that parses back to itself', () => {
		const prompt = toolProtocol();
		for (const spec of TOOLS) {
			assert.ok(prompt.includes(spec.name), `${spec.name} is not in the prompt`);
			const parsed = firstToolCall(spec.example);
			assert.strictEqual(parsed?.name, spec.name, `${spec.name}'s example does not parse as a call to it`);
			assert.strictEqual(parsed?.missing, undefined, `${spec.name}'s example leaves out a required parameter`);
		}
	});
	// Seen in a real window: a run that ended while the model was writing a result of its own left
	// `<tool_result tool="get` in the answer, because the opener needs its own `>` to be recognised
	// as one. The same shape `withoutUnfinishedCall` handles for a call.
	test('an envelope the model was still half-way through writing goes too', () => {
		assert.strictEqual(withoutFakeResults('All done.\n<tool_result tool="get'), 'All done.');
		assert.strictEqual(withoutFakeResults('All done.\n<tool_result'), 'All done.');
		assert.strictEqual(
			withoutFakeResults('It is fine.\nThe function <tool_result is what the harness writes.'),
			'It is fine.\nThe function <tool_result is what the harness writes.',
			'and prose that merely mentions one mid-sentence is left alone, as it is for a call');
	});
});
