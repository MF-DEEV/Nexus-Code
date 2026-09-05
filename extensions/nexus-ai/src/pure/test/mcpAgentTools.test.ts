/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { agentToolsFromMcp, mcpInputFromTags, MOST_AGENT_TOOLS, specFromMcp } from '../mcpAgentTools';
import { firstToolCall, TOOLS, toolProtocol } from '../tools';
import { ToolDefinition } from '../toolWire';

function mcp(over: Partial<ToolDefinition> = {}): ToolDefinition {
	return {
		name: 'files__read_text_file',
		description: 'Read the contents of a file.',
		inputSchema: {
			type: 'object',
			properties: {
				path: { type: 'string', description: 'Path to the file' },
				tail: { type: 'number', description: 'Only the last N lines' },
			},
			required: ['path'],
		},
		server: 'ws.files',
		serverName: 'files',
		tool: 'read_text_file',
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, declared: true },
		...over,
	};
}

suite('Nexus AI - a server tool taught the way the agent already asks', () => {

	// The whole point: not a second protocol beside the tag one, but the same protocol with more
	// tools in it. A model handed two at once writes one inside the other.
	test('a server tool becomes an ordinary tool spec, named and worked through', () => {
		const spec = specFromMcp(mcp());

		assert.deepStrictEqual({
			name: spec.name,
			says: spec.summary,
			params: spec.params.map(one => [one.name, one.required]),
			example: spec.example,
		}, {
			name: 'files__read_text_file',
			says: 'Read the contents of a file. (from the files server)',
			params: [['path', true], ['tail', false]],
			// Only what it needs. An example carrying every optional field is one a model copies
			// whole, and it then sends a page of arguments nobody asked for.
			example: '<files__read_text_file>\n<path>src/checkout.ts</path>\n</files__read_text_file>',
		});
	});

	// The reason this works at all: the parser's one safety rule is that a call names a tool that
	// was offered, and the offered list is passed in. Taught and then read back with the same list.
	test('the prompt teaches it and the parser reads it back', () => {
		const available = [...TOOLS, ...agentToolsFromMcp([mcp()])];
		const taught = toolProtocol(available);
		const call = firstToolCall('Reading it now.\n<files__read_text_file>\n<path>NOTES.md</path>\n</files__read_text_file>', available);

		assert.deepStrictEqual({
			inThePrompt: taught.includes('files__read_text_file'),
			read: call && { name: call.name, args: call.args },
			// And a tool nobody offered is not a call, whatever it looks like.
			strangerIgnored: firstToolCall('<other__delete_everything>\n<path>/</path>\n</other__delete_everything>', available),
		}, {
			inThePrompt: true,
			read: { name: 'files__read_text_file', args: { path: 'NOTES.md' } },
			strangerIgnored: undefined,
		});
	});

	// Measured: taught `files__get_file_info`, `qwen2.5-coder:7b` wrote `<get_file_info>` - not a
	// call, so the run ended having done nothing. The short name answers too, but only where one
	// tool would answer to it; which server a shared name meant is never guessed.
	test('the short name answers as well, where only one tool would answer to it', () => {
		const one = agentToolsFromMcp([mcp()]);
		const two = agentToolsFromMcp([mcp(), mcp({ name: 'other__read_text_file', server: 'ws.other', serverName: 'other' })]);

		assert.deepStrictEqual({
			alone: one[0].aliases,
			shared: two.map(spec => spec.aliases),
		}, {
			alone: ['read_text_file'],
			shared: [undefined, undefined],
		});
	});

	test('a call written by its short name is read, and is the tool it names', () => {
		const available = [...TOOLS, ...agentToolsFromMcp([mcp({ name: 'files__get_file_info', tool: 'get_file_info' })])];
		const call = firstToolCall('<get_file_info>\n<path>NOTES.md</path>\n</get_file_info>', available);

		assert.deepStrictEqual(call && { name: call.name, args: call.args }, {
			// Answered under its real name, so the runner needs to know nothing about aliases.
			name: 'files__get_file_info',
			args: { path: 'NOTES.md' },
		});
	});

	// The rule `tools.ts` states outright and has already paid for once: no tool may share a name
	// with any parameter. `edit_file` takes a `<search>`, and a tool called `search` turned a
	// half-arrived edit into a call to something else. A server may name a tool `path` as easily as
	// anything else, so the short alias is the thing that gives way - never the real name.
	test('a short name that is also a parameter name is not offered as one', () => {
		const specs = agentToolsFromMcp([
			mcp({ name: 's__path', tool: 'path' }),
			mcp({ name: 's__search', tool: 'search' }),
			mcp({ name: 's__fine', tool: 'fine' }),
		]);

		assert.deepStrictEqual(specs.map(one => [one.name, one.aliases]), [
			['s__path', undefined],
			['s__search', undefined],
			['s__fine', ['fine']],
		]);
	});

	test('no name any tool answers to is also a parameter of any tool', () => {
		const available = [...TOOLS, ...agentToolsFromMcp([mcp(), mcp({ name: 's__path', tool: 'path' })])];
		const parameters = new Set(available.flatMap(one => one.params.map(param => param.name.toLowerCase())));
		const answersTo = available.flatMap(one => [one.name, ...(one.aliases ?? [])]);

		assert.deepStrictEqual(answersTo.filter(one => parameters.has(one.toLowerCase())), []);
	});

	// `read_file` has to go on meaning the editor's own, or the agent's whole file-reading path
	// quietly starts going through somebody's server.
	test('a server may not shadow one of the built-in tools', () => {
		const shadow = agentToolsFromMcp([mcp({ name: 'read_file' }), mcp()]);
		assert.deepStrictEqual(shadow.map(one => one.name), ['files__read_text_file']);
	});

	test('the list is capped, so a hundred tools do not become the whole prompt', () => {
		const many = Array.from({ length: 100 }, (_, at) => mcp({ name: `files__tool_${at}` }));
		assert.strictEqual(agentToolsFromMcp(many).length, MOST_AGENT_TOOLS);
	});
});

