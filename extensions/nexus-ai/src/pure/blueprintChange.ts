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

import { BlueprintChangeDto, BlueprintDiffOutcome, BlueprintDto, BlueprintNodeDto, ChangeVerdictDto } from '../api/nexusBlueprint';

/** The blocks a run of statements can be put inside. Held against the blueprint API by a test. */
export type WrapKind = 'if' | 'try' | 'forEach' | 'while';
export const WRAP_KINDS: readonly WrapKind[] = ['if', 'try', 'forEach', 'while'];

/** More than this and it is rewriting the function rather than changing it. */
const MAX_CHANGES = 12;
const MAX_TEXT = 200;

export const CHANGE_SCHEMA = {
	type: 'object',
	required: ['changes'],
	properties: {
		changes: {
			type: 'array',
			// No more than are read. Unbounded, a model asked to comment on each step of a hundred-line
			// function writes one per line - or the same one again and again - and measured against
			// `qwen2.5-coder:7b` it was still going after 45 s; bounded, it closes the list itself at
			// 12, in 15 s. A limit in tokens instead would cut the list mid-entry, and a cut list does
			// not parse, so the twelve worth having would be lost with the rest.
			maxItems: MAX_CHANGES,
			items: {
				type: 'object',
				required: ['op', 'line'],
				properties: {
					op: { type: 'string', enum: ['setValue', 'replace', 'comment', 'insertAfter', 'remove', 'moveAfter', 'addElse', 'wrap'] },
					line: { type: 'integer' },
					find: { type: 'string' },
					text: { type: 'string' },
					afterLine: { type: 'integer' },
					toLine: { type: 'integer' },
					kind: { type: 'string', enum: ['if', 'try', 'forEach', 'while'] },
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

/** Every node covering a line, innermost first. A line holds one statement and its expressions. */
function nodesAt(blueprint: BlueprintDto, line: number): BlueprintNodeDto[] {
	return blueprint.nodes
		.filter(node => node.kind !== 'entry' && node.startLine <= line && line <= node.endLine)
		.sort((a, b) => (a.endLine - a.startLine) - (b.endLine - b.startLine));
}

/**
 * The statement on a line. The innermost node there is usually an expression inside it - an
 * operator, a nested call - and those are not lines: commenting on one, removing it or moving
 * something after it are all refused further down, so asking for one here only loses the change.
 */
function nodeAt(blueprint: BlueprintDto, line: number): BlueprintNodeDto | undefined {
	return nodesAt(blueprint, line).find(node => !node.value);
}

/** The nodes that stand for a line of the file, which are the only ones any of this can name. */
function statements(blueprint: BlueprintDto): BlueprintNodeDto[] {
	return blueprint.nodes.filter(node => node.kind !== 'entry' && !node.value);
}

/**
 * Reads a model's reply and resolves each change against the drawing. Anything that does not
 * resolve is reported rather than dropped: a proposal the model got wrong is worth seeing, and a
 * silent disappearance would look like the model had said nothing.
 */
/** How a statement reads with its spacing and its closing semicolon set aside. */
function bare(code: string): string {
	return code.replace(/\s+/g, ' ').trim().replace(/;$/, '').trim();
}

/**
 * `source` is the function's own text and the line it starts on, where the caller has it: what lets
 * a `setValue` naming a whole statement be read as the rewrite of that statement it was meant as.
 */
export function resolveChanges(raw: string, blueprint: BlueprintDto, source?: { readonly text: string; readonly startLine: number }): Resolution {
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
		// The function's own line is a place too, for one thing: a statement put after it goes first
		// in the body, which is where a missing declaration belongs.
		const head = blueprint.nodes.find(candidate => candidate.kind === 'entry');
		const node = nodeAt(blueprint, line) ?? (op === 'insertAfter' && head?.startLine === line ? head : undefined);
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
				// The model names the expression it can see; which node holds it is found here. It
				// is looked for innermost first, because an operand belongs to the operator that
				// reads it rather than to the whole statement that operator sits in. A name that
				// matches nothing on the line is a change to nowhere, so it is refused.
				const on = nodesAt(blueprint, line);
				const holder = on.find(candidate => candidate.values.some(value => value.text === find))
					?? on.find(candidate => candidate.values.some(value => value.text.trim() === find));
				const pin = holder && (holder.values.find(value => value.text === find)
					?? holder.values.find(value => value.text.trim() === find));
				// A model asked to fix a line quotes the whole of it as the value. That is a rewrite of
				// the statement, which `replace` says; read as one where it is exactly the statement.
				const statement = nodeAt(blueprint, line);
				const statementText = source && statement
					? source.text.split(/\r?\n/).slice(statement.startLine - source.startLine, statement.endLine - source.startLine + 1).join('\n')
					: undefined;
				if ((!holder || !pin) && statement && written && statementText !== undefined && bare(statementText) === bare(find)) {
					changes.push({ op: 'replace', node: statement.id, text: written });
					break;
				}
				if (!holder || !pin) {
					// Saying what is there turns a dead end into something the reader can act on,
					// and shows at a glance when the model has quoted the wrong thing entirely.
					const available = [...new Set(on.flatMap(candidate => candidate.values.map(value => shorten(value.text))))].join(', ');
					complain(`line ${line} has no value "${shorten(find)}"`
						+ (available ? `; it reads ${available}` : ', and nothing on it can be changed'));
					break;
				}
				if (!written) {
					complain('did not say what to change it to');
					break;
				}
				changes.push({ op: 'setValue', node: holder.id, pin: pin.pin, text: written });
				break;
			}
			case 'replace':
				if (!written) {
					complain('did not say what to write there');
					break;
				}
				changes.push({ op: 'replace', node: node.id, text: written });
				break;
			case 'comment': {
				// A second comment on the same statement is not a second change: applied one after the
				// other the last would replace the first, and the reader would review two and keep one.
				const earlier = changes.findIndex(change => change.op === 'setNote' && change.node === node.id);
				if (earlier >= 0) {
					const kept = changes[earlier] as { op: 'setNote'; node: string; text: string };
					const joined = !kept.text ? written : !written || written === kept.text ? kept.text : `${kept.text.replace(/[.\s]*$/, '')}. ${written}`;
					changes[earlier] = { ...kept, text: joined };
				} else {
					changes.push({ op: 'setNote', node: node.id, text: written });
				}
				break;
			}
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
			case 'addElse': {
				// Whether there is room for an else is not something the drawing shows - a branch
				// draws both execution pins either way - so it travels on the node and is checked
				// here. Without it the model would be guessing, and half its proposals refused
				// down in the planner with a sentence about the file rather than about the ask.
				// Looked for among every node on the line rather than taking the innermost: written
				// `if (x) { go(); }` on one line, the innermost is the call, and the branch is what
				// was meant.
				const branch = nodesAt(blueprint, line).find(candidate => candidate.kind === 'branch');
				if (!branch) {
					complain(`line ${line} is not a branch, so there is no else to add`);
					break;
				}
				if (branch.hasElse) {
					complain(`the branch on line ${line} already has an else`);
					break;
				}
				changes.push({ op: 'addElse', node: branch.id });
				break;
			}
			case 'wrap': {
				const kind = typeof entry.kind === 'string' ? entry.kind : '';
				if (!WRAP_KINDS.includes(kind as WrapKind)) {
					complain(`${kind || 'that'} is not a block statements can be put inside`);
					break;
				}
				const toLine = Number.isInteger(entry.toLine) ? entry.toLine as number : line;
				if (toLine < line) {
					complain(`line ${toLine} comes before line ${line}`);
					break;
				}
				// A range that ends halfway through a statement is not a run of statements. Wrapping
				// what is left of one would be a different change from the one asked for, so it is
				// reported rather than trimmed to fit.
				const cut = statements(blueprint).find(candidate =>
					(candidate.startLine < line && line <= candidate.endLine && candidate.endLine < toLine)
					|| (line <= candidate.startLine && candidate.startLine <= toLine && candidate.endLine > toLine));
				if (cut) {
					complain(`lines ${line} to ${toLine} cut through the ${cut.title} on line ${cut.startLine}`);
					break;
				}
				// Only the outermost: a branch and the statements in its body are one statement as
				// far as wrapping goes, and naming both would be naming the same lines twice.
				const inside = statements(blueprint).filter(candidate =>
					candidate.startLine >= line && candidate.endLine <= toLine);
				const outermost = inside.filter(candidate => !inside.some(other => other !== candidate
					&& other.startLine <= candidate.startLine && candidate.endLine <= other.endLine));
				if (!outermost.length) {
					complain(`no statements on lines ${line} to ${toLine}`);
					break;
				}
				changes.push({ op: 'wrap', nodes: outermost.map(candidate => candidate.id), kind: kind as WrapKind });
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

/**
 * The files a Blueprint can draw, so a card only offers a graph where there could be one.
 *
 * Asked of the path rather than of the Blueprint, deliberately: the answer is wanted for every edit
 * card the moment it is drawn, and reaching across to the other extension for it would start that
 * extension up on the strength of somebody having been shown a change to a README.
 *
 * `scriptKindOf` over there reads anything it is given as TypeScript when it recognises nothing, so
 * this cannot be left to it: a change to a `.md` would come back as a file that parses to nothing
 * and a refusal nobody could act on.
 */
export function drawableAsGraph(path: string): boolean {
	return /\.(tsx?|jsx?|mts|cts|mjs|cjs)$/i.test(path);
}

/**
 * Why a change could not be drawn as a difference in the graph, in the words this card shows.
 *
 * Written here rather than fetched from the Blueprint: the two extensions share a type and not a
 * runtime, and a refusal is a sentence to somebody reading a card in this panel, which is a
 * different audience from somebody looking at a canvas. What must not drift is the set of reasons,
 * and a test holds this against the union declared in the shared API file.
 */
export function describeDiffRefusal(reason: Exclude<BlueprintDiffOutcome, 'shown'>): string {
	switch (reason) {
		case 'severalFunctions':
			return 'this change reaches into more than one function, and a graph is of one';
		case 'noFunction':
			return 'this change is not inside a function, so there is no graph of it';
		case 'notDrawable':
			return 'the result would not be a file this can read, so there is no graph of it';
		case 'noChange':
			return 'nothing in the graph of that function would be different';
	}
}

/** What each kind of change is called where a person reads the list. */
const CHANGE_WORDS: Record<BlueprintChangeDto['op'], string> = {
	setValue: 'Change a value',
	insertAfter: 'Add a statement',
	remove: 'Remove a statement',
	move: 'Move a statement',
	setNote: 'Comment',
	replace: 'Rewrite a statement',
	addElse: 'Add an else',
	wrap: 'Wrap in a block',
};

/** What a change writes, for the kinds that write something. */
function textOf(change: BlueprintChangeDto): string | undefined {
	switch (change.op) {
		case 'setValue':
		case 'insertAfter':
		case 'replace':
		case 'setNote':
			return change.text;
		default:
			return undefined;
	}
}

/** The longest a line of code is quoted in the list before it is cut. */
const QUOTED_CHARS = 90;

function quoted(code: string): string {
	const line = code.replace(/\s+/g, ' ').trim();
	const cut = line.length > QUOTED_CHARS ? `${line.slice(0, QUOTED_CHARS - 1)}…` : line;
	return `\`${cut.replace(/`/g, '\'')}\``;
}

/**
 * The answer a Blueprint request leaves in the conversation: what was proposed, which of it the
 * planner would refuse and why, and where to say yes. The same list the canvas shows, so the two
 * places cannot tell the reader different things about one set of changes.
 */
export function describeProposal(name: string, verdicts: readonly ChangeVerdictDto[], unresolved: readonly string[]): string {
	const usable = verdicts.filter(verdict => verdict.accepted).length;
	const lines = verdicts.map((verdict, index) => {
		const what = CHANGE_WORDS[verdict.change.op];
		const shown = verdict.before && verdict.after && verdict.before !== verdict.after
			? `${quoted(verdict.before)} → ${quoted(verdict.after)}`
			: verdict.after ? quoted(verdict.after) : verdict.before ? quoted(verdict.before) : textOf(verdict.change) ? quoted(textOf(verdict.change)!) : '';
		const refused = verdict.accepted ? '' : ` - *refused: ${verdict.reason ?? 'the planner would not take it'}*`;
		return `${index + 1}. ${what}${shown ? `: ${shown}` : ''}${refused}`;
	});
	const head = usable === verdicts.length
		? `Proposed ${verdicts.length === 1 ? 'one change' : `${verdicts.length} changes`} to **${name}**. They are on the Blueprint for review: nothing is applied until you pick them there.`
		: `Proposed ${verdicts.length === 1 ? 'one change' : `${verdicts.length} changes`} to **${name}**, ${usable === 0 ? 'none' : usable} of which can be applied. They are on the Blueprint for review: nothing is applied until you pick them there.`;
	const missed = unresolved.length
		? [`\n${unresolved.length === 1 ? 'One more could' : `${unresolved.length} more could`} not be placed in ${name}: ${unresolved.join('; ')}.`]
		: [];
	return [head, '', ...lines, ...missed].join('\n');
}
