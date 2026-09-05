/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { agentToolsFromMcp } from '../mcpAgentTools';
import { firstToolCall, namesOf, TOOLS, toolNamed, toolProtocol } from '../tools';
import { ToolDefinition } from '../toolWire';

const SPEC = toolNamed('search_codebase');

function server(over: Partial<ToolDefinition> = {}): ToolDefinition {
	return {
		name: 'ws__codebase_search',
		description: 'Search a codebase.',
		inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
		server: 'ws.search',
		serverName: 'ws',
		tool: 'codebase_search',
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, declared: true },
		...over,
	};
}

suite('Nexus AI - the agent can ask where something is handled', () => {

	// The loop had one search and it was a literal: you had to know the name before you could look
	// for it. This is the other half, and the summary is what decides whether it is ever reached -
	// a model given two searches uses the one it understands the purpose of.
	test('the tool is taught, with a sentence for an example and grep named as the alternative', () => {
		assert.ok(SPEC, 'search_codebase is not in the catalogue');
		assert.deepStrictEqual({
			params: SPEC.params.map(one => [one.name, one.required]),
			// The example is the strongest instruction in the whole spec: measured on the file
			// listing, a model copies what it is shown. One reading `<query>createCheckout</query>`
			// would teach that this is a second grep, which is the one thing it must not be.
			exampleIsASentence: / /.test(SPEC.example.replace(/<[^>]*>/g, '').trim()),
			saysWhenToUseTheOtherOne: SPEC.summary.includes('search_files'),
		}, {
			params: [['query', true], ['path', false]],
			exampleIsASentence: true,
			saysWhenToUseTheOtherOne: true,
		});
	});

	// `codebase_search` is the name Cursor, Roo Code and Kilo Code all give this, so it is the name
	// that arrives out of a model's weights however carefully the prompt says otherwise. All four
	// shapes the parser reads must land on the same branch of the runner, or a model that writes the
	// name it was trained on spends its step on nothing.
	test('every shape a model writes it in becomes one call to the real name', () => {
		const shapes = {
			taught: '<search_codebase>\n<query>where are expired sessions cleaned up?</query>\n</search_codebase>',
			trained: '<codebase_search>\n<query>where are expired sessions cleaned up?</query>\n</codebase_search>',
			hermes: '<tool_call>{"name":"codebase_search","arguments":{"query":"where are expired sessions cleaned up?"}}</tool_call>',
			bare: '{"name": "codebase_search", "arguments": {"query": "where are expired sessions cleaned up?"}}',
		};
		assert.deepStrictEqual(
			Object.fromEntries(Object.entries(shapes).map(([how, text]) => {
				const call = firstToolCall(text);
				return [how, call && { name: call.name, query: call.args['query'] }];
			})),
			Object.fromEntries(Object.keys(shapes).map(how => [how, {
				name: 'search_codebase',
				query: 'where are expired sessions cleaned up?',
			}])),
		);
	});

	// The rule `tools.ts` is built on, and one this addition could have broken twice over: no tool
	// may share a name with any parameter, or a parameter tag arriving on its own reads as a call.
	// `path` and `query` are parameters, so neither may ever become a tool name.
	test('it collides with nothing - not a parameter, not another tool', () => {
		const names = TOOLS.flatMap(namesOf).map(one => one.toLowerCase());
		const parameters = new Set(TOOLS.flatMap(one => one.params.map(param => param.name.toLowerCase())));
		assert.deepStrictEqual({
			everyNameUnique: names.length === new Set(names).size,
			noNameIsAParameter: names.filter(one => parameters.has(one)),
		}, { everyNameUnique: true, noNameIsAParameter: [] });
	});

	// The hole the alias opened. `read_file` must keep meaning the editor's own, and the guard that
	// enforces that read tool *names* - so before this, a server could take `codebase_search` and
	// the model would reach for it precisely because it was trained to, with nothing on screen
	// saying the search it got was somebody else's.
	test('a server cannot take the name a model was trained to write', () => {
		const fitted = agentToolsFromMcp([server()]);
		assert.deepStrictEqual({
			// The qualified name is untouched: the tool is still offered, under its own id.
			offered: fitted.map(one => one.name),
			// What it must not answer to.
			aliases: fitted.flatMap(one => one.aliases ?? []),
		}, { offered: ['ws__codebase_search'], aliases: [] });
	});

	// A server that names its tool exactly `codebase_search` is dropped outright rather than
	// shadowing ours, which is what the guard does for `read_file` and every other built-in.
	test('a server tool named exactly like ours is dropped, not preferred', () => {
		assert.deepStrictEqual(
			agentToolsFromMcp([server({ name: 'codebase_search' }), server({ name: 'search_codebase' })]).map(one => one.name),
			[],
		);
	});

	// The line that decided whether any of this was reachable, and the reason it is a test.
	//
	// `toolProtocol` ends with a short "How to work" section, and one of its lines used to read
	// `Find the file before you change it: search_files or list_files, then read_file.` That was
	// true while those were the only two searches; the day a third arrived it became an instruction
	// not to use it. Measured against `qwen2.5-coder:7b` over six questions phrased as effects, the
	// model reached for `search_codebase` 1/6 times while that line stood - the tool was in the
	// prompt, described, exampled, and ignored, because a line below it named something else.
	//
	// So the advice is built from the same list the tools are, and this holds both halves of it.
	test('the advice names the search that is actually offered, and prefers it', () => {
		const withIt = toolProtocol(TOOLS);
		const withoutIt = toolProtocol(TOOLS.filter(one => one.name !== 'search_codebase'));
		const adviceOf = (prompt: string) => prompt.slice(prompt.indexOf('How to work:'));

		assert.deepStrictEqual({
			// Named where it exists, and it comes first: the order is the instruction.
			namedInTheAdvice: adviceOf(withIt).includes('search_codebase'),
			beforeTheLiteralOne: adviceOf(withIt).indexOf('search_codebase') < adviceOf(withIt).indexOf('search_files'),
			// And not named at all where it does not, or the prompt sends a window with no index
			// after a tool that was deliberately withheld from it.
			silentWhenAbsent: adviceOf(withoutIt).includes('search_codebase'),
			stillTellsItToFindTheFile: adviceOf(withoutIt).includes('Find the file before you change it'),
		}, {
			namedInTheAdvice: true,
			beforeTheLiteralOne: true,
			silentWhenAbsent: false,
			stillTellsItToFindTheFile: true,
		});
	});

	// The prompt is built from the catalogue, so a tool cannot be added without the model being
	// told - and the offered list is what the parser reads back against. Held together here because
	// the two are separate call sites and drift between them is silent.
	test('what the prompt teaches is what the parser will accept', () => {
		const taught = toolProtocol(TOOLS);
		const call = firstToolCall(`I will look.\n${SPEC!.example}`, TOOLS);
		assert.deepStrictEqual({
			inThePrompt: taught.includes('search_codebase'),
			theExampleParses: call?.name,
			// Not taught by name, deliberately: teaching both spellings invites the model to think
			// there are two tools. It is read back, never written down.
			aliasNotTaught: !taught.includes('codebase_search'),
		}, { inThePrompt: true, theExampleParses: 'search_codebase', aliasNotTaught: true });
	});
});
