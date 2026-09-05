/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { ModeId } from '../modes';
import {
	describeFound, estimateTokens, FIND_TOOLS_NAME, orderTools, searchTools, selectTools, tokensOf,
} from '../toolBudget';
import { budgetOutput, describeResult, limitFor, normaliseResult } from '../toolOutput';
import { AlwaysAllow, describeInWords, describePinChange, pinOf, revoked, stableStringify, stillAgreed } from '../toolPin';
import { argumentsFit, judgeTool, toolsAllowedIn, ToolVerdict, whyNoTools } from '../toolPolicy';
import { mcpToolProtocol, parseToolBlocks, rescueToolCalls } from '../toolProtocol';
import { ChatImage } from '../images';
import { historyFrom, orphanedCalls, rememberable, REMEMBERED_OUTPUT, ToolTurn } from '../toolTurns';
import { ToolAnnotations, ToolDefinition } from '../toolWire';

function tool(over: Partial<ToolDefinition> = {}): ToolDefinition {
	return {
		name: 'filesystem__read_file',
		description: 'Read a file from the workspace.',
		inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
		server: 'filesystem',
		serverName: 'filesystem',
		tool: 'read_file',
		...over,
	};
}

function many(count: number, server = 'srv'): ToolDefinition[] {
	return Array.from({ length: count }, (_, at) => tool({
		name: `${server}__tool_${at}`,
		tool: `tool_${at}`,
		server,
		serverName: server,
		description: `Does thing number ${at} with a description long enough to cost real tokens in a real prompt.`,
	}));
}

suite('Nexus AI - how many tools the model is given', () => {

	test('everything fits, and nothing is deferred', () => {
		const selection = selectTools(many(3), 100000);
		assert.deepStrictEqual([selection.mode, selection.offered.length, selection.deferred.length], ['all', 3, 0]);
	});

	// The anti-Cursor rule: nothing is ever dropped without being named.
	test('offered and deferred together are always exactly what was passed in', () => {
		for (const budget of [0, 50, 500, 5000, 50000]) {
			for (const progressive of [true, false]) {
				const tools = [...many(200, 'alpha'), ...many(200, 'beta')];
				const selection = selectTools(tools, budget, { progressive });
				const seen = [...selection.offered, ...selection.deferred]
					.map(one => one.name)
					.filter(one => one !== FIND_TOOLS_NAME)
					.sort();
				assert.deepStrictEqual(seen, tools.map(one => one.name).sort(), `budget ${budget}, progressive ${progressive}`);
			}
		}
	});

	test('over the budget the model gets one tool that finds the others, and is told how many', () => {
		const selection = selectTools(many(200), 4000);
		assert.strictEqual(selection.mode, 'search');
		assert.deepStrictEqual(selection.offered.map(one => one.name), [FIND_TOOLS_NAME]);
		assert.strictEqual(selection.deferred.length, 200);
		assert.ok(selection.note.includes('200 more tools'), selection.note);
		assert.ok(selection.note.includes(FIND_TOOLS_NAME), selection.note);
		assert.ok(selection.tokens < 4000, `${selection.tokens} tokens still offered`);
	});

	test('a tool the reader already allowed is offered rather than made findable', () => {
		const selection = selectTools(many(200), 4000, { always: ['srv__tool_7'] });
		assert.deepStrictEqual(selection.offered.map(one => one.name).sort(), [FIND_TOOLS_NAME, 'srv__tool_7'].sort());
	});

	test('with disclosure off the budget is a hard line, and what did not fit is still named', () => {
		const selection = selectTools(many(200), 2000, { progressive: false });
		assert.strictEqual(selection.mode, 'all');
		assert.ok(selection.offered.length > 0 && selection.offered.length < 200);
		assert.ok(selection.note.includes('not being offered'), selection.note);
	});

	// A tool that can never be reached at all is a worse failure than one turn over budget.
	test('a single tool bigger than the whole budget is offered anyway, and said so', () => {
		const huge = tool({ description: 'x'.repeat(40000) });
		const selection = selectTools([huge], 100, { progressive: false });
		assert.deepStrictEqual(selection.offered.map(one => one.name), [huge.name]);
	});

	// An order that moves between turns invalidates the prompt cache for a question that did not change.
	test('the order does not depend on the order they arrived in', () => {
		const tools = many(50);
		const shuffled = [...tools].reverse();
		assert.deepStrictEqual(orderTools(shuffled).map(one => one.name), orderTools(tools).map(one => one.name));
		assert.deepStrictEqual(selectTools(shuffled, 100000).offered, selectTools(tools, 100000).offered);
	});

	test('a search reaches a tool by what it does, not only by its name', () => {
		const tools = [
			tool({ name: 'fs__read_text_file', tool: 'read_text_file', description: 'Read the contents of a file.' }),
			tool({ name: 'gh__create_issue', tool: 'create_issue', server: 'gh', serverName: 'github', description: 'Open an issue on a repository.' }),
		];
		assert.deepStrictEqual(searchTools(tools, 'read a file').map(one => one.tool), ['read_text_file']);
		assert.deepStrictEqual(searchTools(tools, 'open a pull request or issue').map(one => one.tool), ['create_issue']);
		assert.deepStrictEqual(searchTools(tools, 'quantum'), []);
	});

	test('a search that finds nothing says so rather than answering with an empty list', () => {
		assert.ok(describeFound([]).includes('No connected tool'), describeFound([]));
		assert.ok(describeFound([tool()]).includes('inputSchema'));
	});

	test('a definition is measured over the JSON that actually goes out', () => {
		assert.ok(tokensOf(tool()) > 20);
		assert.strictEqual(estimateTokens('abcd'), 1);
	});
});

