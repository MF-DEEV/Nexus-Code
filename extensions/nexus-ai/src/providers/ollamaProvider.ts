/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Nexus Code — Ollama implementation of ModelProvider.
// This is the ONLY file that knows about Ollama's HTTP API and its base URL.

import { ChatMessage, ModelInfo, ModelProvider, ProviderStatus, PullProgress } from './modelProvider';

interface IOllamaTagsResponse {
	readonly models?: ReadonlyArray<{
		readonly name: string;
		readonly size?: number;
		readonly details?: { readonly parameter_size?: string; readonly family?: string };
	}>;
}

interface IOllamaChatChunk {
	readonly message?: { readonly content?: string };
	readonly done?: boolean;
	readonly error?: string;
}

interface IOllamaPullChunk {
	readonly status?: string;
	readonly completed?: number;
	readonly total?: number;
	readonly error?: string;
}

export class OllamaProvider implements ModelProvider {

	readonly id = 'ollama';
	readonly displayName = 'Ollama';

	constructor(private readonly getBaseUrl: () => string) { }

	private get baseUrl(): string {
		return this.getBaseUrl().replace(/\/+$/, '');
	}

	async status(): Promise<ProviderStatus> {
		const baseUrl = this.baseUrl;
		try {
			const response = await fetch(`${baseUrl}/api/version`, { signal: AbortSignal.timeout(3000) });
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
		const response = await fetch(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(5000) });
		if (!response.ok) {
			throw new Error(`Ollama /api/tags failed: HTTP ${response.status}`);
		}
		const data = await response.json() as IOllamaTagsResponse;
		return (data.models ?? []).map(model => ({
			name: model.name,
			sizeBytes: model.size,
			parameterSize: model.details?.parameter_size,
			family: model.details?.family,
		}));
	}

	async pullModel(model: string, onProgress: (progress: PullProgress) => void, signal: AbortSignal): Promise<void> {
		const response = await fetch(`${this.baseUrl}/api/pull`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ model, stream: true }),
			signal,
		});
		if (!response.ok || !response.body) {
			throw new Error(`Ollama /api/pull failed: HTTP ${response.status}`);
		}
		for await (const chunk of this.readNdjson<IOllamaPullChunk>(response.body)) {
			if (chunk.error) {
				throw new Error(chunk.error);
			}
			onProgress({ status: chunk.status ?? '', completed: chunk.completed, total: chunk.total });
		}
	}

	async chat(model: string, messages: readonly ChatMessage[], onToken: (token: string) => void, signal: AbortSignal): Promise<void> {
		const response = await fetch(`${this.baseUrl}/api/chat`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ model, messages, stream: true }),
			signal,
		});
		if (!response.ok || !response.body) {
			throw new Error(`Ollama /api/chat failed: HTTP ${response.status}`);
		}
		for await (const chunk of this.readNdjson<IOllamaChatChunk>(response.body)) {
			if (chunk.error) {
				throw new Error(chunk.error);
			}
			const token = chunk.message?.content;
			if (token) {
				onToken(token);
			}
			if (chunk.done) {
				return;
			}
		}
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
		const rest = buffered.trim();
		if (rest.length > 0) {
			yield JSON.parse(rest) as T;
		}
	}
}
