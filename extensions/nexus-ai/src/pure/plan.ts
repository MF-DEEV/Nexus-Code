/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Turning a model reply into at most one small, validated action.
//
// The model never names a command, a node id or a file path: it proposes search terms, and the
// caller resolves them against the live graph. A hallucinated term therefore matches nothing —
// the worst case is "no files matched", never a wrong action.

/** The most neighbour hops the model may ask for. */
const MAX_EXPAND = 2;
/** More terms than this is the model listing files instead of naming a subject. */
const MAX_TERMS = 8;
const MAX_LABEL_LENGTH = 80;

export interface FilterGraphAction {
	readonly op: 'filterGraph';
	readonly include: string[];
	readonly expand?: { readonly dependencies?: number; readonly dependents?: number };
	readonly label: string;
}

export interface NoAction {
	readonly op: 'none';
}

export type PlannedAction = FilterGraphAction | NoAction;

export type ParseResult =
	| { readonly ok: true; readonly action: PlannedAction }
	| { readonly ok: false; readonly reason: string };

/**
 * The schema handed to the backend. Deliberately tiny: measured against a 1.5B model, adding an
 * explicit `op` took useless whole-graph filters from 2 in 17 to none, and an `exclude` field was
 * never once filled in correctly, so negation is left to the literal parser instead.
 */
export const PLAN_SCHEMA = {
	type: 'object',
	required: ['op', 'include', 'label'],
	properties: {
		op: { type: 'string', enum: ['filterGraph', 'none'] },
		// A list that has to end, so a model that starts repeating itself closes it rather than running
		// on. Twice what is kept, because empty and glob terms are dropped before the count.
		include: { type: 'array', maxItems: MAX_TERMS * 2, items: { type: 'string' } },
		expand: {
			type: 'object',
			properties: {
				dependencies: { type: 'integer' },
				dependents: { type: 'integer' },
			},
		},
		label: { type: 'string' },
	},
} as const;

/** Strips the reasoning block some models emit before their answer. */
function stripThinking(text: string): string {
	return text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

function stripFence(text: string): string {
	const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
	return fenced ? fenced[1].trim() : text;
}

/** The first complete JSON object in the text, ignoring prose before or after it. */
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
		if (escaped) {
			escaped = false;
			continue;
		}
		if (char === '\\') {
			escaped = true;
			continue;
		}
		if (char === '"') {
			inString = !inString;
			continue;
		}
		if (inString) {
			continue;
		}
		if (char === '{') {
			depth++;
		} else if (char === '}') {
			depth--;
			if (depth === 0) {
				return text.slice(start, index + 1);
			}
		}
	}
	return undefined;
}

function clampExpand(value: unknown): number | undefined {
	if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
		return undefined;
	}
	return Math.min(Math.floor(value), MAX_EXPAND);
}

/**
 * Reads one action out of a model reply. Fails closed: anything unexpected is a refusal, never
 * a guess, because the caller acts on the result without asking the user first.
 */
export function parseAction(raw: string): ParseResult {
	const text = stripFence(stripThinking(String(raw ?? '')));
	const objectText = firstObject(text);
	if (!objectText) {
		return { ok: false, reason: 'no JSON object in the reply' };
	}

	let value: Record<string, unknown>;
	try {
		const parsed: unknown = JSON.parse(objectText);
		if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
			return { ok: false, reason: 'reply is not an object' };
		}
		value = parsed as Record<string, unknown>;
	} catch (error) {
		return { ok: false, reason: `invalid JSON: ${error instanceof Error ? error.message : String(error)}` };
	}

	if (value.op === 'none') {
		return { ok: true, action: { op: 'none' } };
	}
	if (value.op !== 'filterGraph') {
		return { ok: false, reason: `unknown op ${JSON.stringify(value.op)}` };
	}

	if (!Array.isArray(value.include)) {
		return { ok: false, reason: 'include is not an array' };
	}
	const include = value.include
		.filter((term): term is string => typeof term === 'string')
		.map(term => term.trim())
		.filter(term => term.length > 0 && !term.includes('*')) // glob syntax matches nothing here
		.slice(0, MAX_TERMS);

	if (include.length === 0) {
		return { ok: false, reason: 'no usable terms' };
	}

	const label = typeof value.label === 'string' && value.label.trim()
		? value.label.trim().slice(0, MAX_LABEL_LENGTH)
		: include.join(', ');

	const expandValue = typeof value.expand === 'object' && value.expand !== null
		? value.expand as Record<string, unknown>
		: undefined;
	const dependencies = clampExpand(expandValue?.dependencies);
	const dependents = clampExpand(expandValue?.dependents);
	const expand = dependencies === undefined && dependents === undefined
		? undefined
		: { dependencies, dependents };

	return { ok: true, action: { op: 'filterGraph', include, expand, label } };
}