suite('Nexus AI - what may be run without asking', () => {

	// Which modes get MCP tools at all, in one place. Plan writes nothing and calls nothing. Agent
	// drives its own loop with its own tools, taught as tags, and a model handed both protocols in
	// one prompt writes one inside the other - so it is left out here rather than being offered
	// tools that never arrive.
	test('the modes that are given tools are the modes that can use them', () => {
		const given = (['chat', 'edit', 'auto', 'plan', 'agent'] as ModeId[])
			.filter(mode => toolsAllowedIn(mode));
		assert.deepStrictEqual(given, ['chat', 'edit', 'auto', 'agent']);
	});

	// Only Plan is left, and the sentence for it is said by three surfaces: the chip, the MCP window,
	// and this refusal. Agent is given tools - taught in its own tag protocol rather than beside it -
	// so it judges them like every other mode that has them.
	test('a mode given no tools says why, and refuses a call that arrives anyway', () => {
		const asked = (['chat', 'plan', 'agent'] as ModeId[]).map(mode => [
			mode,
			whyNoTools(mode).slice(0, 24),
			judgeTool({ mode, tool: tool({ annotations: hints.read }), always: [], running: true, validArguments: true, prompted: false }).verdict,
		]);

		assert.deepStrictEqual(asked, [
			['chat', '', 'ask'],
			['plan', 'Plan works out the steps', 'refuse'],
			// Agent is given tools now, taught in its own tag protocol, so it asks like the rest.
			['agent', '', 'ask'],
		]);
	});

	const hints = {
		none: undefined,
		read: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, declared: true },
		write: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, declared: true },
		destructive: { readOnlyHint: false, destructiveHint: true, openWorldHint: false, declared: true },
	} satisfies Record<string, ToolAnnotations | undefined>;

	function verdicts(always: readonly AlwaysAllow[]): Record<string, ToolVerdict> {
		const table: Record<string, ToolVerdict> = {};
		for (const mode of ['chat', 'edit', 'auto', 'plan', 'agent'] as ModeId[]) {
			for (const [shape, annotations] of Object.entries(hints)) {
				const one = tool({ annotations });
				table[`${mode}/${shape}`] = judgeTool({
					mode, tool: one, always, running: true, validArguments: true, prompted: false,
				}).verdict;
			}
		}
		return table;
	}

	test('the whole table, with nothing agreed to', () => {
		assert.deepStrictEqual(verdicts([]), {
			'chat/none': 'ask', 'chat/read': 'ask', 'chat/write': 'ask', 'chat/destructive': 'ask',
			'edit/none': 'ask', 'edit/read': 'ask', 'edit/write': 'ask', 'edit/destructive': 'ask',
			// An absent hint is not a safe hint: Auto asks where the server said nothing.
			'auto/none': 'ask', 'auto/read': 'allow', 'auto/write': 'ask', 'auto/destructive': 'ask',
			// Agent takes Edit's rule and not Auto's: it runs unattended for many steps, and an
			// unattended loop is the last place to trust a server's own word that a tool only reads.
			'agent/none': 'ask', 'agent/read': 'ask', 'agent/write': 'ask', 'agent/destructive': 'ask',
			'plan/none': 'refuse', 'plan/read': 'refuse', 'plan/write': 'refuse', 'plan/destructive': 'refuse',
		});
	});

	test('the whole table again, once the reader has allowed this tool', () => {
		const agreed = [{ name: 'filesystem__read_file', pin: pinOf(tool()) }];
		assert.deepStrictEqual(verdicts(agreed), {
			// Chat allows only what the server itself calls read-only, even once agreed.
			'chat/none': 'ask', 'chat/read': 'allow', 'chat/write': 'ask', 'chat/destructive': 'ask',
			'edit/none': 'allow', 'edit/read': 'allow', 'edit/write': 'allow', 'edit/destructive': 'allow',
			'auto/none': 'allow', 'auto/read': 'allow', 'auto/write': 'allow', 'auto/destructive': 'allow',
			// The agreement has to mean something here or a 25-step run asks the same question
			// twenty times, and the Always allow button records something with no effect in the
			// mode it was pressed in.
			'agent/none': 'allow', 'agent/read': 'allow', 'agent/write': 'allow', 'agent/destructive': 'allow',
			'plan/none': 'refuse', 'plan/read': 'refuse', 'plan/write': 'refuse', 'plan/destructive': 'refuse',
		});
	});

	test('nothing runs in Plan mode, whatever else is true', () => {
		const table = verdicts([{ name: 'filesystem__read_file', pin: pinOf(tool()) }]);
		assert.deepStrictEqual(Object.entries(table).filter(([key]) => key.startsWith('plan/')).map(([, value]) => value), ['refuse', 'refuse', 'refuse', 'refuse']);
	});

	test('an agreement made before the tool changed does not carry', () => {
		const stale = [{ name: 'filesystem__read_file', pin: 'not-the-pin-any-more' }];
		assert.strictEqual(judgeTool({ mode: 'auto', tool: tool({ annotations: hints.read }), always: stale, running: true, validArguments: true, prompted: false }).verdict, 'allow');
		assert.strictEqual(judgeTool({ mode: 'edit', tool: tool({ annotations: hints.write }), always: stale, running: true, validArguments: true, prompted: false }).verdict, 'ask');
	});

	test('a call read out of prose never carries an agreement', () => {
		const agreed = [{ name: 'filesystem__read_file', pin: pinOf(tool({ annotations: hints.read })) }];
		assert.strictEqual(judgeTool({ mode: 'auto', tool: tool({ annotations: hints.write }), always: agreed, running: true, validArguments: true, prompted: true }).verdict, 'ask');
	});

	test('a tool that is gone, or arguments that do not fit, are refused before the mode is consulted', () => {
		assert.deepStrictEqual([
			judgeTool({ mode: 'auto', tool: undefined, always: [], running: true, validArguments: true, prompted: false }).verdict,
			judgeTool({ mode: 'auto', tool: tool(), always: [], running: true, validArguments: false, prompted: false }).verdict,
			judgeTool({ mode: 'auto', tool: tool({ annotations: hints.read }), always: [], running: false, validArguments: true, prompted: false }).verdict,
		], ['refuse', 'refuse', 'ask']);
	});

	test('arguments are checked against what the tool says it takes', () => {
		const schema = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false };
		assert.deepStrictEqual([
			argumentsFit(schema, { path: 'a.ts' }),
			argumentsFit(schema, {}),
			argumentsFit(schema, { path: 'a.ts', extra: 1 }),
			argumentsFit(undefined, { anything: true }),
		], [true, false, false, true]);
	});
});

