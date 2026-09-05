/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What a tool answered, and how much of it the model is shown.
//
// These two are not the same thing, and that difference is the design. A `grep` across a large
// repository, a `SELECT *`, a directory listing of `node_modules` - each answers with more text
// than the model's whole context window, and handing that over does not merely waste tokens: it
// pushes out the question. The model then answers the tool instead of the reader.
//
// So the panel keeps all of it and the model is given a budget of it, and the card says which -
// "312 lines, 41 KB, the model was shown the first and last 6 KB" - because a reader debugging a
// wrong answer must not be reading text the model never had.
//
// The cut takes the head and the tail rather than the head alone. The useful parts of a long tool
// answer are its beginning and its end: the last frames of a stack trace, the first rows of a
// listing, the summary line a command prints after the noise.

import { McpContent } from './mcpState';

/** How large a base64 payload is, in bytes, without decoding it. */
function bytesOf(base64: string): number {
	const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
	return Math.max(0, Math.floor(base64.length * 3 / 4) - padding);
}

function humanSize(bytes: number): string {
	if (bytes < 1024) {
		return `${bytes} B`;
	}
	if (bytes < 1024 * 1024) {
		return `${Math.round(bytes / 1024)} KB`;
	}
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * One string out of what the server sent.
 *
 * A picture is described rather than dropped or inlined. Dropping it leaves the model reasoning
 * from a hole it does not know is there; inlining the base64 costs thousands of tokens for
 * something none of these wires would show a model anyway, on the path this takes. Being told
 * "there is a 41 KB PNG here" is what lets it say so.
 */
export function normaliseResult(parts: readonly McpContent[]): string {
	const written: string[] = [];
	for (const part of parts) {
		switch (part.type) {
			case 'text':
				written.push(part.text);
				break;
			case 'image':
			case 'audio':
				written.push(`[${part.type}, ${humanSize(bytesOf(part.data))}${part.mimeType ? `, ${part.mimeType}` : ''}]`);
				break;
			case 'resource_link':
				written.push(`[${part.name || part.uri}](${part.uri})${part.description ? ` - ${part.description}` : ''}`);
				break;
			case 'resource':
				written.push(part.text ? `${part.uri}:\n${part.text}` : `[${part.uri}, ${humanSize(bytesOf(part.data))}]`);
				break;
			default:
				written.push(part.text || `[${part.type}]`);
				break;
		}
	}
	return written.join('\n');
}

/**
 * How many characters of one tool answer the model may be shown.
 *
 * A share of the model's own window rather than a fixed number, because the same result that is
 * nothing to a 200k-token model fills a 16k one entirely. Four characters to the token, the same
 * estimate `toolBudget` uses and named as one for the same reason. The ceiling is what stops one
 * command against a large model costing a dollar on its own.
 */
export function limitFor(contextTokens: number | undefined, share: number, ceiling: number): number {
	const window = contextTokens && contextTokens > 0 ? contextTokens : 16384;
	return Math.max(2000, Math.min(ceiling, Math.floor(window * share * 4)));
}

export interface Budgeted {
	/** What goes to the model. */
	readonly shown: string;
	readonly droppedChars: number;
	/** What the card says about the difference. Empty where there is none. */
	readonly note: string;
}

const HEAD_SHARE = 0.7;

/** A cut that never lands between the two halves of a surrogate pair. */
function safeSlice(text: string, from: number, to: number): string {
	let start = from;
	let end = to;
	if (start > 0 && start < text.length && isLowSurrogate(text.charCodeAt(start))) {
		start++;
	}
	if (end > 0 && end < text.length && isHighSurrogate(text.charCodeAt(end - 1))) {
		end--;
	}
	return text.slice(start, end);
}

function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
	return code >= 0xdc00 && code <= 0xdfff;
}

export function budgetOutput(text: string, limitChars: number): Budgeted {
	if (text.length <= limitChars) {
		return { shown: text, droppedChars: 0, note: '' };
	}
	const marker = (dropped: number) => `\n\n...[Nexus cut ${dropped.toLocaleString('en-US')} characters here; the panel is showing all of it]...\n\n`;
	// The marker's own length is part of the budget, and it depends on the number it carries, so it
	// is measured against the worst case rather than guessed at.
	const room = Math.max(200, limitChars - marker(text.length).length);
	const head = Math.floor(room * HEAD_SHARE);
	const tail = room - head;
	const dropped = text.length - head - tail;
	return {
		shown: `${safeSlice(text, 0, head)}${marker(dropped)}${safeSlice(text, text.length - tail, text.length)}`,
		droppedChars: dropped,
		note: `the model was shown the first ${humanSize(head)} and last ${humanSize(tail)} of it`,
	};
}

/** What the card's summary line says about a result. */
export function describeResult(full: string, budgeted: Budgeted): string {
	const lines = full === '' ? 0 : full.split('\n').length;
	const size = `${lines.toLocaleString('en-US')} ${lines === 1 ? 'line' : 'lines'}, ${humanSize(full.length)}`;
	return budgeted.droppedChars > 0 ? `${size} - ${budgeted.note}` : size;
}
