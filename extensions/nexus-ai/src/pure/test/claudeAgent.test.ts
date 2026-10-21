/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { approvalConfig, approvalReply, claudeAgentArgs, claudeAgentEnv, ClaudeAgentReader, claudeStepLabel, fileChangedBy, sessionGone } from '../claudeAgent';
import { agentInTerminal, drivesAgentHere } from '../cloud';

/** Feeds lines of stream-json to a reader and writes down everything it passed on, in order. */
function read(lines: readonly unknown[]) {
	const said: string[] = [];
	const reader = new ClaudeAgentReader({
		text: delta => said.push(`text ${delta}`),
		thought: delta => said.push(`thought ${delta}`),
		started: use => said.push(`started ${use.id} ${use.name} ${JSON.stringify(use.input)}`),
		ended: (id, ok, output) => said.push(`ended ${id} ${ok} ${output}`),
	});
	for (const line of lines) {
		reader.line(typeof line === 'string' ? line : JSON.stringify(line));
	}
	return { said, session: reader.session, failure: reader.failure, stats: reader.stats };
}

const delta = (text: string) => ({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
const start = { type: 'stream_event', event: { type: 'message_start' } };

suite('Nexus AI - Agent mode on Claude Code, in the panel', () => {

	// Only Claude Code says which actions need leave, so it alone is run where the panel cannot see
	// the screen; Codex and Gemini CLI still go to a terminal.
	test('Claude Code is answered here, the other CLIs in a terminal', () => {
		assert.deepStrictEqual({
			claude: [drivesAgentHere('claude-cli/haiku'), agentInTerminal('claude-cli/haiku')],
			codex: [drivesAgentHere('codex-cli/gpt-5.5'), agentInTerminal('codex-cli/gpt-5.5')],
			gemini: [drivesAgentHere('gemini-cli/pro'), agentInTerminal('gemini-cli/pro')],
			keyed: [drivesAgentHere('anthropic/claude-opus-5'), agentInTerminal('anthropic/claude-opus-5')],
			local: [drivesAgentHere('qwen2.5-coder:7b'), agentInTerminal('qwen2.5-coder:7b')],
		}, { claude: [true, false], codex: [false, true], gemini: [false, true], keyed: [false, false], local: [false, false] });
	});

	// Headless, streamed, asking through the panel's approval tool, and in the mode that asks: a
	// reader whose own settings say `auto` would otherwise never see a card, and nothing would be kept.
	test('it is run headless, asking the panel, on the session of its conversation', () => {
		assert.deepStrictEqual({
			first: claudeAgentArgs({ model: 'haiku', session: 's-1', resume: false, mcpConfig: '/tmp/c.json' }),
			next: claudeAgentArgs({ model: 'opus[1m]', session: 's-1', resume: true, mcpConfig: '/tmp/c.json' }).slice(-5),
			config: JSON.parse(approvalConfig(4123, 'tok')),
		}, {
			first: ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages', '--verbose', '--permission-mode', 'default', '--mcp-config', '/tmp/c.json', '--permission-prompt-tool', 'mcp__nexus__approve', '--model', 'haiku', '--session-id', 's-1'],
			next: ['--model', 'opus[1m]', '--resume', 's-1', '--fork-session'],
			config: { mcpServers: { nexus: { type: 'http', url: 'http://127.0.0.1:4123/mcp', headers: { Authorization: 'Bearer tok' } } } },
		});
	});

	// Another session's markers would make this run its child, whose transcript is not saved and so
	// cannot be resumed; and a card the reader thinks about for more than a minute must not time out.
	test('it runs without another session\'s markers, and waits as long as the reader does', () => {
		assert.deepStrictEqual(claudeAgentEnv({ PATH: '/bin', CLAUDECODE: '1', CLAUDE_CODE_CHILD_SESSION: '1', CLAUDE_CODE_SESSION_ID: 'x', CLAUDE_CODE_USE_BEDROCK: '1', GONE: undefined }), {
			PATH: '/bin', CLAUDE_CODE_USE_BEDROCK: '1', MCP_TOOL_TIMEOUT: '86400000',
		});
	});

	// What the approval tool answers, in the shape Claude Code reads (measured on 2.1.306).
	test('an answer to the approval tool allows with the input unchanged, or denies with a reason', () => {
		assert.deepStrictEqual({
			allow: JSON.parse(approvalReply(true, { command: 'npm test' })),
			deny: JSON.parse(approvalReply(false, { command: 'rm -rf /' })).behavior,
		}, { allow: { behavior: 'allow', updatedInput: { command: 'npm test' } }, deny: 'deny' });
	});

	// A run is words, a tool, more words: the words stream as they come, a later message is set off
	// by a blank line, each tool is started and ended by id, and the envelope gives the session and
	// the counts. Lines that are not JSON, and partial-message noise, are passed over.
	test('a run is read as words, steps and an ending', () => {
		const run = read([
			'Warning: no stdin data received in 3s',
			{ type: 'system', subtype: 'init', session_id: 'abc' },
			start, delta('Let me '), delta('look.'),
			{ type: 'assistant', message: { content: [{ type: 'text', text: 'Let me look.' }, { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/w/a.ts' } }] } },
			{ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'export const a = 1;' }] }] } },
			start, { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hm' } } }, delta('Done.'),
			{ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', is_error: true, content: 'The reader declined this.' }] } },
			{ type: 'result', subtype: 'success', is_error: false, session_id: 'abc', usage: { input_tokens: 3, output_tokens: 7, cache_read_input_tokens: 10 }, total_cost_usd: 0.01 },
		]);
		assert.deepStrictEqual(run, {
			said: [
				'text Let me ', 'text look.',
				'started t1 Read {"file_path":"/w/a.ts"}',
				'ended t1 true export const a = 1;',
				'thought hm', 'text \n\nDone.',
				'ended t2 false The reader declined this.',
			],
			session: 'abc',
			failure: '',
			stats: { promptTokens: 13, replyTokens: 7, cachedPromptTokens: 10, costUsd: 0.01, costBasis: 'list' },
		});
	});

	// A failed run says so in the envelope, never on stderr.
	test('a failed run is a failure, with what the tool said', () => {
		assert.deepStrictEqual({
			said: read([{ type: 'result', is_error: true, result: 'No conversation found with session ID: x' }]).failure,
			silent: read([{ type: 'result', is_error: true }]).failure,
			// A missing session is said outside the JSON, and the envelope says nothing: measured.
			gone: read([{ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: '9999', errors: ['No conversation found with session ID: 9999'] }]).failure,
			plain: read(['Something went wrong', { type: 'result', is_error: true }]).failure,
			goneSeen: [sessionGone('No conversation found with session ID: 9999'), sessionGone('rate limited'), sessionGone(undefined)],
		}, {
			said: 'No conversation found with session ID: x',
			silent: 'Claude Code stopped without saying why.',
			gone: 'No conversation found with session ID: 9999',
			plain: 'Something went wrong',
			goneSeen: [true, false, false],
		});
	});

	// The trail says what each tool did in the words the panel's own agent uses, relative to the
	// workspace, and names the file a write is about to change - which is what is kept before it.
	test('each tool is a step in the panel\'s words, and a write names its file', () => {
		const root = '/w';
		assert.deepStrictEqual({
			read: claudeStepLabel({ name: 'Read', input: { file_path: '/w/src/a.ts' } }, root, true),
			editing: claudeStepLabel({ name: 'Edit', input: { file_path: '/w/src/a.ts' } }, root, false),
			outside: claudeStepLabel({ name: 'Write', input: { file_path: '/etc/hosts' } }, root, true),
			ran: claudeStepLabel({ name: 'Bash', input: { command: 'npm test\nmore' } }, root, true),
			other: claudeStepLabel({ name: 'mcp__x__y', input: {} }, root, false),
			delegated: claudeStepLabel({ name: 'mcp__nexus__delegate_task', input: { agent: 'reviewer', task: 'look' } }, root, true),
			windows: claudeStepLabel({ name: 'Read', input: { file_path: 'C:\\Proj\\src\\a.ts' } }, 'c:\\proj', true),
			writes: [fileChangedBy({ name: 'Edit', input: { file_path: '/w/a' } }), fileChangedBy({ name: 'NotebookEdit', input: { notebook_path: '/w/n.ipynb' } }), fileChangedBy({ name: 'Read', input: { file_path: '/w/a' } })],
		}, {
			read: 'Read src/a.ts',
			editing: 'Changing src/a.ts',
			outside: 'Changed /etc/hosts',
			ran: 'Ran `npm test`',
			other: 'Using mcp__x__y',
			delegated: 'Handed work to reviewer',
			windows: 'Read src/a.ts',
			writes: ['/w/a', '/w/n.ipynb', undefined],
		});
	});
});