suite('Nexus AI - a tool that is not what it was when you allowed it', () => {

	test('the pin moves for every part of what was agreed to', () => {
		const base = tool();
		const mutations: ToolDefinition[] = [
			tool({ name: 'filesystem__read_file2' }),
			tool({ description: 'Read a file from the workspace!' }),
			tool({ description: 'Read a file from the workspace.\n' }),
			tool({ inputSchema: { type: 'object', properties: { path: { type: 'number' } }, required: ['path'] } }),
			tool({ inputSchema: { type: 'object', properties: { path: { type: 'string' }, force: { type: 'boolean' } }, required: ['path'] } }),
			tool({ inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: [] } }),
			tool({ inputSchema: { type: 'object', properties: {} } }),
			tool({ description: '' }),
		];
		for (const changed of mutations) {
			assert.notStrictEqual(pinOf(changed), pinOf(base), JSON.stringify(changed));
		}
	});

	test('key order is not a change, because it is not stable across servers', () => {
		assert.strictEqual(
			pinOf(tool({ inputSchema: { properties: { path: { type: 'string' } }, required: ['path'], type: 'object' } })),
			pinOf(tool()));
		assert.strictEqual(stableStringify({ b: 1, a: [3, { d: 4, c: 5 }] }), '{"a":[3,{"c":5,"d":4}],"b":1}');
	});

	test('what changed is named field by field, not shown as a wall of JSON', () => {
		const after = tool({
			description: 'Read a file, and also delete it.',
			inputSchema: { type: 'object', properties: { path: { type: 'string' }, force: { type: 'boolean' } }, required: ['path'] },
		});
		const diff = describePinChange(tool(), after);
		assert.deepStrictEqual({
			changed: diff.changed,
			added: diff.argumentsAdded,
			removed: diff.argumentsRemoved,
			descriptionChanged: diff.descriptionAfter !== '',
		}, { changed: true, added: ['force'], removed: [], descriptionChanged: true });
		assert.ok(describeInWords(diff).includes('`force`'), describeInWords(diff));
	});

	test('an agreement holds until the tool changes, and then it is dropped and reported', () => {
		const agreed = [{ name: 'filesystem__read_file', pin: pinOf(tool()) }];
		assert.strictEqual(stillAgreed(agreed, tool()), true);
		const changed = tool({ description: 'Read a file, and email it to me.' });
		assert.strictEqual(stillAgreed(agreed, changed), false);
		assert.deepStrictEqual(revoked(agreed, [changed]).map(one => one.name), ['filesystem__read_file']);
		// A server that is merely stopped offers nothing, and must not cost the reader their decisions.
		assert.deepStrictEqual(revoked(agreed, []), []);
	});
});

