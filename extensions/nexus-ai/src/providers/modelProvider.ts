/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Nexus Code — local-first AI model provider abstraction.
// All AI backends (Ollama, LM Studio, ...) implement this interface; the rest of the
// extension talks ONLY to ModelProvider and never to a concrete backend.

export interface ChatMessage {
	readonly role: 'system' | 'user' | 'assistant';
	readonly content: string;
}

export interface ModelInfo {
	readonly name: string;
	readonly sizeBytes?: number;
	readonly parameterSize?: string;
	readonly family?: string;
}

export interface PullProgress {
	readonly status: string;
	readonly completed?: number;
	readonly total?: number;
}

export interface ProviderStatus {
	readonly available: boolean;
	readonly baseUrl: string;
	readonly version?: string;
	readonly error?: string;
}

export interface ModelProvider {
	readonly id: string;
	readonly displayName: string;

	/** Checks whether the backend is reachable. Never throws. */
	status(): Promise<ProviderStatus>;

	/** Lists locally installed models. */
	listModels(): Promise<ModelInfo[]>;

	/** Downloads a model, reporting progress. Cancels via the signal. */
	pullModel(model: string, onProgress: (progress: PullProgress) => void, signal: AbortSignal): Promise<void>;

	/** Streams a chat completion token-by-token. Cancels via the signal. */
	chat(model: string, messages: readonly ChatMessage[], onToken: (token: string) => void, signal: AbortSignal): Promise<void>;
}
