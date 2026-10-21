/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What can answer a question from somewhere other than this machine, and how it is reached.
//
// Nexus Code is local-first and that is not being traded away: nothing here is on, nothing here is
// reachable, and no byte leaves the machine until somebody opens the Cloud tab and connects one of
// these by hand. What this file adds is that the choice exists.
//
// There are two ways in, and they are genuinely different things rather than two spellings of one:
//
//   - a key, which bills an API account, and
//   - a command, which is the vendor's own CLI already signed in on this machine, and therefore
//     bills whatever subscription that sign-in belongs to.
//
// The second is the one people actually ask for - somebody paying for Claude Code or Codex wants
// that, not a second invoice - and it is only possible because those tools have a one-shot mode.
// We hand the prompt to the vendor's binary and read what it prints; the credential never exists
// here, is never stored here, and is never seen here.
//
// Everything in this file is pure. Reaching any of it is `cloudConnections.ts`, and answering with
// it is the three providers next to that.

/** How a service is talked to. Each maps to exactly one provider implementation. */
export type CloudWire = 'anthropic' | 'openai' | 'claudeCli' | 'codexCli' | 'geminiCli' | 'searxng';

/**
 * How a service is paid for, which is the whole of the difference the reader has to understand - and,
 * for `search`, that it is not a model at all: a search engine `@web` and the agent's `web_search`
 * ask, which no question is ever answered by and no model name ever routes to.
 */
export type CloudKind = 'key' | 'cli' | 'search';

export interface CloudModel {
	/** Exactly what the backend calls it. Never prettified: this string goes on the wire. */
	readonly id: string;
	readonly title: string;
	readonly blurb: string;
	/** What it can hold at once, so the panel does not ask for a window the model has not got. */
	readonly contextTokens?: number;
}

export interface CloudService {
	readonly id: string;
	readonly title: string;
	/** Whose mark is drawn on the card. Keyed into `media/logos.js` and its copy in the workbench. */
	readonly family: string;
	readonly kind: CloudKind;
	readonly wire: CloudWire;
	readonly blurb: string;
	/** Where the HTTP API lives, up to but not including the endpoint. Empty for a command. */
	readonly baseUrl: string;
	/** True where the reader may point it somewhere else - a gateway, a proxy, a local server. */
	readonly openBaseUrl: boolean;
	/** What the key looks like, shown in the empty field. Empty for a command. */
	readonly keyHint: string;
	/** Where to go and get one, said in words because a card cannot open a browser for you. */
	readonly keyUrl: string;
	/** The binary, for a command service. Empty for a key. */
	readonly command: string;
	/** Worth offering up front. The backend's own list is merged over this once connected. */
	readonly models: readonly CloudModel[];
}

/**
 * The services that can be connected.
 *
 * The model lists are a starting point rather than the truth: a key service is asked for its own
 * list the moment it is connected, and `mergeModels` keeps only what the backend confirms. A name
 * here that has since been retired therefore costs nothing, which is deliberate - the alternative
 * is a list that has to be right forever and silently offers dead models when it is not.
 *
 * A command service cannot be asked, so its list is the only one there is - and every id in one of
 * those was read out of the tool itself rather than remembered. Where the vendor publishes stable
 * aliases they are what is offered (`sonnet`, `opus`, `pro`, `flash`): an alias outlives the model
 * it points at, which is exactly the property needed here, and a concrete name pinned in its place
 * ages into an error. Where the tool ships its own model table instead, as Codex does, that table
 * is the list.
 */