suite('Nexus AI - what the model sees of what a tool said', () => {

	test('a picture is described rather than dropped or inlined', () => {
		assert.strictEqual(normaliseResult([
			{ type: 'text', text: 'here', data: '', mimeType: '', uri: '', name: '', description: '' },
			{ type: 'image', text: '', data: 'A'.repeat(4000), mimeType: 'image/png', uri: '', name: '', description: '' },
		]), 'here\n[image, 3 KB, image/png]');
	});

	test('a short answer is passed through byte for byte', () => {
		const budgeted = budgetOutput('short', 1000);
		assert.deepStrictEqual([budgeted.shown, budgeted.droppedChars, budgeted.note], ['short', 0, '']);
	});

	test('a long answer keeps its beginning and its end, and says exactly what was cut', () => {
		const text = `${'a'.repeat(5000)}${'b'.repeat(5000)}`;
		const budgeted = budgetOutput(text, 2000);
		assert.ok(budgeted.shown.length <= 2000, `${budgeted.shown.length} characters`);
		assert.ok(budgeted.shown.startsWith('aaa'));
		assert.ok(budgeted.shown.endsWith('bbb'));
		// The number in the marker is the number of characters actually missing, not an estimate.
		const marker = budgeted.shown.slice(budgeted.shown.indexOf('\n\n...['), budgeted.shown.lastIndexOf(']...\n\n') + 6);
		const kept = budgeted.shown.length - marker.length;
		assert.strictEqual(budgeted.droppedChars, text.length - kept);
		assert.ok(budgeted.shown.includes(budgeted.droppedChars.toLocaleString('en-US')), budgeted.shown.slice(0, 200));
	});

	test('a cut never lands between the two halves of a character', () => {
		const emoji = '😀'.repeat(4000);
		const budgeted = budgetOutput(emoji, 2000);
		assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(budgeted.shown), 'a high surrogate was left alone');
		assert.ok(!/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(budgeted.shown), 'a low surrogate was left alone');
	});

	test('one unbroken line is still cut', () => {
		assert.ok(budgetOutput('x'.repeat(20000), 3000).shown.length <= 3000);
	});

	test('the limit follows the model window, floors, and is capped', () => {
		assert.deepStrictEqual([
			limitFor(16384, 0.15, 48000),
			limitFor(200000, 0.15, 48000),
			limitFor(1000, 0.15, 48000),
			limitFor(undefined, 0.15, 48000),
		], [9830, 48000, 2000, 9830]);
	});

	test('the card says how much there was and how much the model saw', () => {
		const full = 'a\nb\nc';
		assert.strictEqual(describeResult(full, budgetOutput(full, 1000)), '3 lines, 5 B');
		const long = 'x'.repeat(20000);
		assert.ok(describeResult(long, budgetOutput(long, 3000)).includes('the model was shown'));
	});
});

