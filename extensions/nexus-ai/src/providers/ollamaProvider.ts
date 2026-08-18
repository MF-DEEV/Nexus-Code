/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Nexus Code — Ollama implementation of ModelProvider.
// This is the ONLY file that knows about Ollama's HTTP API and its base URL.

import { ChatMessage, CompletionOptions, CompletionStats, ModelInfo, ModelProvider, ProviderStatus, PullProgress } from './modelProvider';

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

interface IOllamaChatChunk {
	readonly message?: { readonly content?: string; readonly thinking?: string };
	readonly done?: boolean;
	readonly error?: string;
	/** Durations arrive in nanoseconds on the final chunk only. */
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
			body: JSON.stringify({ model, messages, stream: true, ...toOllamaOptions(options) }),
			signal,
		});
		if (!response.ok || !response.body) {
			throw new Error(await describeFailure('/api/chat', response));
		}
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
			if (chunk.done) {
				return statsFrom(chunk);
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
			body: JSON.stringify({ model, messages, stream: false, ...toOllamaOptions(options) }),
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
function statsFrom(chunk: IOllamaChatChunk): CompletionStats {
	return {
		promptTokens: chunk.prompt_eval_count,
		replyTokens: chunk.eval_count,
		replyMs: millis(chunk.eval_duration),
		totalMs: millis(chunk.total_duration),
		loadMs: millis(chunk.load_duration),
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
	if (Object.keys(modelOptions).length > 0) {
		body.options = modelOptions;
	}
	return body;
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
