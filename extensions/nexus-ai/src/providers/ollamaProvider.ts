/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Nexus Code — Ollama implementation of ModelProvider.
// This is the ONLY file that knows about Ollama's HTTP API and its base URL.

import { ChatMessage, CompletionOptions, CompletionStats, EmbedOptions, ModelInfo, ModelProvider, ProviderStatus, PullProgress } from './modelProvider';
import { canEmbedFromShow, canInfillFromShow, contextLimitFromShow, IOllamaShowResponse, toolsFromShow, visionFromShow } from '../pure/fimFamilies';
import { ollamaCall, toOllamaMessages, toOllamaTools } from '../pure/toolWire';

interface IOllamaTagsResponse {
	readonly models?: ReadonlyArray<{
		readonly name: string;
		readonly size?: number;
		readonly details?: {
			readonly parameter_size?: string;
			readonly family?: string;
			readonly quantization_level?: string;
			readonly context_length?: number;
		};
	}>;
}

interface IOllamaToolCall {
	readonly function?: { readonly name?: string; readonly arguments?: unknown };
}

interface IOllamaChatChunk {
	readonly message?: {
		readonly content?: string;
		readonly thinking?: string;
		/**
		 * A whole call per chunk, with `arguments` already an object - not fragments to join, and
		 * not a JSON string, which is what the OpenAI wire sends. Some builds send a string all the
		 * same, so both are read.
		 */
		readonly tool_calls?: readonly IOllamaToolCall[];
	};
	readonly done?: boolean;
	readonly error?: string;
	/** Durations arrive in nanoseconds on the final chunk only. */
	readonly total_duration?: number;
	readonly load_duration?: number;
	readonly prompt_eval_count?: number;
	readonly eval_count?: number;
	readonly eval_duration?: number;
}

/**
 * `/api/generate` answers with `response`, not `message.content`. Reading the chat shape here
 * yields an empty string on every chunk and a completion that never appears.
 */
interface IOllamaGenerateChunk {
	readonly response?: string;
	readonly done?: boolean;
	readonly done_reason?: string;
	readonly error?: string;
	readonly total_duration?: number;
	readonly load_duration?: number;
	readonly prompt_eval_count?: number;
	readonly eval_count?: number;
	readonly eval_duration?: number;
}

interface IOllamaPullChunk {
	readonly status?: string;
	readonly completed?: number;
	readonly total?: number;
	readonly error?: string;
}

/** Schema-valued `format` landed in Ollama 0.5.0; older servers reject the object outright. */
const MIN_SCHEMA_FORMAT_VERSION = [0, 5, 0];

export class OllamaProvider implements ModelProvider {

	readonly id = 'ollama';
	readonly displayName = 'Ollama';

	/** `/api/show` per model, kept for the session. Promises, so two callers share one request. */
	private readonly shown = new Map<string, Promise<IOllamaShowResponse | undefined>>();

	/**
	 * `fetch` and the timeouts are injected because they cannot be faked from outside:
	 * AbortSignal.timeout ignores fake timers, and a test that forgot to pass a fake would
	 * silently talk to a real Ollama on localhost and pass for the wrong reason.
	 */
	constructor(
		private readonly getBaseUrl: () => string,
		private readonly fetchImpl: typeof fetch = fetch,
		private readonly timeouts: { status: number; list: number } = { status: 3000, list: 5000 },
	) { }

	private get baseUrl(): string {
		return this.getBaseUrl().replace(/\/+$/, '');
	}

	async status(): Promise<ProviderStatus> {
		const baseUrl = this.baseUrl;
		try {
			const response = await this.fetchImpl(`${baseUrl}/api/version`, { signal: AbortSignal.timeout(this.timeouts.status) });
			if (!response.ok) {
				return { available: false, baseUrl, error: `HTTP ${response.status}` };
			}
			const data = await response.json() as { version?: string };
			return { available: true, baseUrl, version: data.version };
		} catch (error) {
			return { available: false, baseUrl, error: error instanceof Error ? error.message : String(error) };
		}
	}