export const CLOUD_SERVICES: readonly CloudService[] = [
	{
		id: 'claude-cli',
		title: 'Claude Code',
		family: 'anthropic',
		kind: 'cli',
		wire: 'claudeCli',
		blurb: 'Answers through the Claude Code CLI already signed in on this machine, so questions go to whatever plan that sign-in pays for.',
		baseUrl: '',
		openBaseUrl: false,
		keyHint: '',
		keyUrl: 'https://claude.com/product/claude-code',
		command: 'claude',
		// Every alias `claude --model` accepts, read out of the tool itself rather than remembered:
		// `sonnet opus haiku fable best sonnet[1m] opus[1m] fable[1m] opusplan`. The bracket is not
		// decoration and not a parameter count - it is the same model run at a million tokens of
		// context instead of two hundred thousand, which is a different thing to pick and therefore
		// a different row. `best` and `opusplan` are left out on purpose: both resolve to whatever
		// Claude Code decides at the moment they run, so a panel offering them cannot say what it
		// would be asking, and `opusplan` means something only inside Claude Code's own plan mode.
		//
		// A plan that does not include one of these answers with the tool's own refusal the first
		// time it is asked, which is the whole reason the list is not trimmed to a guess about what
		// the reader is paying for: nothing here can see their plan, and a model omitted on a guess
		// is one they never find out they had.
		models: [
			{ id: 'opus', title: 'Claude Opus', blurb: 'The most capable, and the slowest.', contextTokens: 200000 },
			{ id: 'opus[1m]', title: 'Claude Opus (1M context)', blurb: 'The same model with five times the room, for questions that carry a lot of the workspace.', contextTokens: 1000000 },
			{ id: 'sonnet', title: 'Claude Sonnet', blurb: 'What Claude Code answers with unless told otherwise.', contextTokens: 200000 },
			{ id: 'sonnet[1m]', title: 'Claude Sonnet (1M context)', blurb: 'The everyday one, with the larger window.', contextTokens: 1000000 },
			{ id: 'fable', title: 'Claude Fable', blurb: 'The most capable of all, for the hardest and longest-running work. Draws on usage credits rather than plan limits, and wants a one-time yes in Claude Code itself before it will answer.', contextTokens: 200000 },
			{ id: 'fable[1m]', title: 'Claude Fable (1M context)', blurb: 'The same, with the larger window.', contextTokens: 1000000 },
			{ id: 'haiku', title: 'Claude Haiku', blurb: 'The fast one, for questions that do not need the others.', contextTokens: 200000 },
		],
	},
	{
		id: 'codex-cli',
		title: 'Codex',
		family: 'openai',
		kind: 'cli',
		wire: 'codexCli',
		blurb: 'Answers through the Codex CLI already signed in on this machine, on whatever ChatGPT plan that sign-in belongs to.',
		baseUrl: '',
		openBaseUrl: false,
		keyHint: '',
		keyUrl: 'https://developers.openai.com/codex/cli',
		command: 'codex',
		// Codex carries its own model table and this is it, read out of the binary rather than
		// remembered: slug, description and the 272000-token window each one runs at. `codex-auto-
		// review` is in there too and is not offered - it is the model Codex reviews its own
		// approvals with, not one to hold a conversation with. It is only the list until Codex has
		// run once: from then on the table Codex keeps for the account signed in replaces it
		// (`codexListed`), because a ChatGPT sign-in is refused models from this one.
		models: [
			{ id: 'gpt-5.5', title: 'GPT-5.5', blurb: 'Frontier model for complex coding, research and real-world work.', contextTokens: 272000 },
			{ id: 'gpt-5.4', title: 'GPT-5.4', blurb: 'Strong model for everyday coding.', contextTokens: 272000 },
			{ id: 'gpt-5.4-mini', title: 'GPT-5.4 Mini', blurb: 'Small, fast and cost-efficient, for the simpler tasks.', contextTokens: 272000 },
			{ id: 'gpt-5.3-codex', title: 'GPT-5.3 Codex', blurb: 'Tuned for code, and for the tools around it.', contextTokens: 272000 },
			{ id: 'gpt-5.2', title: 'GPT-5.2', blurb: 'Optimized for professional work and long-running agents.', contextTokens: 272000 },
		],
	},
	{
		id: 'gemini-cli',
		title: 'Gemini CLI',
		family: 'google',
		kind: 'cli',
		wire: 'geminiCli',
		blurb: 'Answers through the Gemini CLI already signed in on this machine, on the plan that sign-in belongs to.',
		baseUrl: '',
		openBaseUrl: false,
		keyHint: '',
		keyUrl: 'https://google-gemini.github.io/gemini-cli',
		command: 'gemini',
		// The aliases the tool resolves for itself (`auto pro flash flash-lite`, from its own
		// `resolveModel`), and not the concrete names behind them: `pro` is 2.5 Pro, 3 Pro Preview or
		// 3.1 Pro Preview depending on what the sign-in can reach, and a concrete name pinned here
		// ages into an error - `gemini-3-pro-preview`, which the docs still show, was shut down in
		// March 2026. `auto` is left out for the reason `best` is: it is chosen at the moment it
		// runs, so a panel offering it cannot say what it would be asking.
		models: [
			{ id: 'pro', title: 'Gemini Pro', blurb: 'The careful one, with a very large window. Whichever Pro the sign-in can reach.', contextTokens: 1048576 },
			{ id: 'flash', title: 'Gemini Flash', blurb: 'The fast one, at the same window.', contextTokens: 1048576 },
			{ id: 'flash-lite', title: 'Gemini Flash-Lite', blurb: 'Cheaper and faster still, for the simplest work.', contextTokens: 1048576 },
		],
	},
	{
		id: 'anthropic',
		title: 'Anthropic',
		family: 'anthropic',
		kind: 'key',
		wire: 'anthropic',
		blurb: 'Claude, billed to an Anthropic API account. Separate from a Claude Code or Claude.ai subscription.',
		baseUrl: 'https://api.anthropic.com',
		openBaseUrl: true,
		keyHint: 'sk-ant-…',
		keyUrl: 'https://console.anthropic.com/settings/keys',
		command: '',
		// A window here is not decoration: it survives `mergeModels` and is what the chooser draws
		// under the name, so 200000 against a model that holds a million is a number the reader is
		// shown and believes. These four are 1M but for Haiku.
		models: [
			{ id: 'claude-opus-5', title: 'Claude Opus 5', blurb: 'The everyday Claude here: strong at code, and quick for what it is.', contextTokens: 1000000 },
			{ id: 'claude-sonnet-5', title: 'Claude Sonnet 5', blurb: 'Cheaper, and still strong at code.', contextTokens: 1000000 },
			{ id: 'claude-fable-5', title: 'Claude Fable 5', blurb: 'The most capable, for the hardest and longest-running work.', contextTokens: 1000000 },
			{ id: 'claude-haiku-4-5', title: 'Claude Haiku 4.5', blurb: 'The cheapest and the fastest.', contextTokens: 200000 },
		],
	},
	{
		id: 'openai',
		title: 'OpenAI',
		family: 'openai',
		kind: 'key',
		wire: 'openai',
		blurb: 'GPT, billed to an OpenAI API account. Separate from a ChatGPT subscription.',
		baseUrl: 'https://api.openai.com/v1',
		openBaseUrl: true,
		keyHint: 'sk-…',
		keyUrl: 'https://platform.openai.com/api-keys',
		command: '',
		models: [
			{ id: 'gpt-5.6-sol', title: 'GPT-5.6 Sol', blurb: 'The frontier one, for complex professional work.', contextTokens: 1048576 },
			{ id: 'gpt-5.6-terra', title: 'GPT-5.6 Terra', blurb: 'Balances what it can do against what it costs.', contextTokens: 1048576 },
			{ id: 'gpt-5.6-luna', title: 'GPT-5.6 Luna', blurb: 'The cheap one, for high volumes of simple work.', contextTokens: 1048576 },
		],
	},
	{
		id: 'google',
		title: 'Google AI Studio',
		family: 'google',
		kind: 'key',
		wire: 'openai',
		blurb: 'Gemini, through the OpenAI-shaped endpoint Google publishes for it.',
		baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
		openBaseUrl: true,
		keyHint: 'AIza…',
		keyUrl: 'https://aistudio.google.com/apikey',
		command: '',
		models: [
			{ id: 'gemini-3.1-pro-preview', title: 'Gemini 3.1 Pro', blurb: 'The current careful one, with a very large window.', contextTokens: 1048576 },
			{ id: 'gemini-2.5-pro', title: 'Gemini 2.5 Pro', blurb: 'The one before it, at the same window.', contextTokens: 1048576 },
			{ id: 'gemini-2.5-flash', title: 'Gemini 2.5 Flash', blurb: 'The fast one, at the same window.', contextTokens: 1048576 },
		],
	},
	{
		id: 'openrouter',
		title: 'OpenRouter',
		family: 'openrouter',
		kind: 'key',
		wire: 'openai',
		blurb: 'One key for most of the others. Useful for trying a model without opening an account with whoever made it.',
		baseUrl: 'https://openrouter.ai/api/v1',
		openBaseUrl: false,
		keyHint: 'sk-or-…',
		keyUrl: 'https://openrouter.ai/keys',
		command: '',
		models: [
			{ id: 'anthropic/claude-sonnet-4.5', title: 'Claude Sonnet 4.5', blurb: 'Anthropic, through OpenRouter.', contextTokens: 200000 },
			{ id: 'openai/gpt-5.1', title: 'GPT-5.1', blurb: 'OpenAI, through OpenRouter.', contextTokens: 400000 },
			{ id: 'google/gemini-2.5-pro', title: 'Gemini 2.5 Pro', blurb: 'Google, through OpenRouter.', contextTokens: 1048576 },
		],
	},
	{
		id: 'xai',
		title: 'xAI',
		family: 'xai',
		kind: 'key',
		wire: 'openai',
		blurb: 'Grok, billed to an xAI account.',
		baseUrl: 'https://api.x.ai/v1',
		openBaseUrl: false,
		keyHint: 'xai-…',
		keyUrl: 'https://console.x.ai',
		command: '',
		models: [
			{ id: 'grok-4', title: 'Grok 4', blurb: 'The current one.', contextTokens: 256000 },
			{ id: 'grok-code-fast-1', title: 'Grok Code Fast', blurb: 'Tuned for code, and quick about it.', contextTokens: 256000 },
		],
	},
	{
		id: 'groq',
		title: 'Groq',
		family: 'groq',
		kind: 'key',
		wire: 'openai',
		blurb: 'Open models on their own hardware, which is the fastest way to run one you do not host.',
		baseUrl: 'https://api.groq.com/openai/v1',
		openBaseUrl: false,
		keyHint: 'gsk_…',
		keyUrl: 'https://console.groq.com/keys',
		command: '',
		models: [
			{ id: 'llama-3.3-70b-versatile', title: 'Llama 3.3 70B', blurb: 'Meta\'s, answering about as fast as a local small one.', contextTokens: 131072 },
			{ id: 'qwen/qwen3-32b', title: 'Qwen3 32B', blurb: 'Alibaba\'s, strong at code for its size.', contextTokens: 131072 },
		],
	},
	{
		id: 'deepseek',
		title: 'DeepSeek',
		family: 'deepseek',
		kind: 'key',
		wire: 'openai',
		blurb: 'DeepSeek\'s own API, which is the cheapest way to reach their larger models.',
		baseUrl: 'https://api.deepseek.com',
		openBaseUrl: false,
		keyHint: 'sk-…',
		keyUrl: 'https://platform.deepseek.com/api_keys',
		command: '',
		models: [
			{ id: 'deepseek-chat', title: 'DeepSeek Chat', blurb: 'The general one.', contextTokens: 65536 },
			{ id: 'deepseek-reasoner', title: 'DeepSeek Reasoner', blurb: 'Thinks before it answers, and says so.', contextTokens: 65536 },
		],
	},
	{
		id: 'mistral',
		title: 'Mistral',
		family: 'mistral',
		kind: 'key',
		wire: 'openai',
		blurb: 'Mistral\'s own API, including the Codestral models.',
		baseUrl: 'https://api.mistral.ai/v1',
		openBaseUrl: false,
		keyHint: '',
		keyUrl: 'https://console.mistral.ai/api-keys',
		command: '',
		models: [
			{ id: 'mistral-large-latest', title: 'Mistral Large', blurb: 'The general one.', contextTokens: 131072 },
			{ id: 'codestral-latest', title: 'Codestral', blurb: 'Tuned for code.', contextTokens: 262144 },
		],
	},
	{
		id: 'custom',
		title: 'Anything OpenAI-shaped',
		family: '',
		kind: 'key',
		wire: 'openai',
		blurb: 'Any server that speaks /chat/completions — a gateway, a company proxy, vLLM, LM Studio, llama.cpp. Give it the address and, where it wants one, a key.',
		baseUrl: '',
		openBaseUrl: true,
		keyHint: 'leave empty where none is wanted',
		keyUrl: '',
		command: '',
		models: [],
	},
	{
		// The web, for `@web` and `web_search`, through a SearXNG instance the reader runs or trusts.
		// No key: SearXNG has none, and the address is the whole of the choice. Last on the tab
		// because it is the one card that is not a model.
		id: 'searxng',
		title: 'SearXNG',
		family: '',
		kind: 'search',
		wire: 'searxng',
		blurb: 'Web search for @web and the agent, through a SearXNG instance at an address you give — your own, or one you trust. Your question goes to that instance, and the first few pages it finds are read from this machine. JSON has to be on in its settings.yml.',
		baseUrl: '',
		openBaseUrl: true,
		keyHint: '',
		keyUrl: '',
		command: '',
		models: [],
	},
];

