/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { codexAgentArgs, CodexAgentReader, codexFailureOf, CodexItem, codexItemOk, codexListed, codexStderrFailure, codexStepLabel, threadGone, turnUsage, unwrapShell } from '../codexAgent';
import { runsTaskItself, taskRefused } from '../cloud';

/** Feeds lines of `codex exec --json` to a reader and writes down everything it passed on, in order. */
function read(lines: readonly unknown[]) {
	const said: string[] = [];
	const reader = new CodexAgentReader({
		text: text => said.push(`text ${text}`),
		started: item => said.push(`started ${item.id} ${item.type}`),
		ended: item => said.push(`ended ${item.id} ${item.type} ${codexItemOk(item)}`),
	});
	for (const line of lines) {
		reader.line(typeof line === 'string' ? line : JSON.stringify(line));
	}
	return { said, thread: reader.thread, failure: reader.failure, stats: reader.stats };
}

const ROOT = '/work/wt';

/** What codex-cli 0.163.0 printed fixing a one-line bug, trimmed to what is read and its paths shortened. */
const FIXING = [
	{ type: 'thread.started', thread_id: '01a15f03-8593-78b2-b532-8dd7bd83f056' },
	{ type: 'turn.started' },
	{ type: 'item.completed', item: { id: 'item_0', type: 'error', message: 'Model metadata for `gpt-5.6-sol` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.' } },
	{ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'I’ll inspect `calc.py` and fix it.' } },
	{ type: 'item.started', item: { id: 'item_2', type: 'command_execution', command: '/bin/zsh -lc "python3 -c \'import calc; print(calc.add(2,3))\'"', aggregated_output: '', exit_code: null, status: 'in_progress' } },
	{ type: 'item.completed', item: { id: 'item_2', type: 'command_execution', command: '/bin/zsh -lc "python3 -c \'import calc; print(calc.add(2,3))\'"', aggregated_output: '-1\n', exit_code: 0, status: 'completed' } },
	{ type: 'item.started', item: { id: 'item_3', type: 'file_change', changes: [{ path: `${ROOT}/calc.py`, kind: 'update' }], status: 'in_progress' } },
	{ type: 'item.completed', item: { id: 'item_3', type: 'file_change', changes: [{ path: `${ROOT}/calc.py`, kind: 'update' }], status: 'completed' } },
	{ type: 'item.started', item: { id: 'item_4', type: 'command_execution', command: '/bin/zsh -lc \'curl -L --fail https://example.com\'', aggregated_output: '', exit_code: null, status: 'in_progress' } },
	{ type: 'item.completed', item: { id: 'item_4', type: 'command_execution', command: '/bin/zsh -lc \'curl -L --fail https://example.com\'', aggregated_output: 'curl: (6) Could not resolve host: example.com\n', exit_code: 6, status: 'failed' } },
	{ type: 'item.completed', item: { id: 'item_5', type: 'agent_message', text: 'Fixed `calc.py`: `add(2, 3)` now returns `5`.' } },
	{ type: 'turn.completed', usage: { input_tokens: 251551, cached_input_tokens: 224512, cache_write_input_tokens: 0, output_tokens: 3694, reasoning_output_tokens: 1652 } },
];

/** What it printed where the sign-in was refused the model. */
const REFUSED = '{"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The \'gpt-5.6-sol\' model is not supported when using Codex with a ChatGPT account."}}';

