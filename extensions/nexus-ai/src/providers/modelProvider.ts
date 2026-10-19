/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Nexus Code — local-first AI model provider abstraction.
// All AI backends (Ollama, LM Studio, ...) implement this interface; the rest of the
// extension talks ONLY to ModelProvider and never to a concrete backend.

import { ChatImage } from '../pure/images';
import { ModelPrice } from '../pure/prices';
import { UsageCounts } from '../pure/usage';
import { ToolCall, ToolDefinition } from '../pure/toolWire';

export type { ChatImage, ModelPrice, ToolCall, ToolDefinition, UsageCounts };

/**
 * One turn of the conversation.
 *
 * The tool fields are optional rather than a discriminated union on purpose: every consumer in
 * this extension is typed `ChatMessage[]` and reads `.content`, and a union would force narrowing
 * at each of them for a field most of them will never see. What a union would have bought - the
 * next role added being a compile error - is bought instead by the exhaustive switches in
 * `pure/toolWire.ts`, which is the only place a role has to be understood.
 */
export interface ChatMessage {
	readonly role: 'system' | 'user' | 'assistant' | 'tool';
	readonly content: string;
	/** On an assistant turn: the tools it asked for. */
	readonly toolCalls?: readonly ToolCall[];
	/** On a `tool` turn: which call this answers. */
	readonly toolCallId?: string;
	/** On a `tool` turn: what was called, since Ollama matches results by name and not by id. */
	readonly toolName?: string;
	/** On a `tool` turn: whether the tool reported its own failure. Not a transport failure. */
	readonly isError?: boolean;
	/**
	 * Reasoning a wire insists on seeing replayed beside the calls it made - DeepSeek V3.2 rejects
	 * an assistant turn carrying tool calls without it. Opaque, and never shown to anybody.
	 */
	readonly reasoning?: string;
	/**
	 * On a user turn: the pictures it carries.
	 *
	 * A field on the message rather than something folded into `content`, because all three wires
	 * carry an image as a thing in its own right and none of them as text - Ollama in an `images`
	 * array beside the content, the OpenAI wire and Anthropic as blocks within it. Optional, and
	 * absent rather than empty: an empty array is a content array on two of the wires, and a plain
	 * string turned into a one-element content array is a shape some gateways on the OpenAI wire
	 * reject outright.
	 */
	readonly images?: readonly ChatImage[];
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
	 * What the backend itself publishes this model costs, where it publishes anything.
	 *
	 * Carried on the model rather than looked up, for the same reason `contextTokens` is: it is a
	 * fact the backend stated about this exact name, and it outranks any table. Only OpenRouter
	 * fills it in today - it is the one service that prices its models on the list call.
	 */
	readonly price?: ModelPrice;
	/** When that price was read, as `YYYY-MM-DD`. A price about money is dated or it is a rumour. */
	readonly priceReadOn?: string;
	/**
	 * How that service was connected, where it is one: `cli` answers on a subscription somebody is
	 * already paying for, `key` bills an API account. The picker says which, because the difference
	 * between the two is a second invoice and no name in the list says it.
	 */
	readonly kind?: 'cli' | 'key';
	/**
	 * Which release of the model this name stands for, where the name is an alias that moves:
	 * Claude Code's `opus` is `5.5` today. Read out of the tool, never written down here.
	 */
	readonly version?: string;
}

export interface PullProgress {
	readonly status: string;
	readonly completed?: number;
	readonly total?: number;
}

/**
 * What the backend says about the answer it just gave.
 *
 * Every field is optional: a backend that does not report a number must leave it out rather than
 * invent one, because the point of showing these is that they are measured, and "0 tokens" and
 * "not reported" look identical on screen while meaning opposite things.
 *
 * The shape lives in `pure/usage.ts` rather than here, because the same numbers are summed across
 * the steps of a tool loop, summed again across the turns of a conversation, and turned into every
 * word the panel says about them - and none of that belongs beside an interface describing HTTP
 * backends. This file is where they are *filled in*; that file is where they mean something.
 */
export type CompletionStats = UsageCounts;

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
	/**
	 * The most time the whole answer may take, from asking to its last token. Past it the request is
	 * abandoned and the call rejects saying so, whether or not the backend would have answered.
	 *
	 * Honoured by `ModelRouter`, which every request passes through, rather than by each backend:
	 * written once per backend, it was read by none of them.
	 */
	readonly timeoutMs?: number;
	/**
	 * Where the answer must stop, whatever the model thinks. A code completion runs on into the
	 * next function unless something cuts it, and the strings that cut it belong to the model's
	 * family - so the backend that knows the family is the one that maps them.
	 */
	readonly stop?: readonly string[];
	/**
	 * How long the backend should keep the model in memory after answering. A completion asked for
	 * on every keystroke either pays the load time once or pays it every time, and that is the
	 * difference between a feature that works and one nobody leaves switched on.
	 */
	readonly keepAlive?: string;
	readonly topP?: number;
	readonly onThought?: (text: string) => void;
	/**
	 * The tools the model may ask for. Left out entirely rather than sent empty: an empty `tools`
	 * array changes how some models answer, so a turn with nothing to offer must not carry one.
	 */
	readonly tools?: readonly ToolDefinition[];
	readonly toolChoice?: 'auto' | 'none';
	/**
	 * Called once per tool the model asked for, as the answer finishes arriving.
	 *
	 * A side channel rather than a field on `CompletionStats`, for the same reason `onThought` is
	 * one: two of the three wires spell "the answer ended in tool calls" differently and the third
	 * does not say it reliably at all, so the loop counts what arrived here instead of reading a
	 * stop reason it would have to translate three ways.
	 */
	readonly onToolCall?: (call: ToolCall) => void;
	/**
	 * What the wire has counted so far, each time it says anything new about it.
	 *
	 * A side channel rather than the return value, for a reason measured in a running window: Agent
	 * mode **aborts** a request the moment one whole tool call has arrived, so that nothing the model
	 * writes after it is ever read. An aborted request throws, so its counts never reach the caller -
	 * and in a twelve-step run that is eleven requests reporting nothing and only the last one, the
	 * cheapest, being counted. Measured against `qwen2.5-coder:7b` on a two-file project: three
	 * requests, two of them cut, and the turn reported 981 prompt tokens when it had read far more.
	 *
	 * What each wire can say when it is cut off differs and that is the whole value of this: Anthropic
	 * reports the prompt on `message_start`, before a tool call could possibly have finished, so the
	 * expensive half of an agent step is counted even when the step is cut. Ollama says nothing until
	 * it is done, so a cut step there genuinely counted nothing - and is reported as a request that
	 * counted nothing, never as a zero.
	 *
	 * Called with the running total for *this request*, not with what changed, so a caller that keeps
	 * the last one has the whole of it.
	 */
	readonly onUsage?: (counts: UsageCounts) => void;
}

