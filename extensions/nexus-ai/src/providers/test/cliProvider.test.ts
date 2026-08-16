/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { argsFor, CliOutcome, CliProvider, promptFrom, RunCommand } from '../cliProvider';
import { CloudWire } from '../../pure/cloud';

/** A command that prints the lines it was given and exits with the code it was given. */
function printing(lines: readonly string[], code = 0, stderr: readonly string[] = []): { run: RunCommand; seen: { args: string[]; stdin: string } } {
	const seen = { args: [] as string[], stdin: '' };
	const run: RunCommand = async (_command, args, stdin, _signal, onLine) => {
		seen.args = [...args];
		seen.stdin = stdin;
		for (const line of lines) {
			onLine({ stream: 'out', line });
		}
		for (const line of stderr) {
			onLine({ stream: 'err', line });
		}
		return { code } satisfies CliOutcome;
	};
	return { run, seen };
}

function provider(wire: CloudWire, run: RunCommand): CliProvider {
	return new CliProvider(wire, 'The Tool', wire, 'tool', run);
}

async function answer(wire: CloudWire, lines: readonly string[], code = 0, stderr: readonly string[] = []): Promise<string> {
	const { run } = printing(lines, code, stderr);
	let said = '';
	await provider(wire, run).chat('m', [{ role: 'user', content: 'hi' }], token => { said += token; }, new AbortController().signal);
	return said;
}

/** The events claude 2.1.224 actually prints for a one-word answer, trimmed to what is read. */
const CLAUDE_ANSWERING = [
	'{"type":"rate_limit_event","rate_limit_info":{"status":"allowed_warning"}}',
	'{"type":"system","subtype":"init"}',
	'{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"The user wants"}}}',
	'{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"PO"}}}',
	'{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"NG"}}}',
	'{"type":"assistant","message":{"content":[{"type":"text","text":"PONG"}]}}',
	'{"type":"result","subtype":"success","is_error":false,"result":"PONG"}',
];