suite('Nexus AI - a background task on Codex', () => {

	test('Claude Code and Codex run a task themselves; Gemini CLI cannot run one', () => {
		assert.deepStrictEqual(['claude-cli/haiku', 'codex-cli/gpt-5.6-luna', 'gemini-cli/pro', 'qwen2.5-coder:7b', 'anthropic/claude-opus-5'].map(one => [runsTaskItself(one), taskRefused(one)]), [
			[true, false], [true, false], [false, true], [false, false], [false, false],
		]);
	});

	// The sandbox is said on every run, resumed ones too, since `exec resume` takes no `--sandbox`.
	test('every run is fenced in the same words, new or resumed, and read-only where the agent is', () => {
		// Every way off the machine Codex has besides a command is turned off, and the reader's own config
		// (their MCP servers among it) is not read.
		const START = [
			'exec', '--json', '--ignore-user-config',
			'--disable', 'apps', '--disable', 'plugins', '--disable', 'browser_use', '--disable', 'browser_use_external', '--disable', 'computer_use', '--disable', 'in_app_browser',
			'--model', 'gpt-5.6-luna',
			'-c', 'sandbox_mode=workspace-write', '-c', 'sandbox_workspace_write.network_access=false', '-c', 'web_search=disabled', '-c', 'approval_policy=never',
		];
		assert.deepStrictEqual({
			fresh: codexAgentArgs({ model: 'gpt-5.6-luna', readOnly: false }),
			resumed: codexAgentArgs({ model: 'gpt-5.6-luna', thread: 't1', readOnly: false }),
			reading: codexAgentArgs({ model: 'gpt-5.6-luna', readOnly: true }).filter(word => word.startsWith('sandbox_mode')),
			trusted: codexAgentArgs({ model: 'gpt-5.6-luna', readOnly: false, trustRoot: '/work/repo' }).slice(-3, -1),
			// A literal string cannot hold a quote of its own kind, so that one is left to Codex.
			quoted: codexAgentArgs({ model: 'gpt-5.6-luna', readOnly: false, trustRoot: '/work/o\'brien' }).some(word => word.startsWith('projects=')),
		}, {
			fresh: [...START, '-'],
			resumed: ['exec', 'resume', ...START.slice(1), 't1', '-'],
			reading: ['sandbox_mode=read-only'],
			trusted: ['-c', 'projects={\'/work/repo\'={trust_level=\'trusted\'}}'],
			quoted: false,
		});
		// Nothing cmd.exe would act on, so the npm shim can be started through it on Windows.
		assert.ok(codexAgentArgs({ model: 'm', thread: 't', readOnly: false, trustRoot: 'C:\\work\\repo' }).every(word => !/["%^&|<>!]/.test(word)));
	});

	test('a run is read into its actions, its words, its thread and its tokens; warnings filed as items are not actions', () => {
		assert.deepStrictEqual(read(FIXING), {
			said: [
				'text I’ll inspect `calc.py` and fix it.',
				'started item_2 command_execution',
				'ended item_2 command_execution true',
				'started item_3 file_change',
				'ended item_3 file_change true',
				'started item_4 command_execution',
				'ended item_4 command_execution false',
				'text Fixed `calc.py`: `add(2, 3)` now returns `5`.',
			],
			thread: '01a15f03-8593-78b2-b532-8dd7bd83f056',
			failure: '',
			stats: { promptTokens: 251551, replyTokens: 3694, cachedPromptTokens: 224512, requests: 0, counted: 1 },
		});
	});

	test('a refused request is said in the service\'s own sentence, not as its JSON', () => {
		const refused = read([
			{ type: 'thread.started', thread_id: 't' },
			{ type: 'error', message: REFUSED },
			{ type: 'turn.failed', error: { message: REFUSED } },
		]);
		assert.deepStrictEqual([refused.failure, codexFailureOf('plain words')], [
			'The \'gpt-5.6-sol\' model is not supported when using Codex with a ChatGPT account.',
			'plain words',
		]);
	});

	// "Reconnecting... 1/5" is printed as an error and the turn goes on; only a turn that never
	// completed failed.
	test('an error a retry got past is not the turn\'s failure, and one that never completed is', () => {
		const retried = { type: 'error', message: 'Reconnecting... 1/5 (stream disconnected before completion)' };
		assert.deepStrictEqual([
			read([{ type: 'thread.started', thread_id: 't' }, retried, { type: 'item.completed', item: { id: 'a', type: 'agent_message', text: 'All done.' } }, { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }]).failure,
			read([{ type: 'thread.started', thread_id: 't' }, retried]).failure,
		], ['', 'Reconnecting... 1/5 (stream disconnected before completion)']);
	});

	// `turn.completed` carries the thread's total, so a resumed turn's own is that less the turns before.
	test('a resumed turn counts its own tokens, not the thread\'s', () => {
		const first = { promptTokens: 18354, cachedPromptTokens: 18176, replyTokens: 5, requests: 0, counted: 1 };
		assert.deepStrictEqual([
			turnUsage({ promptTokens: 36725, cachedPromptTokens: 36352, replyTokens: 10, requests: 0, counted: 1 }, first),
			turnUsage(first, undefined),
			turnUsage(undefined, first),
			turnUsage({ promptTokens: 5, requests: 0 }, { promptTokens: 9, replyTokens: 3 }),
		], [
			{ promptTokens: 18371, cachedPromptTokens: 18176, replyTokens: 5, requests: 0, counted: 1 },
			first,
			undefined,
			{ promptTokens: 0, requests: 0 },
		]);
	});

	test('what fails before any event is read off stderr, past the noise Codex writes there', () => {
		const gone = 'Error: thread/resume: thread/resume failed: no rollout found for thread id 01a15f05-0000 (code -32600)\n';
		assert.deepStrictEqual({
			said: codexStderrFailure(['Reading additional input from stdin...\n', '2026-10-21T15:08:18Z ERROR rmcp::transport::worker: worker quit\n', gone]),
			tail: codexStderrFailure(['one\n', 'two\n']),
			gone: [threadGone(codexStderrFailure([gone])), threadGone('Codex stopped (exit 1).'), threadGone(undefined)],
		}, {
			said: 'thread/resume: thread/resume failed: no rollout found for thread id 01a15f05-0000 (code -32600)',
			tail: 'one two',
			gone: [true, false, false],
		});
	});

	test('the trail names each action as the panel names Claude Code\'s, the shell around a command taken off', () => {
		const item = (more: Partial<CodexItem>): CodexItem => ({ id: 'i', type: 'command_execution', ...more });
		assert.deepStrictEqual([
			codexStepLabel(item({ command: '/bin/zsh -lc "git status --short"' }), ROOT, false),
			codexStepLabel(item({ command: '/bin/zsh -lc "python3 -c \\"print(1)\\""' }), ROOT, true),
			codexStepLabel(item({ command: 'bash -lc \'npm test\'' }), ROOT, true),
			codexStepLabel(item({ command: 'npm test' }), ROOT, true),
			codexStepLabel(item({ type: 'file_change', changes: [{ path: `${ROOT}/src/a.ts`, kind: 'update' }, { path: `${ROOT}/b.ts`, kind: 'add' }] }), ROOT, true),
			codexStepLabel(item({ type: 'file_change', changes: [{ path: `${ROOT}/note.txt`, kind: 'add' }] }), ROOT, false),
			codexStepLabel(item({ type: 'file_change', changes: [{ path: `${ROOT}/old.ts`, kind: 'delete' }] }), ROOT, true),
			codexStepLabel(item({ type: 'web_search', query: 'vitest config' }), ROOT, true),
			codexStepLabel(item({ type: 'mcp_tool_call', server: 'github', tool: 'search' }), ROOT, false),
			codexStepLabel(item({ type: 'todo_list' }), ROOT, true),
			codexStepLabel(item({ type: 'something_new' }), ROOT, true),
			codexStepLabel(item({ type: 'file_change', changes: [] }), ROOT, true),
		], [
			'Running `git status --short`',
			'Ran `python3 -c "print(1)"`',
			'Ran `npm test`',
			'Ran `npm test`',
			'Changed src/a.ts, b.ts',
			'Creating note.txt',
			'Deleted old.ts',
			'Searched the web for vitest config',
			'Using github.search',
			'Updated its plan',
			'Used something new',
			'Changed files',
		]);
		assert.deepStrictEqual([unwrapShell('/bin/zsh -lc \'echo "a"\''), unwrapShell('ls -la')], ['echo "a"', 'ls -la']);
	});

	test('an action went wrong where its status says so or a command did not exit 0', () => {
		const item = (more: Partial<CodexItem>): CodexItem => ({ id: 'i', type: 'command_execution', ...more });
		assert.deepStrictEqual([
			codexItemOk(item({ exit_code: 0, status: 'completed' })),
			codexItemOk(item({ exit_code: 1, status: 'completed' })),
			codexItemOk(item({ exit_code: null, status: 'failed' })),
			codexItemOk(item({ type: 'file_change', status: 'completed' })),
			codexItemOk(item({ type: 'file_change', status: 'declined' })),
		], [true, false, false, true, false]);
	});

	test('the models are the ones Codex lists for this sign-in, in its order, the hidden ones left out', () => {
		const table = JSON.stringify({
			fetched_at: '2026-10-21T15:10:29Z',
			models: [
				{ slug: 'gpt-reserve', visibility: 'hide', priority: 4 },
				{ slug: 'gpt-6-luna', visibility: 'list', priority: 5 },
				{ slug: 'gpt-5.6-terra', visibility: 'list', priority: 8 },
				{ slug: 'gpt-5.6-luna', visibility: 'list', priority: 9 },
				{ slug: 'codex-auto-review', visibility: 'hide', priority: 43 },
			],
		});
		assert.deepStrictEqual([codexListed(table), codexListed('not json'), codexListed('{}'), codexListed('null'), codexListed(JSON.stringify({ models: [{ slug: 'b' }, null, { slug: 'a' }, { slug: '' }] }))], [
			['gpt-6-luna', 'gpt-5.6-terra', 'gpt-5.6-luna'],
			[],
			[],
			[],
			// One bad entry does not cost the good ones.
			['b', 'a'],
		]);
	});
});