export interface EmbedOptions {
	/**
	 * How much text the model will read. Sent on every call because Ollama pins some embedders far
	 * below what they were trained for - its `nomic-embed-text` is capped at 2048 tokens against
	 * the model's own 8192 - and a passage over the cap is an error rather than a short answer.
	 */
	readonly contextWindow?: number;
	/** Cut an over-long passage rather than refusing it. There is nothing useful to do with a refusal. */
	readonly truncate?: boolean;
	readonly keepAlive?: string;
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

	/**
	 * Fills the gap between two halves of a file, streaming what it writes.
	 *
	 * Optional because most backends cannot do it at all: filling a hole is not answering a
	 * question, it is a mode the model itself had to be trained for. A backend that leaves this
	 * out is simply never asked - which is also what keeps a half-written line on this machine,
	 * since nothing routes a completion to a service that has no `infill`.
	 *
	 * Streaming rather than one reply is not a preference. The useful part of a completion is its
	 * first line, and that arrives in a fraction of the time the whole answer takes - measured on
	 * this machine against `qwen2.5-coder:1.5b`: 330ms to the first token, 470ms to the first
	 * line, 1.7s to the last one. The filters that cut a completion short have to run while it is
	 * still being written, or the reader waits for text that was going to be thrown away.
	 */
	infill?(model: string, prefix: string, suffix: string, onToken: (token: string) => void, signal: AbortSignal, options?: CompletionOptions): Promise<CompletionStats>;

	/**
	 * Carries on writing a prompt as it was given, with no template put round it.
	 *
	 * Optional, and only the local backend has one: it exists for a model trained on a prompt
	 * format of its own, which is a model somebody installed on this machine. A backend without it
	 * is never asked.
	 */
	generate?(model: string, prompt: string, onToken: (token: string) => void, signal: AbortSignal, options?: CompletionOptions): Promise<CompletionStats>;

	/** Whether that model can fill a hole - measured against the backend, never guessed from the name. */
	canInfill?(model: string): Promise<boolean>;

	/**
	 * Turns pieces of text into vectors, in the order they were given.
	 *
	 * Optional for the same reason `infill` is, and refused rather than approximated by anything
	 * that cannot do it. The whole array goes in one request because a backend that takes a batch
	 * is enormously faster at a batch than at the same texts one at a time, and because the index
	 * this feeds has tens of thousands of them to get through.
	 *
	 * The vectors come back as they came from the model, which is not necessarily unit length: the
	 * caller normalises. Trusting a documented promise about that is how a similarity search ends
	 * up ranking by vector magnitude.
	 */
	embed?(model: string, texts: readonly string[], signal: AbortSignal, options?: EmbedOptions): Promise<Float32Array[]>;

	/** Whether that model produces vectors - asked of the backend, in the same way as `canInfill`. */
	canEmbed?(model: string): Promise<boolean>;

	/**
	 * Whether that model can be handed tools.
	 *
	 * Optional and asked rather than assumed, exactly as `canInfill` is. Ollama answers it from the
	 * template it loaded (`/api/show` lists `tools` among the capabilities); the remote wires answer
	 * from what their service supports; and a backend that runs its own tool loop - the signed-in
	 * CLIs - answers false, because handing it ours is not something it can do.
	 */
	supportsTools?(model: string): Promise<boolean>;

	/**
	 * Whether that model can look at a picture.
	 *
	 * Optional and asked rather than assumed, exactly as `supportsTools` is. Measured against Ollama
	 * 0.32.15: handing `qwen2.5-coder:7b` an image is **HTTP 400, "Multimodal data provided, but
	 * model does not support multimodal requests."** - so the failure is loud, and what asking buys
	 * is not safety but a sentence somebody can act on. The reader who pasted a screenshot needs to
	 * be told which models can read one and where to get one, and they need it before the question
	 * goes out rather than after; a jargon phrase from a server is neither.
	 *
	 * A backend that leaves this out is treated as unable, and the panel says so before it sends.
	 */
	supportsVision?(model: string): Promise<boolean>;

	/** How many tokens the model itself can hold, as the backend reports it. */
	contextLimit?(model: string): Promise<number | undefined>;
}