/**
 * What has become of one service. Declared here rather than next to the class that produces it so
 * that the shaping of a card stays pure and testable - the class it comes from holds keys and
 * spawns processes, and nothing that draws a card should have to reach through that to be tested.
 */
export interface CloudConnectionState {
	readonly service: string;
	readonly connected: boolean;
	readonly busy: boolean;
	/** The version of a command, or the address of a key service. What the reader can act on. */
	readonly detail: string;
	readonly error: string;
	readonly baseUrl: string;
	readonly models: readonly CloudModel[];
}

/**
 * Whether a word can be handed to a process without part of it being read as an instruction.
 *
 * A command service is spawned through the platform shell on Windows - a `.cmd` shim, which is
 * what npm installs all three of these as, cannot be spawned without one - and there a shell
 * metacharacter in an argument is not a bad argument, it is a second command. So this is a
 * whitelist and it stays one.
 *
 * Square brackets are on it. `cmd.exe` gives them no meaning whatever - measured, an argument
 * written `opus[1m]` arrives at the shim exactly as written - and Claude Code names the larger-
 * window run of a model that way, so refusing them refuses a model the reader is paying for.
 * Which is exactly what happened, and is why this lives next to the list rather than beside the
 * spawn: the two have to agree, and one test now says so instead of one panel saying `claude
 * could not be started` about a model that was offered a moment earlier.
 */
