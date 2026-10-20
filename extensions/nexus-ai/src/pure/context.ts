/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What the assistant is told about the code, beyond the code.
//
// A file pasted into a prompt says what the characters are. It does not say what runs after what,
// which value reaches which call, or who else in the workspace depends on this. The editor knows
// all three - it drew them - so it hands them over as structure rather than making the model infer
// them from text it may not have room for.
//
// Everything here is budgeted, because a model with a small window given too much simply loses the
// question at the end of it.

import { BlueprintDto, BlueprintNodeDto } from '../api/nexusBlueprint';
import { CHARS_PER_TOKEN } from './problemActions';

/**
 * How much of a remote model's window the context of one question may take. A quarter, so the
 * history, the project's rules, the instructions and the answer keep the other three.
 */
const REMOTE_CONTEXT_SHARE = 0.25;

/** `nexusAi.context.maxChars` as package.json defaults it. */
const DEFAULT_CONTEXT_CHARS = 24000;

/**
 * How many characters of context one question may carry.
 *
 * `nexusAi.context.maxChars` was the whole answer, and it is sized for a model on this machine:
 * 24000 characters is about 8000 tokens, half of the window Ollama is asked for. A model answering
 * somewhere else has two hundred thousand tokens or more, and was held to the same 24000 - so a
 * 49865-character file named in the question reached Claude Haiku as its first 11915 characters
 * (a named file gets half the budget), and Haiku said it had only seen the start and proposed
 * changes to that. So a remote model with a known window gets a quarter of it, and the setting stays the
 * floor: it is what a local model gets, and what anybody who raised it asked for.
 */
export function contextBudget(setting: number, remoteTokens?: number): number {
	// A setting is whatever settings.json holds - `"30k"` comes back as a string - and a budget of
	// NaN bounds nothing: every comparison against it is false, so every part goes in whole.
	const floor = Number.isFinite(setting) ? Math.max(0, Math.floor(setting)) : DEFAULT_CONTEXT_CHARS;
	return remoteTokens && remoteTokens > 0
		? Math.max(floor, Math.floor(remoteTokens * REMOTE_CONTEXT_SHARE * CHARS_PER_TOKEN))
		: floor;
}

/**
 * How many tokens a model is taken to hold: what it can, capped by `nexusAi.contextWindow` where it
 * runs on this machine.
 *
 * The cap is Ollama's - it is the `num_ctx` that machine has the memory for, and the remote
 * providers drop it unread. Applied to a remote model it was only ever a wrong number, and one that
 * started to cost once `contextBudget` gave such a model a quarter of its window: Agent mode fits its
 * transcript to this, never folds the question, and so with a 49865-character file in the question
 * and a 16384-token cap it folded all but the newest two tool results on every step.
 */
export function windowOf(model: { readonly remote?: boolean; readonly contextTokens?: number } | undefined, wanted: number): number {
	if (model?.remote && model.contextTokens) {
		return model.contextTokens;
	}
	return model?.contextTokens ? Math.min(model.contextTokens, wanted) : wanted;
}

/** One labelled block of context, and how much it is worth relative to the others. */
export interface ContextPart {
	readonly title: string;
	readonly body: string;
}

export interface Assembled {
	readonly text: string;
	/** The titles that fitted, in order, for showing the reader what was attached. */
	readonly included: readonly string[];
	readonly dropped: readonly string[];
}

/**
 * How deeply a statement is nested, read off the lines each one covers: a statement inside a
 * branch is written within the branch's own span.
 */
function depths(nodes: readonly BlueprintNodeDto[]): Map<string, number> {
	const depth = new Map<string, number>();
	const enclosing: BlueprintNodeDto[] = [];
	for (const node of nodes) {
		if (node.kind === 'entry') {
			depth.set(node.id, 0);
			continue;
		}
		while (enclosing.length) {
			const top = enclosing[enclosing.length - 1];
			if (top.startLine <= node.startLine && node.endLine <= top.endLine) {
				break;
			}
			enclosing.pop();
		}
		depth.set(node.id, enclosing.length);
		enclosing.push(node);
	}
	return depth;
}

/** One statement in words: what it does, what it reads, what it leaves behind. */
function describeNode(node: BlueprintNodeDto): string {
	const reads = node.values.map(value => value.text).join(', ');
	const gives = node.produces.join(', ');
	switch (node.kind) {
		case 'call':
			return `call ${node.title}${reads ? ` with ${reads}` : ''}${gives ? ` -> ${gives}` : ''}`;
		case 'set':
			return `set ${node.title}${reads ? ` = ${reads}` : ''}`;
		case 'branch':
			return `if ${reads || node.title}`;
		case 'loop':
			return `${node.title}${reads ? ` over ${reads}` : ''}${gives ? ` as ${gives}` : ''}`;
		case 'switch':
			return `switch on ${reads || node.title}`;
		case 'return':
			return reads ? `return ${reads}` : 'return';
		case 'throw':
			return `throw ${reads}`;
		case 'try':
			return 'try, catching failures below';
		case 'jump':
			return node.title;
		case 'code':
			return `code: ${node.title}`;
		default:
			return node.title;
	}
}

/**
 * A function as a sequence of steps rather than as characters. The shape of the code - what runs
 * in what order, what is nested inside what - is the part a model most often gets wrong when it
 * is left to infer it from an indented wall of text.
 */
