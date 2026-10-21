/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Nexus Code - a vendor's own command-line tool as a ModelProvider.
//
// This is how somebody uses the subscription they already pay for. Claude Code, Codex and Gemini
// CLI each have a one-shot mode: hand them a prompt, they print an answer and exit. The sign-in
// they answer on is theirs, kept wherever they keep it, and belongs to whatever plan the person
// bought. Nexus never sees a credential here, never stores one, and could not produce one if asked.
//
// The cost of that is the seam: these are programs rather than an API, and their flags move. So
// three rules hold everything here together.
//
//   - Parse defensively and always leave a floor. Each wire is read for the event shape it is known
//     to print, then for the shapes it used to print, and failing all of that the plain text on
//     stdout is the answer. A tool that changed its JSON is a tool that still prints words.
//   - Never invent an error. A non-zero exit is reported with what the tool itself said on stderr,
//     because that message - not signed in, quota exhausted, unknown model - is the whole of what
//     the reader needs and anything written here instead would be a worse version of it.
//   - Everything runs through one injected `run`. A test can drive every path in this file without
//     any of these tools being installed, which is the only way this is testable at all.

import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ChatMessage, CompletionOptions, CompletionStats, ModelInfo, ModelProvider, ProviderStatus, PullProgress } from './modelProvider';
import { CloudWire } from '../pure/cloud';
import { codexListed } from '../pure/codexAgent';
import { ChatImage } from '../pure/images';
import { addUsage } from '../pure/usage';

/** One line of a running command, and which stream it came out of. */
export interface CliLine {
	readonly stream: 'out' | 'err';
	readonly line: string;
}

export interface CliOutcome {
	readonly code: number | null;
	/** Set where the command could not be started at all, as opposed to started and failed. */
	readonly failed?: string;
}

/**
 * Runs a command to completion, calling back per line of output. The one seam this file has on the
 * outside world; `cloudConnections.ts` passes the real implementation and tests pass a fake.
 */
export type RunCommand = (
	command: string,
	args: readonly string[],
	stdin: string,
	signal: AbortSignal,
	onLine: (line: CliLine) => void,
	/** Set on top of the environment the editor itself runs in, for this one run. */
	env?: Readonly<Record<string, string>>,
	/** The folder the command runs in; the editor's own working directory where absent. */
	cwd?: string,
) => Promise<CliOutcome>;

/** How long a `--version` may take before the tool is treated as not there. */
const DETECT_MS = 8000;

export class CliProvider implements ModelProvider {

	constructor(
		readonly id: string,
		readonly displayName: string,
		private readonly wire: CloudWire,
		private readonly command: string,
		private readonly run: RunCommand,
		/**
		 * The folder a question is asked from: the workspace the reader has open. These agents read
		 * the files around them themselves, and spawned without it they stood in the editor's own
		 * working directory - `/` when it is started from the Dock - where `src/cart.ts` is nothing.
		 * Measured: asked how long a file named by its workspace path was, `claude -p` started in
		 * `/` went looking across the disk and asked which checkout was meant, and started in the
		 * workspace answered with the right number.
		 */
		private readonly where: () => string | undefined = () => undefined,
		private readonly detectMs: number = DETECT_MS,
		/** Codex's own table of the models its sign-in reaches; `''` where there is none. */
		private readonly codexModels: () => Promise<string> = readCodexModels,
	) { }