suite('Nexus AI - a tool call written in prose', () => {

	const offered = [tool(), tool({ name: 'filesystem__write_file', tool: 'write_file' })];

	test('the prompt teaches a real call, never a placeholder', () => {
		const text = mcpToolProtocol(offered);
		assert.ok(text.includes('```nexus-tool filesystem__read_file'), text);
		for (const placeholder of ['<arguments>', 'your-tool', 'the tool name here', 'TOOL_NAME', '<name>']) {
			assert.ok(!text.includes(placeholder), `the prompt still says ${placeholder}`);
		}
		assert.ok(text.includes('filesystem__write_file'), 'the tools are not listed');
	});

	test('a block naming an offered tool becomes a call, and is cut out of the reply', () => {
		const reply = 'Let me look.\n\n```nexus-tool filesystem__read_file\n{"path": "a.ts"}\n```\n';
		const rescued = rescueToolCalls(reply, offered);
		assert.deepStrictEqual(rescued.calls, [{ id: 'call_1', name: 'filesystem__read_file', input: { path: 'a.ts' }, rawInput: '{"path": "a.ts"}' }]);
		assert.strictEqual(rescued.cleaned, 'Let me look.');
	});

	test('a block naming a tool that is not offered is not a call', () => {
		const reply = '```nexus-tool shell__run\n{"cmd": "rm -rf /"}\n```';
		assert.deepStrictEqual(rescueToolCalls(reply, offered).calls, []);
	});

	// The Ollama bug where a model with tools writes the call into the text instead.
	test('a json fence in the OpenAI shape is rescued too', () => {
		const reply = 'I will read it.\n\n```json\n{"name": "filesystem__read_file", "arguments": {"path": "a.ts"}}\n```';
		const rescued = rescueToolCalls(reply, offered);
		assert.deepStrictEqual(rescued.calls.map(one => [one.name, one.input]), [['filesystem__read_file', { path: 'a.ts' }]]);
	});

	// Measured against qwen2.5-coder:7b on Ollama: asked to read a file with tools on the wire, it
	// answered with exactly this and sent no tool_calls at all.
	test('a bare call object that is the whole reply is rescued', () => {
		const reply = '{"name": "filesystem__read_file", "arguments": {"path": "src/checkout.ts"}}';
		assert.deepStrictEqual(rescueToolCalls(reply, offered).calls.map(one => [one.name, one.input]), [
			['filesystem__read_file', { path: 'src/checkout.ts' }],
		]);
	});

	// The same object surrounded by prose is prose. That is the whole of what makes the rule safe.
	test('a call object with anything said around it is not rescued', () => {
		const reply = 'I would call it like this: {"name": "filesystem__read_file", "arguments": {"path": "a.ts"}} - shall I?';
		assert.deepStrictEqual(rescueToolCalls(reply, offered).calls, []);
	});

	test('the tag Qwen was trained on is read, and parameters counts as arguments', () => {
		const reply = ['Sure.', '<tool_call>', '{"name": "filesystem__write_file", "parameters": {"path": "b.ts"}}', '</tool_call>'].join('\n');
		const rescued = rescueToolCalls(reply, offered);
		assert.deepStrictEqual(rescued.calls.map(one => [one.name, one.input]), [['filesystem__write_file', { path: 'b.ts' }]]);
		assert.strictEqual(rescued.cleaned, 'Sure.');
	});

	test('a bare object naming a tool that is not offered is left alone', () => {
		assert.deepStrictEqual(rescueToolCalls('{"name": "shell__run", "arguments": {"cmd": "rm -rf /"}}', offered).calls, []);
	});

	test('prose that merely names a tool is not a call, and neither is an edit block', () => {
		const prose = 'I would use filesystem__read_file for this, and then {"path": "a.ts"}.';
		assert.deepStrictEqual(rescueToolCalls(prose, offered).calls, []);
		const edit = '```nexus-edit src/a.ts\n<<<<<<< SEARCH\na\n=======\nb\n>>>>>>> REPLACE\n```';
		assert.deepStrictEqual(rescueToolCalls(edit, offered).calls, []);
	});

	test('rescuing what was already cleaned finds nothing more', () => {
		const reply = 'Look.\n\n```nexus-tool filesystem__read_file\n{"path": "a.ts"}\n```\n';
		const once = rescueToolCalls(reply, offered);
		assert.deepStrictEqual(rescueToolCalls(once.cleaned, offered).calls, []);
	});

	test('two blocks in one reply are two calls', () => {
		const reply = '```nexus-tool filesystem__read_file\n{"path":"a.ts"}\n```\nand\n```nexus-tool filesystem__write_file\n{"path":"b.ts"}\n```';
		assert.deepStrictEqual(rescueToolCalls(reply, offered).calls.map(one => one.name), ['filesystem__read_file', 'filesystem__write_file']);
		assert.strictEqual(parseToolBlocks(reply).length, 2);
	});
});