suite('Nexus AI - a server names its parameters, and this reads them', () => {

	// The seven built-in tools all take lowercase words, which is why this held for so long. An MCP
	// schema is whatever the server wrote, and camelCase is the common case: the opening tag matched
	// case-insensitively, the closing one was looked for without lowering the needle, so it never
	// matched and the value became the whole rest of the call - markup and all. Nothing downstream
	// catches that: the key is there and it is a string, so `argumentsFit` passes it to the server.
	test('a camelCase parameter is read to its own closing tag', () => {
		const available = [...TOOLS, ...agentToolsFromMcp([mcp({
			name: 'gh__create_issue', tool: 'create_issue',
			inputSchema: {
				type: 'object',
				properties: { repoName: { type: 'string' }, title: { type: 'string' } },
				required: ['repoName', 'title'],
			},
		})])];
		const call = firstToolCall('<gh__create_issue>\n<repoName>nexus</repoName>\n<title>Crash</title>\n</gh__create_issue>', available);

		assert.deepStrictEqual(call?.args, { repoName: 'nexus', title: 'Crash' });
	});

	// And a property name is as free-form as a tool name, so it is escaped for the same reason. This
	// threw out of a function that runs twice on every streamed token.
	test('a parameter whose name holds a regular-expression character is read, not thrown over', () => {
		const available = [...TOOLS, ...agentToolsFromMcp([mcp({
			name: 'odata__list', tool: 'list',
			inputSchema: { type: 'object', properties: { '$filter': { type: 'string' }, 'a(b': { type: 'string' } }, required: ['$filter'] },
		})])];
		const call = firstToolCall('<odata__list>\n<$filter>name eq 1</$filter>\n<a(b>two</a(b>\n</odata__list>', available);

		assert.deepStrictEqual(call?.args, { '$filter': 'name eq 1', 'a(b': 'two' });
	});
});

suite('Nexus AI - what the tags said, as the tool takes it', () => {

	// A tag holds text; an MCP tool takes typed JSON. A server that declared `tail` a number and is
	// handed "10" answers with a schema error the model then has to guess its way out of.
	test('each value becomes what the schema said it takes', () => {
		const schema = {
			type: 'object',
			properties: {
				path: { type: 'string' },
				tail: { type: 'number' },
				deep: { type: 'boolean' },
				globs: { type: 'array' },
				where: { type: 'object' },
			},
		};

		assert.deepStrictEqual(
			mcpInputFromTags(schema, { path: 'a.ts', tail: '10', deep: 'true', globs: '["*.ts"]', where: '{"k":1}' }),
			{ path: 'a.ts', tail: 10, deep: true, globs: ['*.ts'], where: { k: 1 } });
	});

	// The server validates properly and says so in words the model can act on, which is a better
	// answer than anything invented here.
	test('a value that is not what it claims to be is passed through as the text it is', () => {
		const schema = { type: 'object', properties: { tail: { type: 'number' }, globs: { type: 'array' } } };

		assert.deepStrictEqual(
			mcpInputFromTags(schema, { tail: 'all of it', globs: 'not json' }),
			{ tail: 'all of it', globs: 'not json' });
	});

	test('a nullable field takes the type it actually has, and an unknown field is left alone', () => {
		const schema = { type: 'object', properties: { tail: { type: ['number', 'null'] } } };

		assert.deepStrictEqual(
			mcpInputFromTags(schema, { tail: '5', extra: 'kept' }),
			{ tail: 5, extra: 'kept' });
	});
});