	/**
	 * Whether the tool is on PATH, and what it says its version is.
	 *
	 * Deliberately not whether it is signed in. Proving that means asking it a real question, which
	 * costs the reader tokens off the very plan they are trying to connect, every time this runs -
	 * and this runs whenever the panel refreshes. A tool that is present but not signed in says so
	 * itself, in its own words, the first time it is asked something.
	 */
	async status(): Promise<ProviderStatus> {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), this.detectMs);
		let said = '';
		try {
			const outcome = await this.run(this.command, ['--version'], '', controller.signal, line => {
				said = said || line.line.trim();
			});
			if (outcome.failed) {
				return { available: false, baseUrl: this.command, error: `${this.command} is not on PATH — ${outcome.failed}` };
			}
			if (outcome.code !== 0) {
				return { available: false, baseUrl: this.command, error: said || `${this.command} --version exited ${outcome.code}` };
			}
			return { available: true, baseUrl: this.command, version: said || undefined };
		} catch (error) {
			return { available: false, baseUrl: this.command, error: error instanceof Error ? error.message : String(error) };
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * Claude Code and Gemini CLI do not enumerate what they can answer with, and their curated list is
	 * the list. Codex keeps a table of what the account that is signed in can reach (`codexListed`),
	 * which outranks the curated one: a ChatGPT sign-in is refused models an API key is not.
	 */
	async listModels(): Promise<ModelInfo[]> {
		if (this.wire !== 'codexCli') {
			return [];
		}
		return codexListed(await this.codexModels().catch(() => '')).map(name => ({ name }));
	}

	async pullModel(_model: string, _onProgress: (progress: PullProgress) => void, _signal: AbortSignal): Promise<void> {
		throw new Error(`${this.displayName} answers where it is signed in — there is nothing to download.`);
	}

	/**
	 * These are coding agents, not model APIs. They carry their own tools, their own MCP servers and
	 * their own permission rules, and there is no field on a one-shot run that takes ours - so this
	 * is answered false rather than approximated, and the panel says as much rather than leaving a
	 * reader wondering why the tools they connected do nothing on this model.
	 */
	async supportsTools(): Promise<boolean> {
		return false;
	}

	/**
	 * Claude Code reads a picture; Codex and Gemini CLI cannot be handed one.
	 *
	 * Claude Code takes its question as a Messages API user message on stdin
	 * (`--input-format stream-json`), and that message holds image blocks with the bytes in them -
	 * measured on claude 2.1.306, a PNG red on the left and blue on the right was answered "Red on
	 * the left, blue on the right." The other two read an image only *from a path in the
	 * workspace*, which is a different thing entirely from the bytes on somebody's clipboard - there
	 * is nowhere in the workspace those belong, and putting them there to answer one question is a
	 * file this panel would then own the deletion of. Answered false for those, so the panel refuses
	 * before it sends rather than after.
	 */
	async supportsVision(): Promise<boolean> {
		return this.wire === 'claudeCli';
	}

	async chat(model: string, messages: readonly ChatMessage[], onToken: (token: string) => void, signal: AbortSignal, options?: CompletionOptions): Promise<CompletionStats> {
		if (options?.tools && options.tools.length > 0) {
			// Refused outright rather than stripped. Silently dropping them would leave the model
			// asked to use tools it was never given, which reads as the model failing.
			throw new Error(`${this.displayName} runs its own tools; it will not take Nexus's.`);
		}
		if (this.wire !== 'claudeCli' && messages.some(message => message.images?.length)) {
			// Refused rather than stripped, for the same reason as the tools above: a prompt written
			// as though a screenshot were attached, sent to a model that never received one, comes
			// back as a confident answer about nothing. The panel asks `supportsVision` first and
			// refuses there; this is the floor under that, for a caller that did not ask.
			throw new Error(`${this.displayName} is driven through its own command line and cannot be handed an image.`);
		}
		const started = Date.now();
		const asked = promptFrom(messages, options);
		const reader = readerFor(this.wire, onToken, options?.onThought);
		const stderr: string[] = [];

		const stdin = this.wire === 'claudeCli' ? claudeInput(asked.stdin, asked.images) : asked.stdin;
		const outcome = await this.run(this.command, argsFor(this.wire, model), stdin, signal, line => {
			if (line.stream === 'err') {
				stderr.push(line.line);
				return;
			}
			reader.line(line.line);
		}, undefined, this.where());

		if (outcome.failed) {
			throw new Error(`${this.command} could not be started — ${outcome.failed}. Is it installed and on PATH?`);
		}
		reader.end();
		if (outcome.code !== 0 && !signal.aborted) {
			// What the tool said, not what this file would guess it meant. "Invalid API key", "please
			// run /login", "usage limit reached" and "that model does not exist" are all this one exit
			// code, and only the message tells them apart.
			//
			// Measured against claude 2.1.224: a failed run writes *nothing at all* to stderr and puts
			// its complaint on stdout, in the same envelope a successful answer would come in. So the
			// reader is asked first and stderr is the fallback, not the other way round - reversing
			// those two is how this came to report "exited 1 without saying why" over a message that
			// said exactly why. The trailing lines rather than the leading ones: these tools warn on
			// the way up.
			const said = reader.failure() || stderr.filter(one => one.trim()).slice(-6).join('\n').trim();
			throw new Error(said || `${this.command} exited ${outcome.code} without saying why.`);
		}
		const totalMs = Date.now() - started;
		const counted = reader.usage();
		const stats = { ...counted, totalMs, replyMs: totalMs, requests: 1, counted: counted ? 1 : 0 };
		// Nothing here can be cut short the way a streamed request can - a run either finishes and
		// prints its envelope or it does not - but the callback is answered all the same, so that
		// every backend behaves the same way from the outside.
		options?.onUsage?.(stats);
		return stats;
	}

	async complete(model: string, messages: readonly ChatMessage[], signal: AbortSignal, options?: CompletionOptions): Promise<string> {
		let whole = '';
		await this.chat(model, messages, token => { whole += token; }, signal, options);
		return whole;
	}
}