	async listModels(): Promise<ModelInfo[]> {
		const response = await this.fetchImpl(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(this.timeouts.list) });
		if (!response.ok) {
			throw new Error(await describeFailure('/api/tags', response));
		}
		const data = await response.json() as IOllamaTagsResponse;
		return (data.models ?? []).map(model => ({
			name: model.name,
			sizeBytes: model.size,
			parameterSize: model.details?.parameter_size,
			family: model.details?.family,
			quantisation: model.details?.quantization_level,
			contextTokens: model.details?.context_length,
		}));
	}

	async pullModel(model: string, onProgress: (progress: PullProgress) => void, signal: AbortSignal): Promise<void> {
		const response = await this.fetchImpl(`${this.baseUrl}/api/pull`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ model, stream: true }),
			signal,
		});
		if (!response.ok || !response.body) {
			throw new Error(await describeFailure('/api/pull', response));
		}
		for await (const chunk of this.readNdjson<IOllamaPullChunk>(response.body)) {
			if (chunk.error) {
				throw new Error(chunk.error);
			}
			onProgress({ status: chunk.status ?? '', completed: chunk.completed, total: chunk.total });
		}
	}

	async chat(model: string, messages: readonly ChatMessage[], onToken: (token: string) => void, signal: AbortSignal, options?: CompletionOptions): Promise<CompletionStats> {
		const response = await this.fetchImpl(`${this.baseUrl}/api/chat`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ model, messages: toOllamaMessages(messages), stream: true, ...toOllamaOptions(options) }),
			signal,
		});
		if (!response.ok || !response.body) {
			throw new Error(await describeFailure('/api/chat', response));
		}
		let called = 0;
		for await (const chunk of this.readNdjson<IOllamaChatChunk>(response.body)) {
			if (chunk.error) {
				throw new Error(chunk.error);
			}
			const token = chunk.message?.content;
			if (token) {
				onToken(token);
			}
			const thought = chunk.message?.thinking;
			if (thought) {
				options?.onThought?.(thought);
			}
			for (const raw of chunk.message?.tool_calls ?? []) {
				const call = ollamaCall(raw, called);
				if (call) {
					called++;
					options?.onToolCall?.(call);
				}
			}
			if (chunk.done) {
				const stats = statsFrom(chunk);
				// Passed on as well as returned. This server says nothing about what it counted until
				// this chunk, so an agent step cut off before it arrives has genuinely counted nothing
				// - which is what the caller then reports, rather than a zero.
				options?.onUsage?.(stats);
				return stats;
			}
		}
		// A stream that stopped without saying it was done answered as much as it answered; there is
		// nothing measured to report, and inventing a number would be worse than showing none.
		return {};
	}

	async complete(model: string, messages: readonly ChatMessage[], signal: AbortSignal, options?: CompletionOptions): Promise<string> {
		const response = await this.fetchImpl(`${this.baseUrl}/api/chat`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ model, messages: toOllamaMessages(messages), stream: false, ...toOllamaOptions(options) }),
			signal,
		});
		if (!response.ok) {
			throw new Error(await describeFailure('/api/chat', response));
		}
		const data = await response.json() as IOllamaChatChunk;
		if (data.error) {
			throw new Error(data.error);
		}
		return data.message?.content ?? '';
	}

	/**
	 * Fills the hole between two halves of a file.
	 *
	 * Ollama applies the model's own FIM template - we hand it the two halves and never write
	 * `<|fim_prefix|>` ourselves, because every family spells those differently and the server
	 * already knows which family it loaded. That is also why `raw` is never set: raw and `suffix`
	 * are mutually exclusive there, and raw would mean building the tokens by hand again.
	 *
	 * Neither half may be empty, and this is the one thing about this endpoint that has to be
	 * said out loud. Ollama decides between filling a hole and holding a conversation by testing
	 * `Prompt != "" && Suffix != ""`; an empty half silently drops the request onto the chat
	 * template. Measured here against `qwen2.5-coder:1.5b` on a real file, an empty suffix turned
	 * a completion into a JSON blob describing the function - no error, no warning, just prose
	 * where code should be. A cursor at the end of a file is the ordinary way to arrive there.
	 */
	async infill(model: string, prefix: string, suffix: string, onToken: (token: string) => void, signal: AbortSignal, options?: CompletionOptions): Promise<CompletionStats> {
		return this.generateFrom({ model, prompt: nonEmpty(prefix), suffix: nonEmpty(suffix) }, onToken, signal, options);
	}

	/**
	 * Carries on writing a prompt exactly as it was given, with no template around it.
	 *
	 * For a model trained on a format of its own rather than on chat or on fill-in-the-middle:
	 * Sweep's next-edit model reads `<|file_sep|>` sections and writes the next one, and any
	 * template Ollama put round that prompt would be a different question. `raw` is what says so,
	 * and it is also why there is no `suffix` here - the two cannot be sent together.
	 */
	async generate(model: string, prompt: string, onToken: (token: string) => void, signal: AbortSignal, options?: CompletionOptions): Promise<CompletionStats> {
		return this.generateFrom({ model, prompt, raw: true }, onToken, signal, options);
	}

	private async generateFrom(request: { model: string; prompt: string; suffix?: string; raw?: true }, onToken: (token: string) => void, signal: AbortSignal, options?: CompletionOptions): Promise<CompletionStats> {
		const response = await this.fetchImpl(`${this.baseUrl}/api/generate`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				...request,
				stream: true,
				...toOllamaOptions(options),
			}),
			signal,
		});
		if (!response.ok || !response.body) {
			throw new Error(await describeFailure('/api/generate', response));
		}
		for await (const chunk of this.readNdjson<IOllamaGenerateChunk>(response.body)) {
			if (chunk.error) {
				throw new Error(chunk.error);
			}
			if (chunk.response) {
				onToken(chunk.response);
			}
			if (chunk.done) {
				const stats = statsFrom(chunk);
				options?.onUsage?.(stats);
				return stats;
			}
		}
		return {};
	}

	/**
	 * Whether the model can fill a hole, asked of the server rather than guessed from the name.
	 *
	 * There is no reading a name for this. `qwen2.5-coder:1.5b` can and `qwen3-coder:30b` cannot;
	 * `codellama:7b-code` can and `codellama:7b` cannot; `deepseek-coder-v2` can and
	 * `deepseek-coder` cannot. Ollama derives the capability from the template it actually loaded,
	 * and answers with it, so that is what is asked.
	 */
	async canInfill(model: string): Promise<boolean> {
		return canInfillFromShow(await this.show(model));
	}

	/**
	 * Vectors for a batch of passages, in the order they were given.
	 *
	 * `/api/embed` takes an array and answers with an array, which is the whole reason to use it
	 * over the older singular endpoint: the index behind this has tens of thousands of passages to
	 * get through and a request each would be dominated by round trips.
	 *
	 * `truncate` is on because the alternative is worse. Ollama pins some embedders well below what
	 * they were trained for - its `nomic-embed-text` runs at 2048 tokens against the model's own
	 * 8192 - and without this an over-long passage fails the whole batch with "input length exceeds
	 * the context length" rather than being cut. Chunks arrive far below either number anyway; this
	 * is for the one that does not.
	 *
	 * The row count is checked against what was asked for. A short answer would otherwise shift
	 * every vector after it by one, which is an index that is confidently and permanently wrong
	 * about which passage is which, with nothing on screen to say so.
	 */
	async embed(model: string, texts: readonly string[], signal: AbortSignal, options?: EmbedOptions): Promise<Float32Array[]> {
		if (texts.length === 0) {
			return [];
		}
		const response = await this.fetchImpl(`${this.baseUrl}/api/embed`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				model,
				input: [...texts],
				truncate: options?.truncate ?? true,
				keep_alive: options?.keepAlive,
				options: options?.contextWindow ? { num_ctx: options.contextWindow } : undefined,
			}),
			signal,
		});
		if (!response.ok) {
			throw new Error(await describeFailure('/api/embed', response));
		}
		const body = await response.json() as { embeddings?: number[][]; error?: string };
		if (body.error) {
			throw new Error(body.error);
		}
		const embeddings = body.embeddings ?? [];
		if (embeddings.length !== texts.length) {
			throw new Error(`Asked ${model} for ${texts.length} vectors and got ${embeddings.length}.`);
		}
		return embeddings.map(one => Float32Array.from(one));
	}

	/** Whether the model produces vectors, asked of the server rather than guessed from the name. */
	async canEmbed(model: string): Promise<boolean> {
		return canEmbedFromShow(await this.show(model));
	}

	async contextLimit(model: string): Promise<number | undefined> {
		return contextLimitFromShow(await this.show(model));
	}

	/**
	 * Whether the model can be handed tools, asked of the server for the same reason `canInfill` is.
	 *
	 * Ollama derives this from the template it loaded and lists it among the model's capabilities,
	 * and there is no reading it off a name: `qwen2.5-coder` and `qwen3` share a maker and disagree.
	 * It rides the same `/api/show` cache, and inherits its rule that a failed read is not kept.
	 */
	async supportsTools(model: string): Promise<boolean> {
		return toolsFromShow(await this.show(model));
	}

	/**
	 * Whether the model can look at a picture, asked of the server for the same reason as the rest.
	 *
	 * Asked rather than tried. Trying it does fail loudly - measured on 0.32.15, `qwen2.5-coder:7b`
	 * with an image attached is HTTP 400, "Multimodal data provided, but model does not support
	 * multimodal requests." - but that sentence names no way out, and it arrives after the question
	 * was sent. Asked first, the panel can say which models read a picture and offer to install one.
	 * Rides the same `/api/show` cache, and inherits its rule that a failed read is not kept.
	 */
	async supportsVision(model: string): Promise<boolean> {
		return visionFromShow(await this.show(model));
	}

	/**
	 * What the server says about a model, asked once per model and then remembered.
	 *
	 * Remembered because a model's template and its architecture do not change under a fixed name,
	 * and this sits on the path a keystroke takes. **An answer that never came is not remembered**,
	 * though, and that distinction is the whole of it: caching a failure would mean a server that
	 * was briefly down leaves every model on the machine marked as unable to fill a hole, for the
	 * rest of the session, with no way back short of reloading the window.
	 */
	private async show(model: string): Promise<IOllamaShowResponse | undefined> {
		const known = this.shown.get(model);
		if (known !== undefined) {
			return known;
		}
		const pending = (async () => {
			const response = await this.fetchImpl(`${this.baseUrl}/api/show`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ model }),
				signal: AbortSignal.timeout(this.timeouts.list),
			});
			return response.ok ? await response.json() as IOllamaShowResponse : undefined;
		})().catch(() => {
			// A server that could not be reached has not answered anything, so nothing is kept.
			// Caching this would leave every model marked unable to fill a hole until the window
			// is reloaded. A server that answers 404 has answered, and that is remembered.
			this.shown.delete(model);
			return undefined;
		});
		this.shown.set(model, pending);
		return pending;
	}

	/** Parses a newline-delimited JSON stream. */
	private async *readNdjson<T>(body: ReadableStream<Uint8Array>): AsyncGenerator<T> {
		const decoder = new TextDecoder();
		let buffered = '';
		for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
			buffered += decoder.decode(chunk, { stream: true });
			let newlineIndex = buffered.indexOf('\n');
			while (newlineIndex >= 0) {
				const line = buffered.slice(0, newlineIndex).trim();
				buffered = buffered.slice(newlineIndex + 1);
				if (line.length > 0) {
					yield JSON.parse(line) as T;
				}
				newlineIndex = buffered.indexOf('\n');
			}
		}
		buffered += decoder.decode(); // flush any half-decoded multi-byte character
		const rest = buffered.trim();
		if (rest.length > 0) {
			// A stream cut mid-object is a truncated answer, not a bug worth a stack trace.
			try {
				yield JSON.parse(rest) as T;
			} catch {
				return;
			}
		}
	}
}

