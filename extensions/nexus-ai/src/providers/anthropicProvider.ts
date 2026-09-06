/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Nexus Code - Anthropic's Messages API as a ModelProvider.
// This is the ONLY file that knows the shape of that API.

import { ChatMessage, CompletionOptions, CompletionStats, ModelInfo, ModelProvider, ProviderStatus, PullProgress } from './modelProvider';
import { describeFailure, readEvents } from './stream';
import { AnthropicCallAccumulator, toAnthropicMessages, toAnthropicTools } from '../pure/toolWire';

/** The version of the API this file was written against, which the header must name on every call. */
const API_VERSION = '2023-06-01';

/**
 * Anthropic requires `max_tokens` on every request and will not default it, so a caller that did
 * not say gets this. Chosen to match what the panel asks for elsewhere rather than to be generous.
 */
const FALLBACK_MAX_TOKENS = 4096;

interface IAnthropicEvent {
	readonly type?: string;
	/** Which content block this event is about. A reply may build several at once. */
	readonly index?: number;
	readonly content_block?: { readonly type?: string; readonly id?: string; readonly name?: string };
	readonly delta?: {
		readonly type?: string;
		readonly text?: string;
		readonly thinking?: string;
		/** A piece of the tool's arguments. A tool taking none sends no deltas at all. */
		readonly partial_json?: string;
	};
	readonly message?: { readonly usage?: IAnthropicUsage };
	readonly usage?: IAnthropicUsage;
	readonly error?: { readonly message?: string };
}

/**
 * What Anthropic reports about one answer.
 *
 * `input_tokens` here **excludes** what was read from or written to the cache - the opposite of the
 * OpenAI wire, where `prompt_tokens` includes it. That difference is settled at this boundary and
 * never downstream: `UsageCounts.promptTokens` is always the whole prompt, whichever wire filled it
 * in, or the same conversation priced through two services disagrees with itself by the size of its
 * own cache, and the cache is the cheap part.
 */
interface IAnthropicUsage {
	readonly input_tokens?: number;
	readonly output_tokens?: number;
	readonly cache_creation_input_tokens?: number;
	readonly cache_read_input_tokens?: number;
}

/** The three counts as this extension holds them: one whole prompt, with its two subsets named. */
function counts(usage: IAnthropicUsage | undefined, replyTokens: number | undefined): CompletionStats {
	if (!usage && replyTokens === undefined) {
		return { requests: 1, counted: 0 };
	}
	const written = usage?.cache_creation_input_tokens ?? 0;
	const read = usage?.cache_read_input_tokens ?? 0;
	return {
		...(usage ? { promptTokens: (usage.input_tokens ?? 0) + written + read } : {}),
		...(written ? { cacheWriteTokens: written } : {}),
		...(read ? { cachedPromptTokens: read } : {}),
		...(replyTokens === undefined ? {} : { replyTokens }),
		requests: 1,
		counted: 1,
	};
}

interface IAnthropicMessage {
	readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
	readonly usage?: IAnthropicUsage;
	readonly error?: { readonly message?: string };
}

interface IAnthropicModelList {
	readonly data?: ReadonlyArray<{ readonly id?: string; readonly display_name?: string }>;
}

export class AnthropicProvider implements ModelProvider {

	readonly id = 'anthropic';

	constructor(
		readonly displayName: string,
		private readonly getKey: () => string,
		private readonly getBaseUrl: () => string,
		private readonly fetchImpl: typeof fetch = fetch,
		private readonly timeouts: { status: number; list: number } = { status: 8000, list: 10000 },
	) { }

	private get baseUrl(): string {
		return this.getBaseUrl().replace(/\/+$/, '');
	}

	private headers(): Record<string, string> {
		return {
			'Content-Type': 'application/json',
			'anthropic-version': API_VERSION,
			'x-api-key': this.getKey(),
		};
	}

	/**
	 * Reachable and the key accepted. Listing models is the cheapest call that proves both: it is
	 * free, and a bad key comes back 401 from it exactly as it would from a real question.
	 */
	async status(): Promise<ProviderStatus> {
		const baseUrl = this.baseUrl;
		try {
			const response = await this.fetchImpl(`${baseUrl}/v1/models?limit=1`, {
				headers: this.headers(),
				signal: AbortSignal.timeout(this.timeouts.status),
			});
			if (!response.ok) {
				return { available: false, baseUrl, error: await describeFailure('Anthropic /v1/models', response) };
			}
			return { available: true, baseUrl };
		} catch (error) {
			return { available: false, baseUrl, error: error instanceof Error ? error.message : String(error) };
		}
	}

	async listModels(): Promise<ModelInfo[]> {
		const response = await this.fetchImpl(`${this.baseUrl}/v1/models?limit=1000`, {
			headers: this.headers(),
			signal: AbortSignal.timeout(this.timeouts.list),
		});
		if (!response.ok) {
			throw new Error(await describeFailure('Anthropic /v1/models', response));
		}
		const data = await response.json() as IAnthropicModelList;
		return (data.data ?? [])
			.filter((one): one is { id: string; display_name?: string } => typeof one.id === 'string')
			.map(one => ({ name: one.id, remote: true, via: this.displayName }));
	}

	/**
	 * Every model this API serves reads images, and one that did not would say so in a 400 rather
	 * than answering about a picture it never saw. Declared rather than left out, because a backend
	 * that leaves it out is treated as unable and the panel would refuse a question it can answer.
	 */
	async supportsVision(_model: string): Promise<boolean> {
		return true;
	}