/**
 * The prompt, out of a conversation.
 *
 * These tools take one prompt rather than a list of turns, so what was said before is written into
 * it under plain headings. It goes on stdin rather than in an argument: a question can be tens of
 * kilobytes once the file it is about is attached, and every platform has a limit on a command line
 * that is smaller than that - on Windows, very much smaller.
 */
export function promptFrom(messages: readonly ChatMessage[], options?: CompletionOptions): { readonly stdin: string; readonly images: readonly ChatImage[] } {
	const system = messages.filter(one => one.role === 'system').map(one => one.content);
	const said = messages.filter(one => one.role !== 'system');
	const json = options?.json
		? [`Answer with one JSON value and nothing else: no explanation before it, no code fence around it.${typeof options.json === 'object' ? `\n\nIt must match this JSON Schema:\n${JSON.stringify(options.json)}` : ''}`]
		: [];

	// The last question stands on its own at the bottom, unlabelled, because that is the shape these
	// tools are built to answer. Everything before it is context and is labelled as such.
	const last = said[said.length - 1];
	const earlier = said.slice(0, -1);
	const parts = [
		...system,
		...json,
		earlier.length > 0
			? `Earlier in this conversation:\n\n${earlier.map(one => `${one.role === 'user' ? 'Question' : 'Answer'}: ${one.content}`).join('\n\n')}`
			: '',
		last?.content ?? '',
	];
	// The pictures of every turn written out here, in the order they were attached: the text says
	// which question each belonged to only by order, which is all a single prompt can say.
	return { stdin: parts.filter(one => one.trim()).join('\n\n'), images: said.flatMap(one => one.images ?? []) };
}

/**
 * The prompt as Claude Code reads it with `--input-format stream-json`: one user message as the
 * Messages API spells it, the pictures before the words as Anthropic asks, and no text block where
 * there are no words, since an empty one is a 400. One line, ended, because the input is JSON lines.
 */
export function claudeInput(prompt: string, images: readonly ChatImage[] = []): string {
	const content = [
		...images.map(image => ({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } })),
		...(prompt || images.length === 0 ? [{ type: 'text', text: prompt }] : []),
	];
	return `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`;
}

/**
 * The arguments each tool is asked with.
 *
 * All three are put into their one-shot mode, told which model, and - where they have a say in it -
 * told not to touch the workspace. That last is not a nicety: these are coding agents, and a panel
 * that answers a question is not a panel that was given leave to edit files behind the reader. The
 * Nexus modes decide what happens to a proposed change, and that decision cannot be made twice.
 */
export function argsFor(wire: CloudWire, model: string): string[] {
	switch (wire) {
		case 'claudeCli':
			return [
				'-p',
				'--input-format', 'stream-json',
				'--output-format', 'stream-json',
				'--include-partial-messages',
				'--verbose',
				'--permission-mode', 'plan',
				'--model', model,
			];
		case 'codexCli':
			return ['exec', '--json', '--sandbox', 'read-only', '--skip-git-repo-check', '--model', model, '-'];
		case 'geminiCli':
			return ['--model', model];
		default:
			return [];
	}
}

/**
 * Turns one tool's output into tokens. `end` settles whatever only the last line could decide, and
 * `failure` is what the tool said went wrong, for the wires that say it on stdout rather than on
 * stderr - which, measured, is both of the two that say anything structured at all.
 */
interface Reader {
	line(text: string): void;
	end(): void;
	failure(): string;
	/**
	 * What the tool said this run cost, where it says anything at all.
	 *
	 * Measured rather than assumed, against `claude` 2.1.263 and `codex` in `exec --json`: both of
	 * them do report tokens in one-shot mode, and Claude Code reports a dollar figure with it. What
	 * that figure means is read off the tool too - its `modelUsage` carries a `costBasis`, and the
	 * one it prints is `"list"`, so on a Max or Pro plan it is what the same work *would* have cost
	 * rather than money anybody was charged. Gemini CLI prints prose and nothing else, which is why
	 * this returns undefined rather than zero: the panel must say "not reported" there.
	 */
	usage(): CompletionStats | undefined;
}