/** Nanoseconds to milliseconds, and only where a number was actually reported. */
function millis(nanoseconds: number | undefined): number | undefined {
	return typeof nanoseconds === 'number' && nanoseconds > 0 ? Math.round(nanoseconds / 1e6) : undefined;
}

/** What the final chunk measured, in the neutral shape. Nothing here is filled in by guessing. */
function statsFrom(chunk: IOllamaChatChunk | IOllamaGenerateChunk): CompletionStats {
	return {
		promptTokens: chunk.prompt_eval_count,
		replyTokens: chunk.eval_count,
		replyMs: millis(chunk.eval_duration),
		totalMs: millis(chunk.total_duration),
		loadMs: millis(chunk.load_duration),
		requests: 1,
		counted: chunk.prompt_eval_count === undefined && chunk.eval_count === undefined ? 0 : 1,
	};
}

/**
 * Maps the backend-neutral options onto Ollama's request body. `json: true` becomes the string
 * "json" — the boolean is rejected with HTTP 500 by the server.
 */
function toOllamaOptions(options: CompletionOptions | undefined): Record<string, unknown> {
	if (!options) {
		return {};
	}
	const body: Record<string, unknown> = {};
	if (options.json === true) {
		body.format = 'json';
	} else if (options.json && typeof options.json === 'object') {
		body.format = options.json;
	}
	const modelOptions: Record<string, unknown> = {};
	if (options.temperature !== undefined) {
		modelOptions.temperature = options.temperature;
	}
	if (options.maxTokens !== undefined) {
		modelOptions.num_predict = options.maxTokens;
	}
	if (options.contextWindow !== undefined) {
		modelOptions.num_ctx = options.contextWindow;
	}
	if (options.topP !== undefined) {
		modelOptions.top_p = options.topP;
	}
	if (options.stop && options.stop.length > 0) {
		modelOptions.stop = [...options.stop];
	}
	if (Object.keys(modelOptions).length > 0) {
		body.options = modelOptions;
	}
	// Top level rather than inside `options`: Ollama reads it off the request, not the model.
	if (options.keepAlive !== undefined) {
		body.keep_alive = options.keepAlive;
	}
	// Left out entirely when there is nothing to offer. An empty `tools` array is not the same as
	// no tools: it changes how some models answer, for a turn that had none to give them.
	if (options.tools && options.tools.length > 0) {
		body.tools = toOllamaTools(options.tools);
	}
	return body;
}