export function spawnable(word: string): boolean {
	return /^[\w.:@,+=/\\[\]-]*$/.test(word);
}

/**
 * Whether this model is answered by a vendor's own CLI - which is to say, by something that is
 * already an agent.
 *
 * It matters in exactly one place, and only because it was measured there. Agent mode works by
 * asking a model to write a tool call and handing back the result. Claude Code, Codex and Gemini
 * CLI do not answer that way: each is a coding agent with its own tools, its own working directory
 * and its own idea of what it is doing. Asked through this panel in Agent mode, Claude Code read
 * the tool protocol as a persona somebody had pasted at it, said so, and asked what was actually
 * wanted - which is the right answer to the question it was really being asked, and no use at all
 * to somebody who wanted their tests fixed. A subscription answers Chat, Edit, Auto and Plan
 * perfectly well. Agent is the one mode it cannot be the model *of*: Claude Code is run as its own
 * agent in the panel instead (`drivesAgentHere`), and Codex and Gemini CLI in a terminal.
 */
export function isAgentItself(name: string): boolean {
	return answeredByCli(name);
}

/**
 * Whether Agent mode is answered in the panel by this CLI's own headless agent. Claude Code alone
 * says which actions need the reader (`--permission-prompt-tool`), so it alone can be run where the
 * panel cannot see the screen and still ask before each one (`pure/claudeAgent.ts`).
 */