function readerFor(wire: CloudWire, onToken: (token: string) => void, onThought?: (text: string) => void): Reader {
	switch (wire) {
		case 'claudeCli':
			return claudeReader(onToken, onThought);
		case 'codexCli':
			return codexReader(onToken, onThought);
		default:
			return plainReader(onToken);
	}
}

/** A tool that just prints its answer. Gemini CLI, and the floor under both of the others. */
function plainReader(onToken: (token: string) => void): Reader {
	let first = true;
	return {
		line(text) {
			onToken(first ? text : `\n${text}`);
			first = false;
		},
		end() { },
		failure: () => '',
		// Gemini CLI's one-shot mode prints the answer and stops. There is nothing to read.
		usage: () => undefined,
	};
}

export interface IClaudeEvent {
	readonly type?: string;
	readonly event?: { readonly type?: string; readonly delta?: { readonly type?: string; readonly text?: string; readonly thinking?: string } };
	readonly message?: { readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }> };
	readonly result?: unknown;
	readonly is_error?: boolean;
	readonly subtype?: string;
	/** On the `result` envelope. Anthropic's convention: `input_tokens` excludes the cache counts. */
	readonly usage?: {
		readonly input_tokens?: number;
		readonly output_tokens?: number;
		readonly cache_creation_input_tokens?: number;
		readonly cache_read_input_tokens?: number;
	};
	readonly total_cost_usd?: number;
	/** Per model, and the only place the tool says what its dollar figure is a figure *of*. */
	readonly modelUsage?: Readonly<Record<string, { readonly costBasis?: string }>>;
}

/**
 * Claude Code's stream-json.
 *
 * The same words arrive up to three times over - as partial `text_delta`s, then as the finished
 * `assistant` message, then again in the `result` envelope. Emitting all three is not a subtle bug,
 * it is the answer printed three times, so the deltas win where there are any and the other two are
 * held back until the end, by which point it is known whether there were.
 *
 * Two things measured against claude 2.1.224 rather than assumed. Thinking arrives on this same
 * stream as `thinking_delta` and never joins the answer: it goes to `onThought` instead, because a
 * panel that draws it as the answer shows the model talking to itself. And a failed run says so
 * *here*, in a `result` whose `is_error` is set, with stderr left completely empty - so that text
 * is a failure to be raised, never an answer to be shown.
 */
function claudeReader(onToken: (token: string) => void, onThought?: (text: string) => void): Reader {
	const plain = plainReader(onToken);
	let sawJson = false;
	let sawDelta = false;
	let held = '';
	let wrong = '';
	let counts: CompletionStats | undefined;

	return {
		line(text) {
			const trimmed = text.trim();
			if (!trimmed.startsWith('{')) {
				if (!sawJson && trimmed) {
					plain.line(text);
				}
				return;
			}
			let event: IClaudeEvent;
			try {
				event = JSON.parse(trimmed) as IClaudeEvent;
			} catch {
				return;
			}
			sawJson = true;

			if (event.type === 'stream_event' && event.event?.type === 'content_block_delta' && event.event.delta?.type === 'text_delta') {
				sawDelta = true;
				onToken(event.event.delta.text ?? '');
				return;
			}
			if (event.type === 'stream_event' && event.event?.type === 'content_block_delta' && event.event.delta?.type === 'thinking_delta') {
				onThought?.(event.event.delta.thinking ?? '');
				return;
			}
			if (event.type === 'assistant') {
				held = (event.message?.content ?? []).filter(part => part.type === 'text').map(part => part.text ?? '').join('') || held;
				return;
			}
			if (event.type === 'result') {
				counts = claudeCounts(event) ?? counts;
				if (event.is_error) {
					wrong = typeof event.result === 'string' && event.result.trim() ? event.result : held;
					held = '';
					return;
				}
				held = typeof event.result === 'string' && event.result ? event.result : held;
			}
		},
		end() {
			if (!sawDelta && !wrong && held) {
				onToken(held);
			}
		},
		failure: () => wrong,
		usage: () => counts,
	};
}

/**
 * The `result` envelope's own numbers.
 *
 * The prompt is put back together the way every other Anthropic-shaped wire in this extension puts
 * it together - one whole `promptTokens` with its two cache subsets named - so that a conversation
 * held partly here and partly on an API key adds up. The dollar figure is carried with what the
 * tool itself called it: `list` is arithmetic about a subscription and never money that was spent,
 * and everything downstream reads that word rather than the number's size.
 */
