/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Nexus Code - the /chat/completions wire as a ModelProvider.
//
// One file, many services: OpenAI defined this shape and OpenRouter, Google, xAI, Groq, DeepSeek,
// Mistral, vLLM, LM Studio and llama.cpp all answer it. They are one provider with different base
// URLs rather than one provider each, and the differences between them are small enough to name:
//
//   - some report usage on the last chunk only when asked (`stream_options`), and some reject being
//     asked, so it is requested and its absence is not an error;
//   - some reject `temperature` on their newest models, which is why it is only sent when set;
//   - `/models` returns everything an account can reach, embeddings and speech included.

import { ChatMessage, CompletionOptions, CompletionStats, ModelInfo, ModelProvider, ProviderStatus, PullProgress } from './modelProvider';
import { describeFailure, readEvents } from './stream';
import { looksToolless, OpenAiCallAccumulator, toOpenAiMessages, toOpenAiTools } from '../pure/toolWire';

interface IToolCallFragment {
	readonly index?: number;
	readonly id?: string;
	readonly function?: { readonly name?: string; readonly arguments?: string };
}

interface IChatChunk {
	readonly choices?: ReadonlyArray<{
		readonly delta?: {
			readonly content?: string | null;
			readonly reasoning_content?: string | null;
			readonly reasoning?: string | null;
			/**
			 * Fragments, keyed by `index`, whose `arguments` are string pieces to join - except on
			 * Google's compatibility endpoint, which sends the whole call at once and omits the
			 * index. `OpenAiCallAccumulator` is where that is handled.
			 */
			readonly tool_calls?: readonly IToolCallFragment[];
		};
		readonly message?: { readonly content?: string | null };
		readonly finish_reason?: string | null;
	}>;
	readonly usage?: { readonly prompt_tokens?: number; readonly completion_tokens?: number } | null;
	readonly error?: { readonly message?: string } | string;
}

interface IModelList {
	readonly data?: ReadonlyArray<{ readonly id?: string }>;
}

export class OpenAiProvider implements ModelProvider {

	constructor(
		readonly id: string,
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
		const headers: Record<string, string> = { 'Content-Type': 'application/json' };
		const key = this.getKey();
		// A server on this machine may want no key at all, and sending `Bearer ` with nothing after
		// it is worse than sending nothing: some reject the empty credential rather than ignore it.
		if (key) {
			headers.Authorization = `Bearer ${key}`;
		}
		return headers;
	}

	async status(): Promise<ProviderStatus> {
		const baseUrl = this.baseUrl;
		try {
			const response = await this.fetchImpl(`${baseUrl}/models`, {
				headers: this.headers(),
				signal: AbortSignal.timeout(this.timeouts.status),
			});
			if (!response.ok) {
				return { available: false, baseUrl, error: await describeFailure(`${this.displayName} /models`, response) };
			}
			return { available: true, baseUrl };
		} catch (error) {
			return { available: false, baseUrl, error: error instanceof Error ? error.message : String(error) };
		}
	}

	async listModels(): Promise<ModelInfo[]> {
		const response = await this.fetchImpl(`${this.baseUrl}/models`, {
			headers: this.headers(),
			signal: AbortSignal.timeout(this.timeouts.list),
		});
		if (!response.ok) {
			throw new Error(await describeFailure(`${this.displayName} /models`, response));
		}
		const data = await response.json() as IModelList;
		return (data.data ?? [])
			.map(one => one.id)
			.filter((id): id is string => typeof id === 'string' && id.length > 0)
			// Google names every model `models/gemini-…` in this list and then will not accept that
			// name back as the model to answer with.
			.map(id => id.startsWith('models/') ? id.slice('models/'.length) : id)
			.map(name => ({ name, remote: true, via: this.displayName }));
	}

	async pullModel(_model: string, _onProgress: (progress: PullProgress) => void, _signal: AbortSignal): Promise<void> {
		throw new Error(`${this.displayName} models are not downloaded — they answer where they are.`);
	}