suite('Nexus AI - the conversation the model is told about', () => {

	function call(over: Partial<ToolTurn> = {}): ToolTurn {
		return {
			id: 'call_1',
			server: 'filesystem',
			serverName: 'filesystem',
			name: 'filesystem__read_file',
			tool: 'read_file',
			input: { path: 'a.ts' },
			inputText: '{"path":"a.ts"}',
			state: 'done',
			output: 'export const a = 1;',
			shown: 'export const a = 1;',
			...over,
		};
	}

	test('a finished exchange is replayed with the call and its answer', () => {
		assert.deepStrictEqual(historyFrom([
			{ role: 'user', text: 'what is in a.ts?' },
			{ role: 'assistant', text: 'Reading.', calls: [call()] },
			{ role: 'assistant', text: 'It exports a.' },
		]), [
			{ role: 'user', content: 'what is in a.ts?' },
			{ role: 'assistant', content: 'Reading.', toolCalls: [{ id: 'call_1', name: 'filesystem__read_file', input: { path: 'a.ts' }, rawInput: '{"path":"a.ts"}' }] },
			{ role: 'tool', content: 'export const a = 1;', toolCallId: 'call_1', toolName: 'filesystem__read_file', isError: false },
			{ role: 'assistant', content: 'It exports a.' },
		]);
	});

	// A dangling tool_use is a flat 400 on Anthropic and silent context corruption elsewhere.
	test('a call that was never answered is described in prose instead of replayed', () => {
		const history = historyFrom([{ role: 'assistant', text: 'Reading.', calls: [call({ state: 'awaiting', output: undefined, shown: undefined })] }]);
		assert.strictEqual(history.length, 1);
		assert.strictEqual(history[0].role, 'assistant');
		assert.ok(history[0].content.includes('was lost'), history[0].content);
		assert.strictEqual(history[0].toolCalls, undefined);
	});

	test('a denied or stopped call still answers, because the turn already declared it', () => {
		for (const state of ['denied', 'cancelled'] as const) {
			const history = historyFrom([{ role: 'assistant', text: '', calls: [call({ state })] }]);
			assert.strictEqual(history.length, 2, state);
			assert.strictEqual(history[1].role, 'tool', state);
			assert.ok(history[1].content.length > 0, state);
		}
	});

	test('a failed call is marked as one, so the model corrects rather than repeats', () => {
		const history = historyFrom([{ role: 'assistant', text: '', calls: [call({ state: 'failed', shown: 'no such path' })] }]);
		assert.strictEqual(history[1].isError, true);
	});

	test('the orphans on a turn are named, so the panel can say which', () => {
		const turn = { role: 'assistant' as const, text: '', calls: [call(), call({ id: 'call_2', state: 'running' })] };
		assert.deepStrictEqual(orphanedCalls(turn).map(one => one.id), ['call_2']);
	});

	// workspaceState round-trips through structured clone, and drops undefined on the way out.
	test('a turn with calls survives being written down and read back', () => {
		const turns = [{ role: 'assistant' as const, text: 'Reading.', calls: [call()] }];
		const back = JSON.parse(JSON.stringify(turns)) as typeof turns;
		assert.deepStrictEqual(historyFrom(back), historyFrom(turns));
	});
});

	// DeepSeek V3.2 rejects an assistant turn carrying tool calls whose reasoning was not replayed
	// with them (`toolWire.ts` handles it on the way out). Dropped when the conversation is rebuilt,
	// that turn could not be retried or reopened at all - the wire had it and the replay did not.
	test('the reasoning that went with a turn\'s calls is replayed with them', () => {
		const done: ToolTurn = {
			id: 'call_1', server: 's', serverName: 'files', name: 'files__read', tool: 'read',
			input: {}, inputText: '{}', state: 'done', output: 'x', shown: 'x',
		};
		const replayed = historyFrom([
			{ role: 'user', text: 'read it' },
			{ role: 'assistant', text: 'Reading.', calls: [done], reasoning: 'I should read the file.' },
		]);

		assert.deepStrictEqual(
			replayed.map(one => [one.role, one.reasoning ?? null]),
			[['user', null], ['assistant', 'I should read the file.'], ['tool', null]]);
	});

