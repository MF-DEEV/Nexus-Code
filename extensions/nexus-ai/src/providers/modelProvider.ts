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
	/** `Q4_K_M`, `F16`. How much precision was traded away for size. */
	readonly quantisation?: string;
	/** How many tokens the model can hold at once, where the backend says. */
	readonly contextTokens?: number;
	/**
	 * True for a model that answers somewhere else. Nothing routes on this - the router reads the
	 * name - but a question leaving the machine is the one thing about a model a person must be able
	 * to see before they ask it, so it is carried rather than inferred from the name in the panel.
	 */
	readonly remote?: boolean;
	/** What answers it, as the reader connected it: `Anthropic`, `Claude Code CLI`. */
	readonly via?: string;
	/**
	 * How that service was connected, where it is one: `cli` answers on a subscription somebody is
	 * already paying for, `key` bills an API account. The picker says which, because the difference
	 * between the two is a second invoice and no name in the list says it.
	 */
	readonly kind?: 'cli' | 'key';
}

export interface PullProgress {
	readonly status: string;
	readonly completed?: number;
	readonly total?: number;
}

/**
 * What the backend says about the answer it just gave. Every field is optional: a backend that
 * does not report a number must leave it out rather than invent one, because the point of showing
 * these is that they are measured. Nothing depends on them - they are for the reader, who is
 * running this model on their own machine and can feel every one of these numbers.
 */
export interface CompletionStats {
	/** Tokens of prompt the model had to read, context included. */
	readonly promptTokens?: number;
	readonly replyTokens?: number;
	/** Milliseconds spent generating the reply, excluding loading and reading the prompt. */
	readonly replyMs?: number;
	/** Milliseconds from asking to done, which is what the person actually waited. */
	readonly totalMs?: number;
	/** Milliseconds spent loading the model into memory, which only the first question pays. */
	readonly loadMs?: number;
}

export interface ProviderStatus {
	readonly available: boolean;
	readonly baseUrl: string;
	readonly version?: string;
	readonly error?: string;
}

/** A JSON Schema constraining the reply. Deliberately untyped: it is passed through verbatim. */
export type JsonSchema = Record<string, unknown>;

/**
 * Backend-neutral knobs. A provider maps what it can and ignores the rest — nothing here may
 * leak the shape of one backend's HTTP API into the abstraction.
 */
export interface CompletionOptions {
	/** true asks for any JSON; a schema constrains the reply to that shape. */
	readonly json?: boolean | JsonSchema;
	readonly temperature?: number;
	/** Context window in tokens. Backends may need to reload the model to change it. */
	readonly contextWindow?: number;
	/**
	 * The most tokens an answer may run to. Not a length preference: a small model that starts
	 * repeating itself will do so until somebody notices, and this is where that stops.
	 */
	readonly maxTokens?: number;
	readonly timeoutMs?: number;
	readonly onThought?: (text: string) => void;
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
	chat(model: string, messages: readonly ChatMessage[], onToken: (token: string) => void, signal: AbortSignal, options?: CompletionOptions): Promise<CompletionStats>;

	/** One non-streamed reply. Used when the caller needs the whole answer before acting on it. */
	complete(model: string, messages: readonly ChatMessage[], signal: AbortSignal, options?: CompletionOptions): Promise<string>;
}