export function drivesAgentHere(name: string): boolean {
	return splitModel(name)?.service === 'claude-cli';
}

/** Whether Agent mode hands this model's questions to its own agent in a terminal instead. */
export function agentInTerminal(name: string): boolean {
	return isAgentItself(name) && !drivesAgentHere(name);
}

/**
 * Whether a background task on this model is run by the CLI's own headless agent in the task's
 * worktree: Claude Code (`tasks/claudeTaskRun.ts`), which asks on the task's row, and Codex
 * (`tasks/codexTaskRun.ts`), which cannot ask and runs in its own sandbox instead. Both say on JSON
 * what they are doing, which is what a task's trail is drawn from.
 */
export function runsTaskItself(name: string): boolean {
	const service = splitModel(name)?.service;
	return service === 'claude-cli' || service === 'codex-cli';
}

/**
 * Whether no background task can run on this model: a CLI agent that does neither - Gemini CLI,
 * whose one-shot mode prints prose and nothing a trail could be drawn from, and asks nothing.
 */
export function taskRefused(name: string): boolean {
	return isAgentItself(name) && !runsTaskItself(name);
}

/**
 * Whether a reply from this model stops at the `maxTokens` it was asked for.
 *
 * Everything this product talks to over HTTP is sent the limit - Ollama as `num_predict`, the two
 * APIs as `max_tokens` - and a reply that reaches it stopped there. A command-line subscription is
 * sent nothing of the kind, because the command takes no such flag, and still reports how many tokens
 * it wrote: read as the limit, a complete answer that happened to be long is taken for one that was cut.
 */
