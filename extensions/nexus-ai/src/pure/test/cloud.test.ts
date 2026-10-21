/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { baseUrlFor, checkCredential, cliHandoff, CLOUD_SERVICES, isAgentItself, isModelService, mergeModels, qualify, quoteFor, serviceOf, spawnable, splitModel, stopsAtMaxTokens } from '../cloud';
import { faceOf, MAKERS } from '../models';

function service(id: string) {
	const found = serviceOf(id);
	assert.ok(found, `${id} is not in the catalogue`);
	return found;
}

suite('Nexus AI - the services a question can be sent to', () => {

	// Nothing routes on anything but the name, so a duplicate id is two services quietly answering
	// as one - and the second one is unreachable, with nothing anywhere saying so.
	test('every service is named once and reached one way', () => {
		const ids = CLOUD_SERVICES.map(one => one.id);

		assert.deepStrictEqual({
			duplicated: ids.filter((id, at) => ids.indexOf(id) !== at),
			keysWithoutAnAddress: CLOUD_SERVICES.filter(one => one.kind === 'key' && !one.baseUrl && !one.openBaseUrl).map(one => one.id),
			commandsWithoutACommand: CLOUD_SERVICES.filter(one => one.kind === 'cli' && !one.command).map(one => one.id),
			commandsHoldingAKey: CLOUD_SERVICES.filter(one => one.kind === 'cli' && (one.keyHint || one.baseUrl)).map(one => one.id),
		}, {
			duplicated: [],
			keysWithoutAnAddress: [],
			commandsWithoutACommand: [],
			commandsHoldingAKey: [],
		});
	});

	/**
	 * A search engine sits in the same catalogue as the models, behind the same Connect button, and
	 * is never a model: no name routes to it, it is not a model service, and it takes an address
	 * and no key. A name that starts with its id is a local model's name like any other.
	 */
	test('a search engine is connected like a service and never answers as a model', () => {
		const searxng = service('searxng');
		assert.deepStrictEqual({
			kind: searxng.kind,
			models: searxng.models.length,
			isModel: isModelService(searxng),
			everyOtherIsModel: CLOUD_SERVICES.filter(one => one.id !== 'searxng').every(isModelService),
			routed: splitModel('searxng/anything'),
			noAddress: checkCredential(searxng, '', ''),
			notAnAddress: checkCredential(searxng, '', 'searx here'),
			addressNoKey: checkCredential(searxng, '', 'http://localhost:8888'),
		}, {
			kind: 'search',
			models: 0,
			isModel: false,
			everyOtherIsModel: true,
			routed: undefined,
			noAddress: 'Give it an address to talk to.',
			notAnAddress: 'That address does not look like a URL.',
			addressNoKey: '',
		});
	});

	// The mark on a card is looked up by family, and a family nobody drew falls back to the shape
	// that means "some model" - which on a card headed Anthropic reads as a bug, because it is one.
	test('every service is drawn with a mark that exists', () => {
		assert.deepStrictEqual(
			CLOUD_SERVICES.filter(one => one.family && !MAKERS.includes(one.family)).map(one => one.id),
			[]);
	});

	// A model is named `service/model` everywhere outside the provider that answers it. Splitting on
	// a slash alone would catch Ollama's own names, which is why only known services count.
	test('a qualified name splits back into the service and the model', () => {
		assert.deepStrictEqual({
			anthropic: splitModel(qualify('anthropic', 'claude-opus-5')),
			nested: splitModel(qualify('openrouter', 'anthropic/claude-sonnet-4.5')),
			ollamaPlain: splitModel('qwen2.5-coder:7b'),
			ollamaFromHuggingFace: splitModel('hf.co/bartowski/Qwen2.5-7B-GGUF:Q4_K_M'),
			unknownService: splitModel('someone-else/whatever'),
			emptyModel: splitModel('anthropic/'),
			leadingSlash: splitModel('/claude-opus-5'),
		}, {
			anthropic: { service: 'anthropic', model: 'claude-opus-5' },
			nested: { service: 'openrouter', model: 'anthropic/claude-sonnet-4.5' },
			ollamaPlain: undefined,
			ollamaFromHuggingFace: undefined,
			unknownService: undefined,
			emptyModel: undefined,
			leadingSlash: undefined,
		});
	});

	// The panel reads a maker off the model's name and falls back to what the backend said. These
	// names have to survive that: `claude-cli/sonnet` says nothing on its own, and gets its mark
	// from the family the connection carries.
	test('a remote model still reads as whoever made it', () => {
		const read = (name: string, family?: string) => faceOf({ name, family }).family;

		assert.deepStrictEqual({
			anthropic: read(qualify('anthropic', 'claude-opus-5')),
			openai: read(qualify('openai', 'gpt-5.1-codex')),
			throughOpenRouter: read(qualify('openrouter', 'anthropic/claude-sonnet-4.5'), 'openrouter'),
			aliasNeedsTheFamily: read(qualify('claude-cli', 'sonnet'), 'anthropic'),
			aliasWithoutOne: read(qualify('claude-cli', 'sonnet')),
		}, {
			anthropic: 'anthropic',
			openai: 'openai',
			// Whose model it is, not whose bill it went through: the name says Anthropic and the
			// name is what the reader is looking at.
			throughOpenRouter: 'anthropic',
			aliasNeedsTheFamily: 'anthropic',
			aliasWithoutOne: 'sonnet',
		});
	});

	// A curated model the backend does not offer is a button that produces an error when pressed.
	test('the offered list is the curated order, then whatever else the backend named', () => {
		const curated = [
			{ id: 'a', title: 'A', blurb: '' },
			{ id: 'b', title: 'B', blurb: '' },
		];

		assert.deepStrictEqual({
			bothOffered: mergeModels(curated, ['b', 'a']).map(one => one.id),
			oneRetired: mergeModels(curated, ['a', 'zebra']).map(one => one.id),
			titlesKept: mergeModels(curated, ['a', 'zebra']).map(one => one.title),
			nothingLive: mergeModels(curated, []).map(one => one.id),
			nothingCurated: mergeModels([], ['zebra', 'apple']).map(one => one.id),
		}, {
			bothOffered: ['a', 'b'],
			oneRetired: ['a', 'zebra'],
			titlesKept: ['A', 'zebra'],
			nothingLive: ['a', 'b'],
			nothingCurated: ['apple', 'zebra'],
		});
	});

	// Shallow on purpose - whether a key works is the backend's word, not this file's. What is
	// refused here is only what cannot possibly work, and a wrongly refused key is a dead end.
	test('a credential is only refused for what cannot work', () => {
		const anthropic = service('anthropic');
		const custom = service('custom');
		const cli = service('claude-cli');

		assert.deepStrictEqual({
			ordinary: checkCredential(anthropic, 'sk-ant-whatever', ''),
			// Nothing here knows what an Anthropic key looks like this year, and guessing wrong
			// locks somebody out of a key that would have worked.
			unfamiliarShape: checkCredential(anthropic, 'whatever-shape-this-is', ''),
			empty: checkCredential(anthropic, '', ''),
			pastedWithCompany: checkCredential(anthropic, 'sk-ant-abc def', ''),
			commandWantsNothing: checkCredential(cli, '', ''),
			customWithoutAnAddress: checkCredential(custom, 'k', ''),
			customWithoutAKey: checkCredential(custom, '', 'http://localhost:1234/v1'),
			notAUrl: checkCredential(custom, 'k', 'localhost:1234'),
		}, {
			ordinary: '',
			unfamiliarShape: '',
			empty: 'Paste a key.',
			pastedWithCompany: 'That key has a space in it — it was probably copied with something else.',
			commandWantsNothing: '',
			customWithoutAnAddress: 'Give it an address to talk to.',
			customWithoutAKey: '',
			notAUrl: 'That address does not look like a URL.',
		});
	});

	// A command service cannot be asked what it can answer with, so this list is the only one there
	// is - and a model missing from it is one nobody using the panel finds out they are paying for,
	// which is exactly what happened: a plan that includes Fable and the million-token runs offered
	// three models and no way to reach the rest. Every id here was read out of the tool itself, and
	// they are pinned so that shortening a list is a decision rather than an oversight.
	test('a command service offers what its tool accepts, at the window each one runs at', () => {
		const listed = (id: string) => service(id).models.map(one => `${one.id} ${one.contextTokens}`);

		assert.deepStrictEqual({
			// `claude --model`, less `best` and `opusplan`, which are resolved when they run.
			claude: listed('claude-cli'),
			// Codex's own model table, less `codex-auto-review`, which reviews approvals.
			codex: listed('codex-cli'),
			// Gemini's own aliases, less `auto`, which is resolved when it runs. Never the concrete
			// names behind them: `gemini-3-pro-preview` was shut down in March 2026.
			gemini: listed('gemini-cli'),
		}, {
			claude: [
				'opus 200000',
				'opus[1m] 1000000',
				'sonnet 200000',
				'sonnet[1m] 1000000',
				'fable 200000',
				'fable[1m] 1000000',
				'haiku 200000',
			],
			codex: [
				'gpt-5.5 272000',
				'gpt-5.4 272000',
				'gpt-5.4-mini 272000',
				'gpt-5.3-codex 272000',
				'gpt-5.2 272000',
			],
			gemini: [
				'pro 1048576',
				'flash 1048576',
				'flash-lite 1048576',
			],
		});
	});

	// The list and the guard one layer below it have to agree, and they did not: `opus[1m]` was
	// offered in the picker and then refused at the spawn as something that is not part of a
	// command, so choosing it produced `claude could not be started` and nothing else. Nothing in
	// either file could have said so - this test is the only thing that holds them together.
	test('every word a command service would be spawned with survives the guard', () => {
		const refused = CLOUD_SERVICES
			.filter(one => one.kind === 'cli')
			.flatMap(one => [one.command, ...one.models.map(model => model.id)])
			.filter(word => !spawnable(word));

		assert.deepStrictEqual(refused, []);
	});

	// It is a whitelist because on Windows these go through `cmd.exe`, where a metacharacter in an
	// argument is a second command rather than a bad one. Square brackets are on it and everything
	// that can start, end or join a command is not.
	test('a word carrying anything a shell would act on is refused', () => {
		const words = ['claude', 'opus[1m]', 'gpt-5.1-codex', 'gemini-2.5-pro', 'anthropic/claude-sonnet-4.5', '', 'two words', 'x&whoami', 'x|y', 'x>out', 'x;y', 'x^y', 'x"y', '$(x)', 'x`y`'];

		assert.deepStrictEqual(words.filter(spawnable), ['claude', 'opus[1m]', 'gpt-5.1-codex', 'gemini-2.5-pro', 'anthropic/claude-sonnet-4.5', '']);
	});

	test('an address given by the reader wins, and a trailing slash never doubles one', () => {
		const anthropic = service('anthropic');

		assert.deepStrictEqual({
			given: baseUrlFor(anthropic, 'https://gateway.example.com/'),
			blank: baseUrlFor(anthropic, '   '),
			absent: baseUrlFor(anthropic, undefined),
		}, {
			given: 'https://gateway.example.com',
			blank: 'https://api.anthropic.com',
			absent: 'https://api.anthropic.com',
		});
	});

	// Measured: asked to fix a failing test in Agent mode, Claude Code read the tool protocol as a
	// persona somebody had pasted at it and asked what was really wanted. It is an agent already.
	test('a vendor CLI is an agent of its own, and a key service and a local model are not', () => {
		assert.deepStrictEqual([
			isAgentItself('claude-cli/sonnet'),
			isAgentItself('codex-cli/gpt-5.4'),
			isAgentItself('gemini-cli/pro'),
			isAgentItself('anthropic/claude-opus-5'),
			isAgentItself('openai/gpt-5.4'),
			isAgentItself('qwen2.5-coder:7b'),
			isAgentItself('hf.co/user/repo:tag'),
		], [true, true, true, false, false, false, false]);
	});

	// The prompt bar refuses a reply that reached its token limit, and a command-line subscription is
	// never sent one - read as the limit, its long but complete answers would be refused as cut off.
	test('a reply stops at its token limit everywhere the limit is sent, which is everywhere but a command line', () => {
		assert.deepStrictEqual([
			stopsAtMaxTokens('claude-cli/sonnet'),
			stopsAtMaxTokens('codex-cli/gpt-5.4'),
			stopsAtMaxTokens('gemini-cli/pro'),
			stopsAtMaxTokens('anthropic/claude-opus-5'),
			stopsAtMaxTokens('openai/gpt-5.4'),
			stopsAtMaxTokens('qwen2.5-coder:7b'),
			stopsAtMaxTokens('hf.co/user/repo:tag'),
		], [false, false, false, true, true, true, true]);
	});
});