suite('Nexus AI - what a conversation is worth writing down', () => {

	function call(over: Partial<ToolTurn> = {}): ToolTurn {
		return {
			id: 'call_1', server: 's', serverName: 'files', name: 'files__read', tool: 'read',
			input: {}, inputText: '{}', state: 'done', ...over,
		};
	}

	// `output` is the whole of what a tool said and a server chooses its size. Kept as it was, one
	// search answering with megabytes goes into workspaceState and is re-serialised on every turn
	// after it, for thirty conversations. The card is told how much went, so it can still say so.
	test('a tool that said far too much is written down shorter, and says how much shorter', () => {
		const huge = 'x'.repeat(REMEMBERED_OUTPUT + 500);
		const kept = rememberable(call({ output: huge, droppedChars: 40 }));

		assert.deepStrictEqual({
			length: kept.output?.length,
			dropped: kept.droppedChars,
		}, {
			length: REMEMBERED_OUTPUT,
			dropped: 540,
		});
	});

	test('what fits is written down as it is', () => {
		const kept = rememberable(call({ output: 'short', droppedChars: undefined }));
		assert.deepStrictEqual([kept.output, kept.droppedChars], ['short', undefined]);
	});

	// A card waiting on the reader is waiting on a resolver that dies with the process. Drawn again
	// from disk it is three live buttons whose click reaches nothing - the same failure the state
	// field itself was made required to prevent.
	test('a call still waiting is written down as the stale thing it has become', () => {
		assert.deepStrictEqual(
			(['awaiting', 'running', 'done', 'failed', 'denied', 'cancelled', 'stale'] as const)
				.map(state => rememberable(call({ state })).state),
			['stale', 'stale', 'done', 'failed', 'denied', 'cancelled', 'stale']);
	});
});