export function stopsAtMaxTokens(name: string): boolean {
	return !answeredByCli(name);
}

function answeredByCli(name: string): boolean {
	const split = splitModel(name);
	return split ? serviceOf(split.service)?.kind === 'cli' : false;
}

/** What puts this model's own agent in a terminal: the program and its arguments, and what to call it. */
export interface CliHandoff {
	readonly executable: string;
	readonly args: readonly string[];
	/** The service's name, for the terminal's tab and the line the panel answers with. */
	readonly title: string;
	/** Whether the question is among the arguments. Where it could not be passed safely, it is not. */
	readonly asked: boolean;
}

/**
 * What Agent mode does with Codex or Gemini CLI: runs it in a terminal on this folder, asked the
 * question. Claude Code is answered in the panel instead (`drivesAgentHere`, `pure/claudeAgent.ts`).
 * The examples in its tests use `claude-cli` because the rules are the same for every one of them.
 *
 * It cannot drive the panel's own loop, and `isAgentItself` says so: the vendor's tool has its own
 * tools, its own permissions and its own idea of the workspace, so a run through this panel would
 * leave the panel unable to say what changed - no checkpoint, no card, no undo. But what somebody
 * picking Agent with it wants is an agent working on this folder, and that is exactly what the tool
 * is, running where it does work. So the question goes there instead of coming back refused.
 *
 * The tool *is* the terminal's process, with no shell in front of it, and that is what makes this
 * safe and simple. A line typed into a shell was a minefield, every mine measured: a tab completed a
 * quoted word as a file name and ran the `$(...)` after it, `opus[1m]` was a glob zsh refused, and a
 * line written before the shell's editor was up was cut at 1024 bytes. Arguments handed to a process
 * are none of those things. And the panel knows whether the agent is still there to take the next
 * question, because the terminal's own exit status says so - a shell left at its prompt is never
 * mistaken for it.
 *
 * Windows is the exception. npm installs these tools as `.cmd` shims, and a shim's arguments are read
 * again by cmd.exe, which acts on `" & | < > ^ % !` and ends the command at a line break; a question
 * holding any of those is left off, to go by the clipboard instead. The model id passes `spawnable`,
 * the guard the provider spends on the same words, and is left off where it does not.
 *
 * After `--`, because a question starting with a dash is otherwise read as an option (measured on
 * Claude Code: `claude -p -- '-v ...'` answers the question). Gemini CLI takes the opening prompt as
 * the value of `--prompt-interactive`, joined with `=` for the same reason.
 */