suite('Nexus AI - Agent mode handing a question to a CLI', () => {

	// A signed-in CLI cannot drive the panel's loop: that tool has its own tools, its own permissions
	// and its own idea of the workspace, so a run through the panel would change files the panel could
	// not then put back. What somebody picking Agent with it wants is that agent on this folder, so
	// the question goes to it, in a terminal, with the model that was picked.
	test('a signed-in CLI is opened with the model that was picked and asked the question', () => {
		assert.deepStrictEqual({
			claude: cliHandoff('claude-cli/opus', 'fix the tests', '/bin/zsh'),
			codex: cliHandoff('codex-cli/gpt-5.5', 'fix the tests', '/bin/bash'),
			// Gemini CLI takes its opening prompt as an option's value, not as a bare argument.
			gemini: cliHandoff('gemini-cli/gemini-3-pro', 'fix the tests', '/bin/zsh'),
			// A question starting with a dash would be read as an option without the `--`.
			dashed: cliHandoff('claude-cli/opus', '-v is too loud', '/bin/zsh')?.command,
			nothingAsked: cliHandoff('claude-cli/opus'),
		}, {
			claude: { command: `claude --model opus -- 'fix the tests'`, title: 'Claude Code', asked: true },
			codex: { command: `codex --model gpt-5.5 -- 'fix the tests'`, title: 'Codex', asked: true },
			gemini: { command: `gemini --model gemini-3-pro --prompt-interactive='fix the tests'`, title: 'Gemini CLI', asked: true },
			dashed: `claude --model opus -- '-v is too loud'`,
			nothingAsked: { command: 'claude --model opus', title: 'Claude Code', asked: false },
		});
	});

	// The terminal runs the reader's default shell, and the question is anything at all: a quote, a
	// `$(...)`, a backtick or a `;` in it is text to the agent and never a command to the shell.
	test('the question reaches the shell as one argument, or not at all', () => {
		const said = `it's $(rm -rf ~) \`whoami\`; a\\b "q"`;
		assert.deepStrictEqual({
			zsh: quoteFor('/bin/zsh', said),
			bash: quoteFor('/usr/local/bin/bash', said),
			fish: quoteFor('/opt/homebrew/bin/fish', said),
			pwsh: quoteFor('C:\\Program Files\\PowerShell\\7\\pwsh.exe', `it's ‘fine’\nnow`),
			// Embedded double quotes and cmd.exe's own metacharacters do not survive the way
			// PowerShell hands an argument to a native program or an npm shim, so nothing is passed.
			pwshQuoted: quoteFor('pwsh', said),
			pwshAmpersand: quoteFor('powershell.exe', 'this & that'),
			cmd: quoteFor('C:\\Windows\\System32\\cmd.exe', 'fix it'),
			unknown: quoteFor('', 'fix it'),
		}, {
			zsh: `'it'\\''s $(rm -rf ~) \`whoami\`; a\\b "q"'`,
			bash: `'it'\\''s $(rm -rf ~) \`whoami\`; a\\b "q"'`,
			fish: `'it\\'s $(rm -rf ~) \`whoami\`; a\\\\b "q"'`,
			pwsh: `'it''s ‘‘fine’’ now'`,
			pwshQuoted: undefined,
			pwshAmpersand: undefined,
			cmd: undefined,
			unknown: undefined,
		});
	});

	// What a shell would act on rather than read: a ^C or an escape typed into the question is gone,
	// and a shell nobody can spell for still gets the agent, just without the question on the line.
	test('control characters are dropped, and an unspellable shell opens the agent bare', () => {
		assert.deepStrictEqual({
			controls: cliHandoff('claude-cli/opus', 'fix\x03 it\x1b[2J\r\nnow', '/bin/zsh')?.command,
			// A tab is completion to the line editor, even inside quotes: typed, it finished the quoted
			// word as a file name, closed the quote and ran what followed. Spaces instead.
			tab: cliHandoff('claude-cli/opus', 'fix\t$(touch PWNED)', '/bin/zsh')?.command,
			blank: cliHandoff('claude-cli/opus', ' \n ', '/bin/zsh'),
			cmd: cliHandoff('claude-cli/opus', 'fix it', 'cmd.exe'),
		}, {
			controls: `claude --model opus -- 'fix it[2J\nnow'`,
			tab: `claude --model opus -- 'fix    $(touch PWNED)'`,
			blank: { command: 'claude --model opus', title: 'Claude Code', asked: false },
			cmd: { command: 'claude --model opus', title: 'Claude Code', asked: false },
		});
	});

	// Only the tools that *are* an agent. Everything else either drives Agent mode perfectly well or
	// has no terminal to be opened in, and a question sent to one would go nowhere.
	test('nothing else is offered a terminal', () => {
		assert.deepStrictEqual([
			cliHandoff('anthropic/claude-opus-5'),
			cliHandoff('openai/gpt-5.5'),
			cliHandoff('qwen2.5-coder:7b'),
			cliHandoff('hf.co/user/repo:tag'),
			cliHandoff(''),
		], [undefined, undefined, undefined, undefined, undefined]);
	});

	// This becomes a line in a shell, so a metacharacter in the model id is not a bad argument, it
	// is a second command. The same guard the provider spends on the same words, and anything it
	// refuses runs bare - the tool's own default, which is never the wrong tool.
	test('a model id that cannot be spelled in a shell line is left off it, not escaped', () => {
		assert.deepStrictEqual({
			// The bracket form Claude Code really uses is on the list and survives.
			// The bracket form Claude Code really uses survives, quoted: unquoted it is a glob, which
			// zsh refuses outright. Where the shell cannot be quoted for, the model is left off.
			bracketed: cliHandoff('claude-cli/opus[1m]', '', '/bin/zsh')?.command,
			bracketedNoShell: cliHandoff('claude-cli/opus[1m]')?.command,
			semicolon: cliHandoff('claude-cli/opus; rm -rf /')?.command,
			backtick: cliHandoff('claude-cli/o`whoami`')?.command,
			dollar: cliHandoff('claude-cli/o$(id)')?.command,
			// Still the tool, still openable - only the model is given up.
			stillOffered: cliHandoff('claude-cli/opus; rm -rf /')?.title,
		}, {
			bracketed: `claude --model 'opus[1m]'`,
			bracketedNoShell: 'claude',
			semicolon: 'claude',
			backtick: 'claude',
			dollar: 'claude',
			stillOffered: 'Claude Code',
		});
	});
});