export function describeFunction(blueprint: BlueprintDto, budget: number): string {
	const depth = depths(blueprint.nodes);
	const lines: string[] = [`Function ${blueprint.name}, lines ${blueprint.startLine}-${blueprint.endLine}:`];

	const entry = blueprint.nodes.find(node => node.kind === 'entry');
	if (entry?.produces.length) {
		lines.push(`  takes ${entry.produces.join(', ')}`);
	}

	let used = lines.join('\n').length;
	let dropped = 0;
	for (const node of blueprint.nodes) {
		if (node.kind === 'entry') {
			continue;
		}
		const line = `  ${'  '.repeat(depth.get(node.id) ?? 0)}${node.startLine}: ${describeNode(node)}`
			+ (node.note ? `   // ${node.note}` : '');
		if (used + line.length + 1 > budget) {
			dropped++;
			continue;
		}
		lines.push(line);
		used += line.length + 1;
	}
	if (dropped > 0) {
		lines.push(`  ... and ${dropped} more statement${dropped === 1 ? '' : 's'}`);
	}
	return lines.join('\n');
}

export interface Neighbourhood {
	readonly file: string;
	readonly imports: readonly string[];
	readonly importedBy: readonly string[];
}

/**
 * Where a file sits among the others. Answering "is it safe to change this" needs to know who
 * else is holding on to it, and that is a fact about the workspace rather than about the file.
 */
export function describeNeighbourhood(place: Neighbourhood, budget: number): string {
	const list = (label: string, entries: readonly string[]) => {
		if (entries.length === 0) {
			return `${label}: nothing`;
		}
		const room = Math.max(1, Math.floor(budget / 2 / 40));
		const shown = entries.slice(0, room);
		const rest = entries.length - shown.length;
		return `${label}: ${shown.join(', ')}${rest > 0 ? ` and ${rest} more` : ''}`;
	};
	return [
		`${place.file} in this workspace:`,
		`  ${list('imports', place.imports)}`,
		`  ${list('imported by', place.importedBy)}`,
	].join('\n');
}

/** The code itself, still worth sending, but never at the cost of the structure around it. */
export function describeCode(fileName: string, language: string, content: string, budget: number): string {
	const room = Math.max(0, budget - fileName.length - language.length - 40);
	const truncated = content.length > room;
	const body = truncated ? content.slice(0, room) : content;
	return `${fileName}${truncated ? ' (truncated)' : ''}:\n\`\`\`${language}\n${body}\n\`\`\``;
}

/**
 * A folder, as **one** part rather than one per file.
 *
 * One part because of what the alternative measured out at: each part is handed the whole mention
 * share, `assembleContext` drops a part entirely when it will not fit, and `remembered` re-sends
 * every included title on every later turn - so a folder of twelve files sent about two, said "ten
 * did not fit", and then carried twelve names through the rest of the conversation. As one part it
 * costs one line of the trail and says for itself which files it got to.
 *
 * `held` is how many files the folder really has, which is not `files.length`: the caller has
 * already capped and filtered. Saying `files.length` there was a plain untruth about the workspace
 * handed to a model with nothing to flag it - a folder of five hundred read as "holds 12 files".
 *
 * Everything here is fitted to the budget rather than allowed to overrun it, because the assembler
 * drops an oversized part **whole** - so a folder that overran by fifty characters came back as
 * nothing at all, listing included. The listing is what survives when room runs short: knowing what
 * is in a folder is worth more per character than another half-read file.
 */
export function describeFolder(label: string, files: readonly string[], read: readonly ReadFile[], budget: number, held = files.length): string {
	const head = held === files.length
		? `${label} holds ${held} file${held === 1 ? '' : 's'}:`
		: `${label} holds ${held} files; these are the ${files.length} nearest the top:`;
	// Kept back for the sentence below, so adding it cannot be what pushes this over.
	const room = Math.max(head.length, budget - MOST_FOLDER_NOTE);
	let used = head.length;

	const rows: string[] = [];
	for (const one of files) {
		const row = `\n  ${one}`;
		if (used + row.length > room) {
			break;
		}
		rows.push(row);
		used += row.length;
	}

	const blocks: string[] = [];
	const shown = new Set<string>();
	for (const one of read) {
		const block = `\n\n${one.path}:\n\`\`\`${one.language}\n${one.text}\n\`\`\``;
		if (used + block.length > room) {
			continue;
		}
		blocks.push(block);
		shown.add(one.path);
		used += block.length;
	}

	// Said rather than left to be worked out from the answer, which is the rule everywhere else here.
	const missed = held - shown.size;
	const note = missed <= 0 ? '' : `\n\nThe other ${missed} file${missed === 1 ? '' : 's'} here ${missed === 1 ? 'is' : 'are'} named or counted but not included.`;
	return `${head}${rows.join('')}${blocks.join('')}${note}`;
}

/** Enough for the sentence above, whatever the numbers in it. */
const MOST_FOLDER_NOTE = 110;

/** One file of a folder, read. */
export interface ReadFile {
	readonly path: string;
	readonly language: string;
	readonly text: string;
}

/**
 * Puts the parts together in the order they were given, which is the order they matter in, and
 * stops when the budget is spent. What did not fit is named rather than silently missing, so the
 * reader can see that the assistant was answering with less than the whole picture.
 */
export function assembleContext(parts: readonly ContextPart[], budget: number): Assembled {
	const included: string[] = [];
	const dropped: string[] = [];
	const blocks: string[] = [];
	let used = 0;

	for (const part of parts) {
		if (part.body.trim() === '') {
			continue;
		}
		const block = `${part.body}`;
		if (used + block.length + 2 > budget) {
			dropped.push(part.title);
			continue;
		}
		blocks.push(block);
		included.push(part.title);
		used += block.length + 2;
	}

	return { text: blocks.join('\n\n'), included, dropped };
}