	async chat(model: string, messages: readonly ChatMessage[], onToken: (token: string) => void, signal: AbortSignal, options?: CompletionOptions): Promise<CompletionStats> {
		const started = Date.now();
		const response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
			method: 'POST',
			headers: this.headers(),
			body: JSON.stringify({
				...this.body(model, messages, options),
				stream: true,
				stream_options: { include_usage: true },
			}),
			signal,
		});
		if (!response.ok || !response.body) {
			throw new Error(await describeFailure(`${this.displayName} /chat/completions`, response));
		}

		let promptTokens: number | undefined;
		let replyTokens: number | undefined;
		const calls = new OpenAiCallAccumulator();
		for await (const chunk of readEvents<IChatChunk>(response.body)) {
			const failure = errorIn(chunk);
			if (failure) {
				throw new Error(failure);
			}
			for (const fragment of chunk.choices?.[0]?.delta?.tool_calls ?? []) {
				calls.add(fragment);
			}
			const token = chunk.choices?.[0]?.delta?.content;
			if (token) {
				onToken(token);
			}
			const thought = chunk.choices?.[0]?.delta?.reasoning_content ?? chunk.choices?.[0]?.delta?.reasoning;
			if (thought) {
				options?.onThought?.(thought);
			}
			if (chunk.usage) {
				promptTokens = chunk.usage.prompt_tokens ?? promptTokens;
				replyTokens = chunk.usage.completion_tokens ?? replyTokens;
			}
		}
		for (const call of calls.finish()) {
			options?.onToolCall?.(call);
		}
		const totalMs = Date.now() - started;
		return { promptTokens, replyTokens, totalMs, replyMs: totalMs };
	}

	async complete(model: string, messages: readonly ChatMessage[], signal: AbortSignal, options?: CompletionOptions): Promise<string> {
		const response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
			method: 'POST',
			headers: this.headers(),
			body: JSON.stringify(this.body(model, messages, options)),
			signal,
		});
		if (!response.ok) {
			throw new Error(await describeFailure(`${this.displayName} /chat/completions`, response));
		}
		const data = await response.json() as IChatChunk;
		const failure = errorIn(data);
		if (failure) {
			throw new Error(failure);
		}
		return data.choices?.[0]?.message?.content ?? '';
	}

	private body(model: string, messages: readonly ChatMessage[], options: CompletionOptions | undefined): Record<string, unknown> {
		const body: Record<string, unknown> = {
			model,
			messages: toOpenAiMessages(messages),
		};
		if (options?.tools && options.tools.length > 0) {
			body.tools = toOpenAiTools(options.tools);
			body.tool_choice = options.toolChoice ?? 'auto';
		}
		if (options?.maxTokens !== undefined) {
			body.max_tokens = options.maxTokens;
		}
		if (options?.temperature !== undefined) {
			body.temperature = options.temperature;
		}
		if (options?.json === true) {
			body.response_format = { type: 'json_object' };
		} else if (options?.json && typeof options.json === 'object') {
			// The schema has to be named and closed for the strict form to be accepted at all, and a
			// server that has never heard of the strict form ignores the extra keys rather than 400s.
			body.response_format = {
				type: 'json_schema',
				json_schema: { name: 'answer', strict: true, schema: options.json },
			};
		}
		// `contextWindow` has no equivalent here, and needs none: these backends do not silently
		// truncate a prompt to a default window the way Ollama does.
		return body;
	}

	/**
	 * Whether the model takes tools.
	 *
	 * There is nothing to ask on this wire - `/models` returns ids and nothing about what they can
	 * do - so the answer is yes for everything but the handful of models known to reject the field,
	 * which is the one guess in this file and is named as one in `MODELS_WITHOUT_TOOLS`.
	 */
	async supportsTools(model: string): Promise<boolean> {
		return !looksToolless(model);
	}

	/**
	 * Whether the model can look at a picture. Yes, as far as this file can tell.
	 *
	 * There is nothing to ask here either, and unlike the local backend there is no need to guess
	 * carefully: a service on this wire that cannot read an image *says so*, with a 400 naming the
	 * model, and the panel puts that sentence on the answer. It is Ollama that fails silently -
	 * dropping the field and answering the text alone - which is why that one is asked and this one
	 * is not. A confident refusal a reader can act on beats a guess from a model id that changes
	 * every quarter.
	 */
	async supportsVision(_model: string): Promise<boolean> {
		return true;
	}
}

/** The error some of these servers put in a 200 body rather than in the status. */
function errorIn(chunk: IChatChunk): string | undefined {
	if (!chunk.error) {
		return undefined;
	}
	return typeof chunk.error === 'string' ? chunk.error : (chunk.error.message ?? 'The service refused the request.');
}
