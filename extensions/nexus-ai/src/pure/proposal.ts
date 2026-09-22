/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Reading a model's proposal for how to break a file into nodes.
//
// The model is asked for boundaries and names only, never for ports: ports are computed from
// the real code by the editor, and a plausible-looking port list is worse than none. Everything
// the model says is clamped to the file before a human is shown it.

/** More than this and the model is chopping the file up rather than naming its parts. */
const MAX_PROPOSALS = 8;
/** Matches the editor's own minimum: a one-line node hides less than the block replacing it. */
const MIN_LINES = 2;
const MAX_NAME_LENGTH = 48;

export interface NodeProposal {
	readonly startLineNumber: number;
	readonly endLineNumber: number;
	readonly name: string;
}

export const PROPOSAL_SCHEMA = {
	type: 'object',
	required: ['nodes'],
	properties: {
		nodes: {
			type: 'array',
			// A list that has to end, so a model that starts repeating itself closes it rather than
			// running on - see CHANGE_SCHEMA. Twice what is kept rather than exactly that, because
			// parts outside the file, too short or overlapping are dropped *before* the count. Measured
			// against `qwen2.5-coder:7b` on three files here: 4 to 11 parts, in 137 to 354 tokens.
			maxItems: MAX_PROPOSALS * 2,
			items: {
				type: 'object',
				required: ['startLine', 'endLine', 'name'],
				properties: {
					startLine: { type: 'integer' },
					endLine: { type: 'integer' },
					name: { type: 'string' },
				},
			},
		},
	},
} as const;

function firstObject(text: string): string | undefined {
	const start = text.indexOf('{');
	if (start < 0) {
		return undefined;
	}
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let index = start; index < text.length; index++) {
		const char = text[index];
		if (escaped) { escaped = false; continue; }
		if (char === '\\') { escaped = true; continue; }
		if (char === '"') { inString = !inString; continue; }
		if (inString) { continue; }
		if (char === '{') { depth++; }
		else if (char === '}' && --depth === 0) { return text.slice(start, index + 1); }
	}
	return undefined;
}

/**
 * Reads proposals out of a model reply and clamps them to something that can actually be
 * applied: inside the file, long enough to be worth collapsing, non-overlapping, and capped.
 * Overlaps are resolved by keeping the earlier proposal, so the result is stable rather than
 * dependent on which one the model happened to list first.
 */
export function parseProposals(raw: string, lineCount: number): NodeProposal[] {
	const text = String(raw ?? '').replace(/<think>[\s\S]*?<\/think>/gi, '');
	const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
	const objectText = firstObject(fenced ? fenced[1] : text);
	if (!objectText) {
		return [];
	}

	let parsed: { nodes?: unknown };
	try {
		parsed = JSON.parse(objectText) as { nodes?: unknown };
	} catch {
		return [];
	}
	if (!Array.isArray(parsed.nodes)) {
		return [];
	}

	const usable: NodeProposal[] = [];
	for (const candidate of parsed.nodes) {
		if (typeof candidate !== 'object' || candidate === null) {
			continue;
		}
		const entry = candidate as Record<string, unknown>;
		const start = entry.startLine;
		const end = entry.endLine;
		if (!Number.isInteger(start) || !Number.isInteger(end)) {
			continue;
		}
		const startLineNumber = start as number;
		const endLineNumber = end as number;
		if (startLineNumber < 1 || endLineNumber > lineCount || endLineNumber - startLineNumber + 1 < MIN_LINES) {
			continue;
		}
		const name = typeof entry.name === 'string' ? entry.name.trim().slice(0, MAX_NAME_LENGTH) : '';
		usable.push({ startLineNumber, endLineNumber, name: name || `Lines ${startLineNumber}-${endLineNumber}` });
	}

	usable.sort((a, b) => a.startLineNumber - b.startLineNumber || a.endLineNumber - b.endLineNumber);

	const kept: NodeProposal[] = [];
	for (const proposal of usable) {
		if (kept.length >= MAX_PROPOSALS) {
			break;
		}
		if (kept.some(other => other.startLineNumber <= proposal.endLineNumber && proposal.startLineNumber <= other.endLineNumber)) {
			continue;
		}
		kept.push(proposal);
	}
	return kept;
}

/** The file as the model sees it: every line numbered, so it can answer in line numbers. */
export function numberLines(text: string, budget: number): { content: string; truncatedAt?: number } {
	const lines = text.split('\n');
	const out: string[] = [];
	let used = 0;
	for (let index = 0; index < lines.length; index++) {
		const numbered = `${index + 1}\t${lines[index]}`;
		if (used + numbered.length > budget) {
			return { content: out.join('\n'), truncatedAt: index };
		}
		out.push(numbered);
		used += numbered.length + 1;
	}
	return { content: out.join('\n') };
}