	/** Nothing is downloaded to answer from here; the model is already wherever it runs. */
	async pullModel(_model: string, _onProgress: (progress: PullProgress) => void, _signal: AbortSignal): Promise<void> {
		throw new Error(`${this.displayName} models are not downloaded — they answer where they are.`);
	}

	async chat(model: string, messages: readonly ChatMessage[], onToken: (token: string) => void, signal: AbortSignal, options?: CompletionOptions): Promise<CompletionStats> {
		const started = Date.now();
		const response = await this.fetchImpl(`${this.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: this.headers(),
			body: JSON.stringify({ ...this.body(model, messages, options), stream: true }),
			signal,
		});
		if (!response.ok || !response.body) {
			throw new Error(await describeFailure('Anthropic /v1/messages', response));
		}

		let usage: IAnthropicUsage | undefined;
		let replyTokens: number | undefined;
		const calls = new AnthropicCallAccumulator();
		for await (const event of readEvents<IAnthropicEvent>(response.body)) {
			if (event.type === 'error') {
				throw new Error(event.error?.message ?? 'Anthropic ended the stream with an error.');
			}
			if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use' && event.index !== undefined) {
				calls.start(event.index, event.content_block);
			}
			if (event.type === 'content_block_delta' && event.delta?.type === 'input_json_delta' && event.index !== undefined) {
				calls.delta(event.index, event.delta.partial_json ?? '');
			}
			if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta' && event.delta.text) {
				onToken(event.delta.text);
			}
			if (event.type === 'content_block_delta' && event.delta?.type === 'thinking_delta' && event.delta.thinking) {
				options?.onThought?.(event.delta.thinking);
			}
			// The prompt is counted once at the start and the reply once at the end, in two events.
			// Both are passed on as they arrive rather than only at the end, because an agent step is
			// cut off the moment a tool call is whole - and `message_start` arrives long before that,
			// so the prompt, which is the expensive half of an agent step, is counted either way.
			if (event.message?.usage || event.usage) {
				usage = event.message?.usage ?? usage;
				replyTokens = event.usage?.output_tokens ?? replyTokens;
				options?.onUsage?.(counts(usage, replyTokens));
			}
		}
		for (const call of calls.finish()) {
			options?.onToolCall?.(call);
		}
		const totalMs = Date.now() - started;
		return { ...counts(usage, replyTokens), totalMs, replyMs: totalMs };
	}

	async complete(model: string, messages: readonly ChatMessage[], signal: AbortSignal, options?: CompletionOptions): Promise<string> {
		const response = await this.fetchImpl(`${this.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: this.headers(),
			body: JSON.stringify(this.body(model, messages, options)),
			signal,
		});
		if (!response.ok) {
			throw new Error(await describeFailure('Anthropic /v1/messages', response));
		}
		const data = await response.json() as IAnthropicMessage;
		if (data.error) {
			throw new Error(data.error.message ?? 'Anthropic refused the request.');
		}
		return (data.content ?? []).filter(part => part.type === 'text').map(part => part.text ?? '').join('');
	}

	/**
	 * Every model this wire serves takes tools, and there is nothing to ask: `/v1/models` returns
	 * ids and release dates. Answered true rather than probed, because a probe costs the reader a
	 * request and a few tokens for an answer that does not vary.
	 */
	async supportsTools(): Promise<boolean> {
		return true;
	}

	/**
	 * The request body. Two things differ from every other wire here and both are load-bearing:
	 * the system prompt is its own field rather than a message with a role, and `max_tokens` is
	 * required. A system message left in the array is rejected outright with a 400.
	 */
	private body(model: string, messages: readonly ChatMessage[], options: CompletionOptions | undefined): Record<string, unknown> {
		const asked = [...messages.filter(one => one.role === 'system').map(one => one.content), jsonInstruction(options)];
		const system = asked.filter(Boolean).join('\n\n');
		const rest = toAnthropicMessages(messages);
		const body: Record<string, unknown> = {
			model,
			max_tokens: options?.maxTokens ?? FALLBACK_MAX_TOKENS,
			// An empty array is a 400 as surely as a system message is; a question with no user turn
			// cannot happen from the panel, but this is the one place that would fail obscurely.
			messages: rest.length > 0 ? rest : [{ role: 'user', content: system || 'Hello' }],
		};
		if (system && rest.length > 0) {
			body.system = system;
		}
		if (options?.temperature !== undefined) {
			body.temperature = options.temperature;
		}
		if (options?.tools && options.tools.length > 0) {
			body.tools = toAnthropicTools(options.tools);
		}
		// `contextWindow` is deliberately dropped: it exists because Ollama silently truncates a
		// prompt to 4096 tokens unless told otherwise. Anthropic does no such thing - it answers, or
		// it refuses the request for being too long - so there is nothing here to set.
		return body;
	}
}

/**
 * How a JSON answer is asked for on a wire that has no field for it.
 *
 * The other backends take the shape as a parameter and enforce it. Here the only lever is the
 * system prompt, so the requirement is stated in it - and stated twice over, because the failure
 * this guards against is not invalid JSON but valid JSON inside a code fence, which every model
 * offers unprompted and which `JSON.parse` will not take.
 */
function jsonInstruction(options: CompletionOptions | undefined): string {
	if (!options?.json) {
		return '';
	}
	const shape = typeof options.json === 'object'
		? `\n\nIt must match this JSON Schema:\n${JSON.stringify(options.json)}`
		: '';
	return `Answer with one JSON value and nothing else: no explanation before it, no code fence around it.${shape}`;
}