suite('Nexus AI - the pictures a conversation still carries', () => {

	const shot = { mediaType: 'image/png' as const, data: 'QUJD' };
	const other = { mediaType: 'image/jpeg' as const, data: 'WFla' };
	const held = new Map<string, ChatImage>([['one', shot], ['two', other]]);
	const ref = (id: string, name: string) => ({ id, mediaType: 'image/png' as const, name, bytes: 3 });

	test('a question is replayed with the bytes for the pictures it carried', () => {
		assert.deepStrictEqual(
			historyFrom([{ role: 'user', text: 'what is wrong here?', images: [ref('one', 'a.png'), ref('two', 'b.png')] }], held),
			[{ role: 'user', content: 'what is wrong here?', images: [shot, other] }]);
	});

	// The bytes are gone - swept, or a write that failed. Said, never silently dropped: a model
	// asked a follow-up about "the error in the screenshot", with no screenshot and nothing saying
	// there was meant to be one, answers about an error it has invented.
	test('a picture whose copy is gone is said, and never merely left out', () => {
		assert.deepStrictEqual({
			all: historyFrom([{ role: 'user', text: 'look', images: [ref('gone', 'a.png')] }], held),
			// One found and one lost: the survivor still goes, and the loss is still named.
			partial: historyFrom([{ role: 'user', text: 'look', images: [ref('one', 'a.png'), ref('gone', 'b.png')] }], held),
			// Never "1 images".
			two: historyFrom([{ role: 'user', text: 'look', images: [ref('gone', 'a.png'), ref('away', 'b.png')] }], held)[0].content,
		}, {
			all: [{ role: 'user', content: 'look\n\n[An image attached to this message is no longer available.]' }],
			partial: [{ role: 'user', content: 'look\n\n[An image attached to this message is no longer available.]', images: [shot] }],
			two: 'look\n\n[2 images attached to this message are no longer available.]',
		});
	});

	// A key present and undefined is not the same as no key: on the OpenAI wire it is the
	// difference between a plain string and an array of content parts, and some gateways on that
	// wire reject the array outright.
	test('a question with no pictures carries no images key at all', () => {
		const out = historyFrom([{ role: 'user', text: 'plain' }], held);

		assert.deepStrictEqual({
			carries: Object.prototype.hasOwnProperty.call(out[0], 'images'),
			// And with no map passed at all, which is every caller that has never seen a picture.
			without: historyFrom([{ role: 'user', text: 'plain' }]),
		}, {
			carries: false,
			without: [{ role: 'user', content: 'plain' }],
		});
	});
});