export function cliHandoff(name: string, question = '', windows = false): CliHandoff | undefined {
	const split = splitModel(name);
	const service = split ? serviceOf(split.service) : undefined;
	if (!split || !service || service.kind !== 'cli' || !service.command) {
		return undefined;
	}
	const model = spawnable(split.model) ? ['--model', split.model] : [];
	const said = typable(question);
	const passed = said.length > 0 && !(windows && /["&|<>^%!\n]/.test(said));
	const ask = !passed ? [] : service.id === 'gemini-cli' ? [`--prompt-interactive=${said}`] : ['--', said];
	return { executable: service.command, args: [...model, ...ask], title: service.title, asked: passed };
}

/**
 * The next question of the same conversation, typed into the CLI still running in its terminal:
 * pasted, so a line break stays in the question instead of sending half of it, and so nothing in it
 * is read as a key. `sendText` adds the Enter that sends it. Nothing where there is nothing to say.
 *
 * Bracketed paste is what Claude Code, Codex and Gemini CLI all turn on for their own input, and the
 * question can never close it early: `typable` has already taken out the escape that would.
 */
export function cliFollowUp(question: string): string | undefined {
	const said = typable(question);
	return said ? `\x1b[200~${said}\x1b[201~` : undefined;
}

/**
 * A question as it can be handed to a terminal program: one kind of line break, a tab as spaces, and
 * no other control character - escape among them, which would end a paste or start a key sequence.
 */
function typable(question: string): string {
	return question.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim();
}

export function serviceOf(id: string): CloudService | undefined {
	return CLOUD_SERVICES.find(one => one.id === id);
}

/** Whether a service answers questions, which every one does but a search engine. */
export function isModelService(service: CloudService | undefined): service is CloudService {
	return service !== undefined && service.kind !== 'search';
}

/**
 * A model as it is named everywhere outside the provider that answers it: `anthropic/claude-opus-5`,
 * `claude-cli/sonnet`. The prefix is a service id and never anything else, which is what makes this
 * safe to split - Ollama has its own slashes (`hf.co/user/repo:tag`) and must not be caught by them.
 */
export function qualify(serviceId: string, modelId: string): string {
	return `${serviceId}/${modelId}`;
}

/** The service and the model back out of a qualified name, or nothing where it is not one. */
export function splitModel(name: string): { readonly service: string; readonly model: string } | undefined {
	const slash = name.indexOf('/');
	if (slash <= 0) {
		return undefined;
	}
	const service = name.slice(0, slash);
	const model = name.slice(slash + 1);
	// A search engine is never a model, so `searxng/anything` is a local name like any other.
	return model.length > 0 && isModelService(serviceOf(service)) ? { service, model } : undefined;
}

/**
 * The curated list and whatever the backend actually reported, as one list.
 *
 * Curated first and in curated order, because that order is a recommendation; then everything else
 * the backend named, alphabetically. A curated model the backend did not report is dropped: it has
 * been retired, or this key cannot reach it, and either way offering it is offering an error.
 *
 * An empty live list means the backend was not asked rather than that it has no models - a command
 * service cannot be asked at all - so the curated list stands.
 */
export function mergeModels(curated: readonly CloudModel[], live: readonly string[]): CloudModel[] {
	if (live.length === 0) {
		return [...curated];
	}
	const offered = new Set(live);
	const known = new Set(curated.map(one => one.id));
	return [
		...curated.filter(one => offered.has(one.id)),
		...live.filter(id => !known.has(id)).sort().map(id => ({ id, title: id, blurb: '' })),
	];
}

/**
 * What is wrong with a credential before it is spent on a request, or nothing.
 *
 * Deliberately shallow. The only thing worth refusing here is what cannot possibly work - an empty
 * key where one is needed, or one carrying whitespace, which is what a copy out of a web page comes
 * with and produces a bewildering 401. Whether the key is *valid* is not knowable from its shape
 * and is answered a moment later by the backend, whose word on it is the real one.
 */
export function checkCredential(service: CloudService, key: string, baseUrl: string): string {
	if (service.kind === 'cli') {
		return '';
	}
	if (service.openBaseUrl && service.baseUrl === '' && baseUrl.trim() === '') {
		return 'Give it an address to talk to.';
	}
	if (baseUrl.trim() !== '' && !/^https?:\/\/\S+$/.test(baseUrl.trim())) {
		return 'That address does not look like a URL.';
	}
	// `custom` is the one model service where no key at all is a real answer: a proxy on this
	// machine, or a company gateway that authenticates some other way, wants the field left empty.
	// A search engine takes none at all.
	if (service.kind === 'search') {
		return '';
	}
	if (key.trim() === '') {
		return service.id === 'custom' ? '' : 'Paste a key.';
	}
	if (/\s/.test(key.trim())) {
		return 'That key has a space in it — it was probably copied with something else.';
	}
	return '';
}

/** The address a connection should use: whatever the reader gave, else whatever the service says. */
export function baseUrlFor(service: CloudService, chosen: string | undefined): string {
	const trimmed = (chosen ?? '').trim().replace(/\/+$/, '');
	return trimmed || service.baseUrl;
}
