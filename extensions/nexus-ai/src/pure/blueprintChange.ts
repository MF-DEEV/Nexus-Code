/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Turning what a model says into changes the Blueprint will consider.
//
// The model is never asked for a node id or a pin id. It would produce them - they look like the
// sort of thing that goes in a JSON field - and every one would be invented, because it has never
// seen them. It is asked instead for what it can actually see in the source it was given: a line
// number, and the expression written there. Pure code resolves those against the drawing, and a
// line that names nothing resolves to nothing rather than to whatever happened to be nearby.

import { BlueprintChangeDto, BlueprintDto, BlueprintNodeDto } from '../api/nexusBlueprint';

/** More than this and it is rewriting the function rather than changing it. */
const MAX_CHANGES = 12;
const MAX_TEXT = 200;

export const CHANGE_SCHEMA = {
	type: 'object',
	required: ['changes'],
	properties: {
		changes: {
			type: 'array',
			items: {
				type: 'object',
				required: ['op', 'line'],
				properties: {
					op: { type: 'string', enum: ['setValue', 'comment', 'insertAfter', 'remove', 'moveAfter'] },
					line: { type: 'integer' },
					find: { type: 'string' },
					text: { type: 'string' },
					afterLine: { type: 'integer' },
				},
			},
		},
	},
} as const;

/** A change that could not be resolved, kept so the reader learns what the model missed. */
export interface Unresolved {
	readonly op: string;
	readonly line: number;
	readonly reason: string;
}

export interface Resolution {
	readonly changes: readonly BlueprintChangeDto[];
	readonly unresolved: readonly Unresolved[];
}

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

/** Long enough to recognise, short enough to read in a notification. */
function shorten(text: string): string {
	const single = text.replace(/\s+/g, ' ').trim();
	return single.length > 48 ? `${single.slice(0, 45)}...` : single;
}

/** The node whose statement covers a line, preferring the innermost where several do. */
function nodeAt(blueprint: BlueprintDto, line: number): BlueprintNodeDto | undefined {
	return blueprint.nodes
		.filter(node => node.kind !== 'entry' && node.startLine <= line && line <= node.endLine)
		.sort((a, b) => (a.endLine - a.startLine) - (b.endLine - b.startLine))[0];
}

/**
 * Reads a model's reply and resolves each change against the drawing. Anything that does not
 * resolve is reported rather than dropped: a proposal the model got wrong is worth seeing, and a
 * silent disappearance would look like the model had said nothing.
 */
export function resolveChanges(raw: string, blueprint: BlueprintDto): Resolution {
	const text = String(raw ?? '').replace(/<think>[\s\S]*?<\/think>/gi, '');
	const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
	const objectText = firstObject(fenced ? fenced[1] : text);
	if (!objectText) {
		return { changes: [], unresolved: [] };
	}

	let parsed: { changes?: unknown };
	try {
		parsed = JSON.parse(objectText) as { changes?: unknown };
	} catch {
		return { changes: [], unresolved: [] };
	}
	if (!Array.isArray(parsed.changes)) {
		return { changes: [], unresolved: [] };
	}

	const changes: BlueprintChangeDto[] = [];
	const unresolved: Unresolved[] = [];

	for (const candidate of parsed.changes.slice(0, MAX_CHANGES)) {
		if (typeof candidate !== 'object' || candidate === null) {
			continue;
		}
		const entry = candidate as Record<string, unknown>;
		const op = typeof entry.op === 'string' ? entry.op : '';
		const line = Number.isInteger(entry.line) ? entry.line as number : -1;
		const written = typeof entry.text === 'string' ? entry.text.slice(0, MAX_TEXT).trim() : '';
		const complain = (reason: string) => unresolved.push({ op, line, reason });

		if (line < 1) {
			complain('no line was given');
			continue;
		}
		const node = nodeAt(blueprint, line);
		if (!node) {
			complain(`no statement on line ${line}`);
			continue;
		}

		switch (op) {
			case 'setValue': {
				const find = typeof entry.find === 'string' ? entry.find.trim() : '';
				if (!find) {
					complain('did not say which value to change');
					break;
				}
				// The model names the expression it can see; the pin is found here. A name that
				// matches nothing on that statement is a change to nowhere, so it is refused.
				const pin = node.values.find(value => value.text === find)
					?? node.values.find(value => value.text.trim() === find);
				if (!pin) {
					// Saying what is there turns a dead end into something the reader can act on,
					// and shows at a glance when the model has quoted the wrong thing entirely.
					const available = node.values.map(value => shorten(value.text)).join(', ');
					complain(`line ${line} has no value "${shorten(find)}"`
						+ (available ? `; it reads ${available}` : ', and nothing on it can be changed'));
					break;
				}
				if (!written) {
					complain('did not say what to change it to');
					break;
				}
				changes.push({ op: 'setValue', node: node.id, pin: pin.pin, text: written });
				break;
			}
			case 'comment':
				changes.push({ op: 'setNote', node: node.id, text: written });
				break;
			case 'insertAfter':
				if (!written) {
					complain('did not say what to add');
					break;
				}
				changes.push({ op: 'insertAfter', node: node.id, text: written });
				break;
			case 'remove':
				changes.push({ op: 'remove', node: node.id });
				break;
			case 'moveAfter': {
				const afterLine = Number.isInteger(entry.afterLine) ? entry.afterLine as number : -1;
				const after = afterLine >= 1 ? nodeAt(blueprint, afterLine) : undefined;
				if (!after) {
					complain(`no statement on line ${afterLine} to move after`);
					break;
				}
				if (after.id === node.id) {
					complain('asked to move a statement after itself');
					break;
				}
				changes.push({ op: 'move', node: node.id, after: after.id });
				break;
			}
			default:
				complain(`${op || 'that'} is not something this canvas can do`);
		}
	}

	return { changes, unresolved };
}

/** The function as the model sees it: numbered lines, so it can answer in line numbers. */
export function numberedFunction(source: string, startLine: number, budget: number): string {
	const lines = source.split('\n');
	const out: string[] = [];
	let used = 0;
	for (let index = 0; index < lines.length; index++) {
		const numbered = `${startLine + index}\t${lines[index]}`;
		if (used + numbered.length > budget) {
			break;
		}
		out.push(numbered);
		used += numbered.length + 1;
	}
	return out.join('\n');
}