/**
 * A half of a file that is empty becomes a newline.
 *
 * Not a nicety: Ollama tests both halves for emptiness to decide whether this is a fill at all,
 * so an empty one turns a code completion into a chat answer with nothing said about it.
 */
function nonEmpty(half: string): string {
	return half.length > 0 ? half : '\n';
}

/**
 * Ollama explains itself in the response body — "invalid format", "json schema conversion
 * failed", "cannot unmarshal object into ... of type string" for a server too old for schema
 * output. Reporting only the status code turns every one of those into the same dead end.
 */
async function describeFailure(endpoint: string, response: Response): Promise<string> {
	let detail = '';
	try {
		const text = (await response.text()).trim();
		if (text) {
			try {
				const parsed = JSON.parse(text) as { error?: unknown };
				detail = typeof parsed.error === 'string' ? parsed.error : text;
			} catch {
				detail = text;
			}
		}
	} catch {
		// body already consumed or unreadable — the status alone will have to do
	}
	return `Ollama ${endpoint} failed: HTTP ${response.status}${detail ? ` — ${detail.slice(0, 300)}` : ''}`;
}

/** True when the server is new enough for a JSON Schema in `format`. */
export function supportsSchemaFormat(version: string | undefined): boolean {
	if (!version) {
		return false;
	}
	const parts = version.split('.').map(part => Number.parseInt(part, 10));
	if (parts.some(part => !Number.isFinite(part)) || parts.length < 3) {
		return false;
	}
	for (let index = 0; index < 3; index++) {
		if (parts[index] !== MIN_SCHEMA_FORMAT_VERSION[index]) {
			return parts[index] > MIN_SCHEMA_FORMAT_VERSION[index];
		}
	}
	return true;
}
