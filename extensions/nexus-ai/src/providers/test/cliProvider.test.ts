/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { argsFor, claudeInput, CliOutcome, CliProvider, promptFrom, RunCommand } from '../cliProvider';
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
	// Measured against claude 2.1.263 and codex in `exec --json`, against the issue's own premise
	// that neither reports anything in one-shot mode. Both do, and reading it is the difference
	// between a connected subscription showing a real token count and showing nothing at all.
	test('Claude Code counts its own tokens, cache included, and says what its dollar figure means', async () => {
		const { run } = printing([
			'{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hi!"}}}',
			'{"type":"result","subtype":"success","is_error":false,"result":"Hi!","total_cost_usd":0.0397565,'
			+ '"usage":{"input_tokens":9,"cache_creation_input_tokens":17319,"cache_read_input_tokens":13615,"output_tokens":557},'
			+ '"modelUsage":{"claude-haiku-4-5":{"costBasis":"list"}}}',
		]);
		const stats = await provider('claudeCli', run).chat('haiku', [{ role: 'user', content: 'hi' }], () => { }, new AbortController().signal);
		assert.deepStrictEqual(
			[stats.promptTokens, stats.cacheWriteTokens, stats.cachedPromptTokens, stats.replyTokens, stats.costUsd, stats.costBasis, stats.counted],
			[9 + 17319 + 13615, 17319, 13615, 557, 0.0397565, 'list', 1]);
	});

	// The whole reason the basis is carried rather than the number alone: on a Max or Pro plan that
	// figure is arithmetic about list prices, not money anybody was charged, and a panel that draws
	// it as spend is telling somebody they paid twice.
	test('a dollar figure the tool called a list price is carried as one', async () => {
		const { run } = printing(['{"type":"result","result":"ok","total_cost_usd":1,"usage":{"input_tokens":1,"output_tokens":1}}']);
		const stats = await provider('claudeCli', run).chat('m', [{ role: 'user', content: 'hi' }], () => { }, new AbortController().signal);
		assert.strictEqual(stats.costBasis, 'list');
	});

	test('Codex counts tokens and publishes no price, so it reports one and not the other', async () => {
		const { run } = printing([
			'{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"Hi!"}}',
			'{"type":"turn.completed","usage":{"input_tokens":18489,"cached_input_tokens":11264,"cache_write_input_tokens":0,"output_tokens":6}}',
		]);
		const stats = await provider('codexCli', run).chat('gpt-5.5', [{ role: 'user', content: 'hi' }], () => { }, new AbortController().signal);
		assert.deepStrictEqual(
			[stats.promptTokens, stats.cachedPromptTokens, stats.replyTokens, stats.costUsd, stats.counted],
			[18489, 11264, 6, undefined, 1]);
	});

	test('a run that printed several turns is the sum of them, not the last of them', async () => {
		const { run } = printing([
			'{"type":"turn.completed","usage":{"input_tokens":100,"output_tokens":10}}',
			'{"type":"item.completed","item":{"id":"i","type":"agent_message","text":"Hi!"}}',
			'{"type":"turn.completed","usage":{"input_tokens":300,"output_tokens":20}}',
		]);
		const stats = await provider('codexCli', run).chat('m', [{ role: 'user', content: 'hi' }], () => { }, new AbortController().signal);
		assert.deepStrictEqual([stats.promptTokens, stats.replyTokens], [400, 30]);
	});

	// Gemini CLI prints prose. There is nothing to count, and the panel has to say that rather than
	// draw a zero - which is the one thing this whole feature exists to avoid.
	test('a tool that reports nothing reports nothing, never zero', async () => {
		const { run } = printing(['Hi!']);
		const stats = await provider('geminiCli', run).chat('pro', [{ role: 'user', content: 'hi' }], () => { }, new AbortController().signal);
		assert.deepStrictEqual([stats.promptTokens, stats.replyTokens, stats.counted, stats.requests], [undefined, undefined, 0, 1]);
	});

	test('the prompt goes on stdin and never into an argument', async () => {
		const { run, seen } = printing(CLAUDE_ANSWERING);
		const long = 'x'.repeat(40000);

		await provider('claudeCli', run).chat('sonnet', [
			{ role: 'system', content: 'Be brief.' },
			{ role: 'user', content: 'first question' },
			{ role: 'assistant', content: 'first answer' },
			{ role: 'user', content: long },
		], () => { }, new AbortController().signal);
		const said: string = JSON.parse(seen.stdin).message.content[0].text;

		assert.deepStrictEqual({
			inArguments: seen.args.some(one => one.length > 200),
			modelPassed: seen.args.includes('sonnet'),
			stdinCarriesTheQuestion: said.endsWith(long),
			stdinCarriesWhatWasSaidBefore: said.includes('Question: first question') && said.includes('Answer: first answer'),
			stdinCarriesTheSystemPrompt: said.startsWith('Be brief.'),
		}, {
			inArguments: false,
			modelPassed: true,
			stdinCarriesTheQuestion: true,
			stdinCarriesWhatWasSaidBefore: true,
			stdinCarriesTheSystemPrompt: true,
		});
	});

	// Started anywhere else, a path the context names - `src/cart.ts` - is nothing to them, and the
	// rest of a file they were handed the start of is out of their reach.
	test('the command is asked from the workspace, read at the moment of asking', async () => {
		const seen: (string | undefined)[] = [];
		const run: RunCommand = async (_command, _args, _stdin, _signal, _onLine, _env, cwd) => {
			seen.push(cwd);
			return { code: 0 };
		};
		let folder: string | undefined = '/work/shop';
		const asked = new CliProvider('claudeCli', 'The Tool', 'claudeCli', 'tool', run, () => folder);

		await asked.chat('m', [{ role: 'user', content: 'hi' }], () => { }, new AbortController().signal);
		folder = undefined;
		await asked.chat('m', [{ role: 'user', content: 'hi' }], () => { }, new AbortController().signal);

		assert.deepStrictEqual(seen, ['/work/shop', undefined]);
	});

	// These are coding agents. The panel's modes decide what becomes of a proposed change, and a
	// tool quietly editing the workspace underneath that decision makes the modes mean nothing.
	test('every command is asked in a mode that cannot write to the workspace', () => {
		assert.deepStrictEqual({
			claude: argsFor('claudeCli', 'sonnet').join(' '),
			codex: argsFor('codexCli', 'gpt-5.1-codex').join(' '),
		}, {
			claude: '-p --input-format stream-json --output-format stream-json --include-partial-messages --verbose --permission-mode plan --model sonnet',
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

	// Every turn's pictures go, in the order attached; a question that is only a screenshot has no
	// text block, since an empty one is a 400 from the Messages API Claude Code passes it to.
	test('Claude Code is asked one user message, the pictures ahead of the words', () => {
		const red = { mediaType: 'image/png' as const, data: 'UkVE' };
		const blue = { mediaType: 'image/jpeg' as const, data: 'QkxVRQ==' };
		const asked = promptFrom([
			{ role: 'user', content: 'first', images: [red] },
			{ role: 'assistant', content: 'a red square' },
			{ role: 'user', content: 'and this?', images: [blue] },
		]);
		assert.deepStrictEqual({
			images: asked.images,
			onlyAPicture: JSON.parse(claudeInput('', [red])).message.content,
			oneLine: claudeInput('a\nb').split('\n').length,
		}, {
			images: [red, blue],
			onlyAPicture: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'UkVE' } }],
			oneLine: 2,
		});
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

	test('Codex lists what its own sign-in reaches, and the others list nothing', async () => {
		const table = JSON.stringify({ models: [{ slug: 'gpt-5.6-luna', visibility: 'list', priority: 9 }, { slug: 'gpt-6-luna', visibility: 'list', priority: 5 }, { slug: 'codex-auto-review', visibility: 'hide', priority: 43 }] });
		const codex = (read: () => Promise<string>) => new CliProvider('codex-cli', 'Codex', 'codexCli', 'codex', printing([]).run, () => undefined, 8000, read);
		assert.deepStrictEqual({
			codex: await codex(async () => table).listModels(),
			// Codex never ran here: the curated list stands.
			none: await codex(async () => { throw new Error('ENOENT'); }).listModels(),
			claude: await new CliProvider('claude-cli', 'Claude Code', 'claudeCli', 'claude', printing([]).run, () => undefined, 8000, async () => table).listModels(),
		}, { codex: [{ name: 'gpt-6-luna' }, { name: 'gpt-5.6-luna' }], none: [], claude: [] });
	});
});