export function claudeCounts(event: IClaudeEvent): CompletionStats | undefined {
	const usage = event.usage;
	if (!usage) {
		return undefined;
	}
	const written = usage.cache_creation_input_tokens ?? 0;
	const read = usage.cache_read_input_tokens ?? 0;
	const basis = Object.values(event.modelUsage ?? {}).map(one => one.costBasis).find(one => one);
	return {
		promptTokens: (usage.input_tokens ?? 0) + written + read,
		replyTokens: usage.output_tokens,
		...(written ? { cacheWriteTokens: written } : {}),
		...(read ? { cachedPromptTokens: read } : {}),
		...(typeof event.total_cost_usd === 'number'
			? { costUsd: event.total_cost_usd, costBasis: basis === 'list' || basis === undefined ? 'list' as const : 'billed' as const }
			: {}),
	};
}

interface ICodexEvent {
	readonly type?: string;
	readonly delta?: string;
	readonly item?: { readonly type?: string; readonly text?: string };
	readonly msg?: { readonly type?: string; readonly delta?: string; readonly message?: string; readonly text?: string };
	/** On `turn.completed`. OpenAI's convention: `input_tokens` already includes the cached ones. */
	readonly usage?: {
		readonly input_tokens?: number;
		readonly output_tokens?: number;
		readonly cached_input_tokens?: number;
		readonly cache_write_input_tokens?: number;
	};
}

/**
 * Codex's --json. It has printed at least two different event vocabularies across versions, so both
 * are read; as with Claude, deltas win over the finished message where both turn up.
 */
function codexReader(onToken: (token: string) => void, onThought?: (text: string) => void): Reader {
	const plain = plainReader(onToken);
	let sawJson = false;
	let sawDelta = false;
	let held = '';
	let wrong = '';
	let counts: CompletionStats | undefined;

	return {
		line(text) {
			const trimmed = text.trim();
			if (!trimmed.startsWith('{')) {
				if (!sawJson && trimmed) {
					plain.line(text);
				}
				return;
			}
			let event: ICodexEvent;
			try {
				event = JSON.parse(trimmed) as ICodexEvent;
			} catch {
				return;
			}
			sawJson = true;

			if (event.msg?.type === 'agent_message_delta' && event.msg.delta) {
				sawDelta = true;
				onToken(event.msg.delta);
				return;
			}
			if (event.type === 'item.delta' && event.delta) {
				sawDelta = true;
				onToken(event.delta);
				return;
			}
			if (event.msg?.type === 'agent_reasoning_delta' && event.msg.delta) {
				onThought?.(event.msg.delta);
				return;
			}
			if (event.msg?.type === 'agent_reasoning' && event.msg.text) {
				onThought?.(event.msg.text);
				return;
			}
			if (event.type === 'error' || event.msg?.type === 'error') {
				wrong = event.msg?.message || event.item?.text || wrong;
				return;
			}
			// Measured against `codex exec --json`: one of these per turn, carrying tokens and no
			// price at all - so the panel gets a count for this service and says outright that what
			// it cost is not known. Added rather than replaced, because a run that took several
			// turns prints one of these for each and the last alone would under-report the lot.
			if (event.type === 'turn.completed' && event.usage) {
				counts = addUsage(counts, {
					promptTokens: event.usage.input_tokens,
					replyTokens: event.usage.output_tokens,
					...(event.usage.cached_input_tokens ? { cachedPromptTokens: event.usage.cached_input_tokens } : {}),
					...(event.usage.cache_write_input_tokens ? { cacheWriteTokens: event.usage.cache_write_input_tokens } : {}),
					requests: 0,
				});
				return;
			}
			if (event.type === 'item.completed' && event.item?.type === 'agent_message' && event.item.text) {
				held = event.item.text;
				return;
			}
			if (event.msg?.type === 'agent_message' && event.msg.message) {
				held = event.msg.message;
			}
		},
		end() {
			if (!sawDelta && !wrong && held) {
				onToken(held);
			}
		},
		failure: () => wrong,
		usage: () => counts,
	};
}

/** `$CODEX_HOME/models_cache.json`, which Codex writes for itself and refreshes as it runs. */
async function readCodexModels(): Promise<string> {
	const home = process.env['CODEX_HOME'] || path.join(os.homedir(), '.codex');
	return fs.readFile(path.join(home, 'models_cache.json'), 'utf8');
}
