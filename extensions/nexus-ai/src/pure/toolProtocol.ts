/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// How a model with no tool API asks for a tool, and how a call is rescued from prose.
//
// This is a floor, not a path. A model whose backend reports the capability is handed real tools
// over the real field, every time; this is what is left for the ones that cannot - which on a
// local-first product is most of the small models people actually run. Without it, connecting a
// server does nothing at all unless you are also paying somebody for a model.
//
// It is a floor because the measurements are not good. The XML-in-the-prompt shape that Cline and
// Roo Code pioneered runs at roughly a ten percent parse failure rate on top-tier models, worse in
// multi-turn conversations, and Cline's own move to native tool calling cut their token use by
// about fifteen percent on top of that. So: used when there is nothing better, never in preference.
//
// The same parser does double duty, and that is deliberate. Ollama has a well-reported bug where a
// model that *does* have tools writes the call into `message.content` as ordinary text and sends no
// `tool_calls` at all - qwen2.5 models especially. That failure and this floor have the same shape,
// so one scanner covers both, and the loop reaches for it only when the wire produced nothing.
//
// What keeps a scan over prose from being dangerous is not the parser, it is what surrounds it: a
// rescued call counts only if it names a tool that is actually offered and its arguments parse to
// an object, it never carries an always-allow (see `toolPolicy.ts`), and in every mode but Auto it
// is asked about anyway. A model explaining what it *would* do therefore costs a question, not an
// action.

import { ToolCall, ToolDefinition, parseToolInput } from './toolWire';

const FENCE = /```nexus-tool[ \t]+([A-Za-z0-9_-]+)[ \t]*\r?\n([\s\S]*?)```/g;
const JSON_FENCE = /```json[ \t]*\r?\n([\s\S]*?)```/g;

/**
 * How a tool call is written by a model that has no field for one.
 *
 * The shape is the one this product already teaches for edits: a fenced block with the name on the
 * fence line, so it cannot be confused with content, and JSON inside, because a tool's arguments
 * are a JSON Schema and every model has seen a thousand of these. The worked example is real - a
 * real tool name and real arguments - because a template that says `the tool name here` comes back
 * copied verbatim, which this product has already paid for once in the edit prompt.
 */
export function toolProtocol(tools: readonly ToolDefinition[]): string {
	const example = tools[0];
	const shown = tools.slice(0, 40);
	return [
		'You can use tools. To use one, write a block in this shape and then stop, and wait:',
		'',
		'```nexus-tool ' + (example ? example.name : 'filesystem__read_file'),
		'{"path": "src/checkout.ts"}',
		'```',
		'',
		'That is a finished block, not something to copy: the name on the fence line and the JSON',
		'inside both come from the tool you are using and what you are asking it for.',
		'',
		'Rules:',
		'- The name on the fence line is one of the names below, spelled exactly.',
		'- Inside is one JSON object, with the arguments that tool takes. Nothing else.',
		'- One block at a time. Stop after it; the answer comes back as the next message.',
		'- Never write a block for a tool that is not listed. It will not run.',
		'- If no tool fits, say so in prose and write no block.',
		'',
		'The tools:',
		...shown.map(tool => `- ${tool.name}: ${tool.description} Arguments: ${JSON.stringify(tool.inputSchema)}`),
	].join('\n');
}

export interface PromptedCall {
	readonly name: string;
	readonly input: Record<string, unknown>;
	readonly rawInput: string;
	/** Where in the reply it was written, so it can be cut back out. */
	readonly at: number;
	readonly length: number;
}

/** Every `nexus-tool` block in the text, whether or not it names something real. */
export function parseToolBlocks(text: string): PromptedCall[] {
	const found: PromptedCall[] = [];
	FENCE.lastIndex = 0;
	for (let match = FENCE.exec(text); match; match = FENCE.exec(text)) {
		found.push({
			name: match[1],
			input: parseToolInput(match[2].trim()),
			rawInput: match[2].trim(),
			at: match.index,
			length: match[0].length,
		});
	}
	return found;
}

export interface Rescued {
	readonly calls: readonly ToolCall[];
	/** The reply with the accepted blocks taken out, so the panel does not print the call twice. */
	readonly cleaned: string;
}

/**
 * A call read out of the answer's own text.
 *
 * Three shapes are read, in order of how deliberate they are: the fence this prompt teaches, a
 * bare ```json fence holding `{"name":..., "arguments":...}` (which is what a model trained on the
 * OpenAI shape writes when it has no field to write it in), and nothing else. A bare object with
 * no fence is deliberately *not* read: prose about JSON is common, and the cost of being wrong
 * here is a tool call nobody asked for.
 */
export function rescueToolCalls(text: string, offered: readonly ToolDefinition[]): Rescued {
	const names = new Set(offered.map(one => one.name));
	const accepted: { call: ToolCall; at: number; length: number }[] = [];

	for (const block of parseToolBlocks(text)) {
		if (!names.has(block.name) || block.rawInput === '') {
			continue;
		}
		accepted.push({
			call: { id: `call_${accepted.length + 1}`, name: block.name, input: block.input, rawInput: block.rawInput },
			at: block.at,
			length: block.length,
		});
	}

	if (accepted.length === 0) {
		JSON_FENCE.lastIndex = 0;
		for (let match = JSON_FENCE.exec(text); match; match = JSON_FENCE.exec(text)) {
			const body = parseToolInput(match[1].trim()) as { name?: unknown; arguments?: unknown; parameters?: unknown };
			const name = typeof body.name === 'string' ? body.name : '';
			if (!names.has(name)) {
				continue;
			}
			const input = parseToolInput(body.arguments ?? body.parameters ?? {});
			accepted.push({
				call: { id: `call_${accepted.length + 1}`, name, input, rawInput: JSON.stringify(input) },
				at: match.index,
				length: match[0].length,
			});
		}
	}

	let cleaned = text;
	for (const one of [...accepted].sort((a, b) => b.at - a.at)) {
		cleaned = `${cleaned.slice(0, one.at)}${cleaned.slice(one.at + one.length)}`;
	}
	return { calls: accepted.map(one => one.call), cleaned: cleaned.trim() };
}
