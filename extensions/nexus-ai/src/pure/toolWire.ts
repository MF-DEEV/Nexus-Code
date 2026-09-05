/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// One shape for a tool and one for a call, and three translations of them onto the wires the
// backends actually speak.
//
// The translations live here rather than in the providers because they are where the money is: the
// three wires disagree about nearly everything, and every one of those disagreements is a bug that
// type-checks perfectly and fails only as "the model forgot it called a tool".
//
// The disagreements, measured against the published shapes:
//
// Ollama sends a whole tool call in one chunk with `arguments` already parsed into an object, and
// answers a result with `{role:'tool', tool_name, content}` - no id anywhere on the wire.
//
// The OpenAI wire streams a call in fragments keyed by `index`, with `arguments` as string pieces
// to concatenate, and answers with `{role:'tool', tool_call_id, content}`.
//
// Anthropic streams `content_block_start`(tool_use) then `input_json_delta.partial_json` then
// `content_block_stop`, keyed by the event index, and a result is a *user* turn holding
// `tool_result` blocks - which merge, when several calls were made at once.
//
// So the id a call is matched by is ours, not the wire's. Matching by position instead is what
// silently mispairs results the moment a model asks for two things at once.

import { ChatImage, dataUrl } from './images';

/** A tool as it is offered to a model. `name` is qualified; see `toolNames.ts`. */
export interface ToolDefinition {
	readonly name: string;
	readonly description: string;
	readonly inputSchema: Record<string, unknown>;
	/** The MCP server it came from, for the card and for the policy. */
	readonly server: string;
	/** As the reader named that server. */
	readonly serverName: string;
	/**
	 * What the server itself calls this tool. Carried rather than split back out of `name`,
	 * because a name too long for the wire is shortened and cannot be split back - and a call
	 * placed against a shortened name would reach a tool that does not exist.
	 */
	readonly tool: string;
	readonly annotations?: ToolAnnotations;
}

export interface ToolAnnotations {
	readonly readOnlyHint?: boolean;
	readonly destructiveHint?: boolean;
	readonly openWorldHint?: boolean;
	/** Whether the server declared any hints at all. An absent hint is not a safe hint. */
	readonly declared?: boolean;
}

export interface ToolCall {
	/**
	 * Ours, and unique for the session rather than for the request. The wires disagree about
	 * whether an id exists at all, and each of them counts from one per request - so a turn that
	 * asks for tools twice produces `call_1` twice, and everything keyed on the id collides. The
	 * loop re-mints these; nothing should rely on what a wire called a call.
	 */
	readonly id: string;
	readonly name: string;
	/** Always a parsed object. A wire that sends a string is parsed before it gets here. */
	readonly input: Record<string, unknown>;
	/** What the wire actually sent, for the card and for a call that would not parse. */
	readonly rawInput: string;
}

/**
 * A model that has no tool API at all. Not read from a name anywhere else - this is the one place
 * a guess is made, and it is made because there is nothing to ask: `deepseek-reasoner` is served
 * over a wire with a `tools` field it rejects, and there is no endpoint that says so.
 */
export const MODELS_WITHOUT_TOOLS: readonly RegExp[] = [/^deepseek-reasoner$/i];

export function looksToolless(model: string): boolean {
	return MODELS_WITHOUT_TOOLS.some(one => one.test(model));
}

/**
 * Whatever the wire sent, as an object.
 *
 * Ollama sends an object, the OpenAI wire a string, Anthropic a string built from deltas - and a
 * tool taking no arguments sends Anthropic nothing at all, which must be `{}` rather than a parse
 * failure that loses the call.
 */
export function parseToolInput(raw: unknown): Record<string, unknown> {
	if (raw === undefined || raw === null || raw === '') {
		return {};
	}
	if (typeof raw === 'object') {
		return raw as Record<string, unknown>;
	}
	if (typeof raw !== 'string') {
		return {};
	}
	try {
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
	} catch {
		return {};
	}
}

export function rawOf(raw: unknown): string {
	if (typeof raw === 'string') {
		return raw;
	}
	if (raw === undefined || raw === null) {
		return '';
	}
	try {
		return JSON.stringify(raw);
	} catch {
		return '';
	}
}

// ---------------------------------------------------------------------------------------------
// Tool definitions, per wire.

export function toOpenAiTools(tools: readonly ToolDefinition[]): unknown[] {
	return tools.map(tool => ({
		type: 'function',
		function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
	}));
}

/** Ollama takes the OpenAI shape. Kept as its own name so a divergence has somewhere to land. */
export function toOllamaTools(tools: readonly ToolDefinition[]): unknown[] {
	return toOpenAiTools(tools);
}

/** Anthropic says `input_schema`, and has no `type: 'function'` wrapper for a custom tool. */
export function toAnthropicTools(tools: readonly ToolDefinition[]): unknown[] {
	return tools.map(tool => ({ name: tool.name, description: tool.description, input_schema: tool.inputSchema }));
}