suite('Nexus AI - answering through a vendor\'s own command', () => {

	// Measured against claude 2.1.224: the same words arrive as deltas, then as the finished
	// message, then again in the result. Passing all three on is the answer printed three times.
	test('an answer that arrives three times over is shown once', async () => {
		assert.deepStrictEqual(await answer('claudeCli', CLAUDE_ANSWERING), 'PONG');
	});

	// Thinking is on the same stream and is not the answer. Drawn as one, it reads as the model
	// muttering the question back before answering it.
	test('thinking is not passed on as though it were the answer', async () => {
		const said = await answer('claudeCli', CLAUDE_ANSWERING);

		assert.deepStrictEqual({ hasThinking: said.includes('The user wants'), said }, { hasThinking: false, said: 'PONG' });
	});

	// The same events without the partial-message deltas, which is what an older build prints.
	test('with no deltas to be had, the finished message is the answer', async () => {
		assert.deepStrictEqual(await answer('claudeCli', [
			'{"type":"system","subtype":"init"}',
			'{"type":"assistant","message":{"content":[{"type":"text","text":"PONG"}]}}',
			'{"type":"result","subtype":"success","is_error":false,"result":"PONG"}',
		]), 'PONG');
	});

	// The one measured against a real failure: `claude --model no-such-model` exits 1, writes
	// NOTHING to stderr, and puts its complaint in a result envelope on stdout. Reading only stderr
	// turns that into "exited 1 without saying why", which is the reader's whole dead end.
	test('a failure is reported in the tool\'s own words, even with stderr empty', async () => {
		const { run } = printing([
			'{"type":"assistant","message":{"content":[{"type":"text","text":"There is an issue with the selected model (no-such-model)."}]}}',
			'{"type":"result","subtype":"success","is_error":true,"result":"There is an issue with the selected model (no-such-model)."}',
		], 1);

		let said = '';
		const failure = await provider('claudeCli', run)
			.chat('no-such-model', [{ role: 'user', content: 'hi' }], token => { said += token; }, new AbortController().signal)
			.then(() => '', error => (error as Error).message);

		assert.deepStrictEqual({ failure, said }, {
			failure: 'There is an issue with the selected model (no-such-model).',
			// And it is not also shown as though it were an answer.
			said: '',
		});
	});

	test('where the tool does say something on stderr, that is what is reported', async () => {
		const { run } = printing([], 1, ['', 'Not signed in. Run /login first.']);

		const failure = await provider('claudeCli', run)
			.chat('m', [{ role: 'user', content: 'hi' }], () => { }, new AbortController().signal)
			.then(() => '', error => (error as Error).message);

		assert.deepStrictEqual(failure, 'Not signed in. Run /login first.');
	});

	test('a tool that could not be started says so, rather than looking like an empty answer', async () => {
		const run: RunCommand = async () => ({ code: null, failed: 'spawn ENOENT' });

		const failure = await provider('claudeCli', run)
			.chat('m', [{ role: 'user', content: 'hi' }], () => { }, new AbortController().signal)
			.then(() => '', error => (error as Error).message);

		assert.deepStrictEqual(failure, 'tool could not be started — spawn ENOENT. Is it installed and on PATH?');
	});

	// A tool that changed its JSON is a tool that still prints words, and words are still an answer.
	test('output that is not the expected JSON at all is still read as the answer', async () => {
		assert.deepStrictEqual(await answer('geminiCli', ['first line', 'second line']), 'first line\nsecond line');
	});

	test('Codex is read in either of the vocabularies it has printed', async () => {
		assert.deepStrictEqual({
			deltas: await answer('codexCli', [
				'{"msg":{"type":"agent_message_delta","delta":"PO"}}',
				'{"msg":{"type":"agent_message_delta","delta":"NG"}}',
				'{"type":"item.completed","item":{"type":"agent_message","text":"PONG"}}',
			]),
			whole: await answer('codexCli', ['{"type":"item.completed","item":{"type":"agent_message","text":"PONG"}}']),
		}, { deltas: 'PONG', whole: 'PONG' });
	});

	// A question with a file attached runs to tens of kilobytes, and every platform's command line
	// is shorter than that - very much shorter on Windows.
	test('the prompt goes on stdin and never into an argument', async () => {
		const { run, seen } = printing(CLAUDE_ANSWERING);
		const long = 'x'.repeat(40000);

		await provider('claudeCli', run).chat('sonnet', [
			{ role: 'system', content: 'Be brief.' },
			{ role: 'user', content: 'first question' },
			{ role: 'assistant', content: 'first answer' },
			{ role: 'user', content: long },
		], () => { }, new AbortController().signal);

		assert.deepStrictEqual({
			inArguments: seen.args.some(one => one.length > 200),
			modelPassed: seen.args.includes('sonnet'),
			stdinCarriesTheQuestion: seen.stdin.endsWith(long),
			stdinCarriesWhatWasSaidBefore: seen.stdin.includes('Question: first question') && seen.stdin.includes('Answer: first answer'),
			stdinCarriesTheSystemPrompt: seen.stdin.startsWith('Be brief.'),
		}, {
			inArguments: false,
			modelPassed: true,
			stdinCarriesTheQuestion: true,
			stdinCarriesWhatWasSaidBefore: true,
			stdinCarriesTheSystemPrompt: true,
		});
	});

	// These are coding agents. The panel's modes decide what becomes of a proposed change, and a
	// tool quietly editing the workspace underneath that decision makes the modes mean nothing.
	test('every command is asked in a mode that cannot write to the workspace', () => {
		assert.deepStrictEqual({
			claude: argsFor('claudeCli', 'sonnet').join(' '),
			codex: argsFor('codexCli', 'gpt-5.1-codex').join(' '),
		}, {
			claude: '-p --output-format stream-json --include-partial-messages --verbose --permission-mode plan --model sonnet',
			codex: 'exec --json --sandbox read-only --skip-git-repo-check --model gpt-5.1-codex -',
		});
	});

	test('a JSON answer is asked for in the prompt, since there is no field for it', () => {
		const asked = promptFrom([{ role: 'user', content: 'which files' }], { json: { type: 'object' } }).stdin;

		assert.deepStrictEqual({
			saysJsonOnly: asked.includes('no code fence around it'),
			carriesTheSchema: asked.includes('{"type":"object"}'),
			endsWithTheQuestion: asked.endsWith('which files'),
		}, { saysJsonOnly: true, carriesTheSchema: true, endsWithTheQuestion: true });
	});

	test('a tool that is not on PATH is reported as absent rather than as broken', async () => {
		const missing: RunCommand = async () => ({ code: null, failed: 'spawn ENOENT' });
		const present: RunCommand = async (_c, _a, _s, _sig, onLine) => {
			onLine({ stream: 'out', line: '2.1.224 (Claude Code)' });
			return { code: 0 };
		};

		assert.deepStrictEqual({
			missing: await provider('claudeCli', missing).status(),
			present: await provider('claudeCli', present).status(),
		}, {
			missing: { available: false, baseUrl: 'tool', error: 'tool is not on PATH — spawn ENOENT' },
			present: { available: true, baseUrl: 'tool', version: '2.1.224 (Claude Code)' },
		});
	});
});