// ---------------------------------------------------------------------------------------------
// Messages, per wire. Each is an exhaustive switch over `role`, so the next role added is a
// compile error rather than a turn that quietly goes missing.

/** The message shape these functions translate. Structurally what `ChatMessage` is. */
export interface WireMessage {
	readonly role: 'system' | 'user' | 'assistant' | 'tool';
	readonly content: string;
	readonly toolCalls?: readonly ToolCall[];
	readonly toolCallId?: string;
	readonly toolName?: string;
	readonly isError?: boolean;
	readonly reasoning?: string;
	/** On a user turn: the pictures it carries. Every wire spells these differently too. */
	readonly images?: readonly ChatImage[];
}

function never(role: never): never {
	throw new Error(`unhandled role ${String(role)}`);
}

export function toOllamaMessages(messages: readonly WireMessage[]): unknown[] {
	return messages.map(message => {
		switch (message.role) {
			case 'system':
				return { role: 'system', content: message.content };
			case 'user':
				// `images` is a sibling of `content`, holding bare base64 - no data URL, no media
				// type, no wrapper. Ollama passes the strings to the vision projector as they are,
				// so a `data:image/png;base64,` prefix left on the front is decoded as image data
				// and fails there, several layers below anything that names the field.
				//
				// The key is left off entirely where there are none. An empty array is not the same
				// as no array to a template that branches on it.
				return message.images?.length
					? { role: 'user', content: message.content, images: message.images.map(image => image.data) }
					: { role: 'user', content: message.content };
			case 'assistant':
				return message.toolCalls?.length
					? {
						role: 'assistant',
						content: message.content,
						tool_calls: message.toolCalls.map(call => ({ function: { name: call.name, arguments: call.input } })),
					}
					: { role: 'assistant', content: message.content };
			case 'tool':
				// `tool_name`, not `tool_call_id`. Ollama has no id on the wire at all.
				return { role: 'tool', tool_name: message.toolName ?? '', content: message.content };
			default:
				return never(message.role);
		}
	});
}

export function toOpenAiMessages(messages: readonly WireMessage[]): unknown[] {
	return messages.map(message => {
		switch (message.role) {
			case 'system':
				return { role: 'system', content: message.content };
			case 'user':
				// Content becomes an array of parts, and only when there is something to put in it.
				// A plain question must stay a plain string: `[{type:'text',…}]` is legal OpenAI and
				// is rejected outright by several of the gateways that share this wire, and by
				// llama.cpp's own server - which is a question that used to work failing for every
				// reader who never attached anything.
				//
				// The images go first. It is what OpenAI's own guidance says, and the reason is the
				// same one that puts the file listing above the worked examples in the agent prompt:
				// a model reads the instruction against what it has already seen.
				return message.images?.length
					? {
						role: 'user',
						content: [
							...message.images.map(image => ({ type: 'image_url', image_url: { url: dataUrl(image) } })),
							{ type: 'text', text: message.content },
						],
					}
					: { role: 'user', content: message.content };
			case 'assistant': {
				if (!message.toolCalls?.length) {
					return { role: 'assistant', content: message.content };
				}
				const turn: Record<string, unknown> = {
					role: 'assistant',
					content: message.content,
					tool_calls: message.toolCalls.map(call => ({
						id: call.id,
						type: 'function',
						function: { name: call.name, arguments: call.rawInput || JSON.stringify(call.input) },
					})),
				};
				// DeepSeek V3.2 rejects an assistant turn carrying tool calls whose reasoning was
				// not replayed. Sent only here, because services sharing this wire reject the field
				// on a turn that made no calls.
				if (message.reasoning) {
					turn.reasoning_content = message.reasoning;
				}
				return turn;
			}
			case 'tool':
				return { role: 'tool', tool_call_id: message.toolCallId ?? '', content: message.content };
			default:
				return never(message.role);
		}
	});
}

/**
 * Anthropic, where the shape is genuinely different rather than merely spelled differently.
 *
 * An assistant turn that called tools is replayed as content blocks, and an empty text block is
 * rejected outright, so it is left out. A result is a *user* turn, and consecutive results merge
 * into one - which is what a model asking for two things at once produces, and what a naive
 * one-turn-per-result mapping gets wrong.
 *
 * System messages are not returned here; the caller hoists them into the request's own field.
 */
export function toAnthropicMessages(messages: readonly WireMessage[]): unknown[] {
	const turns: { role: string; content: unknown[] }[] = [];
	for (const message of messages) {
		switch (message.role) {
			case 'system':
				continue;
			case 'user':
				// Already a block list here, so images cost no shape change - only an order. They go
				// before the text for the reason Anthropic's own documentation gives, which is the
				// same finding as the OpenAI branch above.
				turns.push({
					role: 'user',
					content: [
						...(message.images ?? []).map(image => ({
							type: 'image',
							// `source.media_type` must be the truth about the bytes, not about the
							// name they arrived under: this is the one wire that checks, and it
							// answers a mismatch with a 400 that names neither the image nor the
							// field. `mediaTypeOf` reads it off the bytes for exactly this.
							source: { type: 'base64', media_type: image.mediaType, data: image.data },
						})),
						// An empty text block is rejected outright by this API, and a question that
						// is nothing but a screenshot is a real question - so where there is a
						// picture and no words, the picture is the whole turn.
						...(message.content || !message.images?.length ? [{ type: 'text', text: message.content }] : []),
					],
				});
				continue;
			case 'assistant': {
				const content: unknown[] = [];
				if (message.content) {
					content.push({ type: 'text', text: message.content });
				}
				for (const call of message.toolCalls ?? []) {
					content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.input });
				}
				turns.push({ role: 'assistant', content: content.length ? content : [{ type: 'text', text: ' ' }] });
				continue;
			}
			case 'tool': {
				const block = {
					type: 'tool_result',
					tool_use_id: message.toolCallId ?? '',
					content: message.content,
					...(message.isError ? { is_error: true } : {}),
				};
				const last = turns[turns.length - 1];
				const merges = last?.role === 'user'
					&& last.content.every(one => (one as { type?: string }).type === 'tool_result');
				if (merges) {
					last.content.push(block);
				} else {
					turns.push({ role: 'user', content: [block] });
				}
				continue;
			}
			default:
				return never(message.role);
		}
	}
	return turns;
}

// ---------------------------------------------------------------------------------------------
// Accumulators for the two wires that stream a call in pieces.

interface Building {
	id: string;
	name: string;
	args: string;
}

/**
 * The OpenAI wire, where a call arrives as fragments keyed by `index`.
 *
 * The indexless rule is not defensive coding, it is the only way Google's OpenAI-compatible
 * endpoint works at all: it sends a whole call in one fragment and omits `index` entirely, so a
 * map keyed on index drops it without a word. So: an `index` keys on itself; no index but an `id`
 * keys on the id; neither, but a name, opens a new call; neither and no name appends to the last
 * one open.
 */
export class OpenAiCallAccumulator {

	private readonly building = new Map<string, Building>();
	private readonly order: string[] = [];
	private lastKey = '';

	add(fragment: { index?: number; id?: string; function?: { name?: string; arguments?: string } }): void {
		const key = fragment.index !== undefined ? `i${fragment.index}`
			: fragment.id ? `d${fragment.id}`
				: fragment.function?.name ? `n${this.order.length}`
					: this.lastKey;
		if (!key) {
			return;
		}
		let call = this.building.get(key);
		if (!call) {
			call = { id: fragment.id ?? '', name: '', args: '' };
			this.building.set(key, call);
			this.order.push(key);
		}
		if (fragment.id) {
			call.id = fragment.id;
		}
		if (fragment.function?.name) {
			call.name = fragment.function.name;
		}
		if (fragment.function?.arguments) {
			call.args += fragment.function.arguments;
		}
		this.lastKey = key;
	}

	/** The finished calls, in the order they were opened. Ids are ours where the wire gave none. */
	finish(): ToolCall[] {
		return this.order
			.map(key => this.building.get(key)!)
			.filter(call => call.name !== '')
			.map((call, at) => ({
				id: call.id || `call_${at + 1}`,
				name: call.name,
				input: parseToolInput(call.args),
				rawInput: call.args,
			}));
	}
}

/**
 * Anthropic, where a call is opened by `content_block_start`, filled by `input_json_delta` and
 * closed by `content_block_stop`, all keyed by the event's own index.
 *
 * A tool taking no arguments sends no deltas at all, so the empty string must come out as `{}`.
 */
export class AnthropicCallAccumulator {

	private readonly building = new Map<number, Building>();
	private readonly order: number[] = [];

	start(index: number, block: { id?: string; name?: string }): void {
		this.building.set(index, { id: block.id ?? '', name: block.name ?? '', args: '' });
		this.order.push(index);
	}

	delta(index: number, partial: string): void {
		const call = this.building.get(index);
		if (call) {
			call.args += partial;
		}
	}

	finish(): ToolCall[] {
		return this.order
			.map(index => this.building.get(index)!)
			.filter(call => call && call.name !== '')
			.map((call, at) => ({
				id: call.id || `call_${at + 1}`,
				name: call.name,
				input: parseToolInput(call.args),
				rawInput: call.args,
			}));
	}
}

/** Ollama sends a whole call per chunk, so there is nothing to accumulate. */
export function ollamaCall(raw: { function?: { name?: string; arguments?: unknown } }, at: number): ToolCall | undefined {
	const name = raw.function?.name;
	if (!name) {
		return undefined;
	}
	return {
		id: `call_${at + 1}`,
		name,
		input: parseToolInput(raw.function?.arguments),
		rawInput: rawOf(raw.function?.arguments),
	};
}
