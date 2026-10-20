/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// From a squiggle to a question, in one click.
//
// The editor already knows what is wrong - a language server drew the line while somebody was
// typing - and the two ways of asking a model about it both made the reader say it again: select the
// code, open a box, and describe in words a problem the editor could have described itself. This is
// what the lightbulb needs to skip that: which of the problems under the caret to offer, which lines
// a fix is allowed to rewrite, and the sentence that asks for it. Nothing here touches the editor, so
// every one of those rules is held by a test rather than by a run.

import { oneLine, Severity, severityRank, severityWord, tidyLine } from './diagnostics';
import { linesOfSelection } from './picked';

/** A place in a document, counting from 0, as the editor's own ranges do. */
export interface Position {
	readonly line: number;
	readonly character: number;
}

/**
 * One problem, as a quick fix carries it from the lightbulb to the command it runs.
 *
 * Plain data rather than the editor's own diagnostic: it crosses a command, and what arrives on the
 * far side has to be something that can be checked field by field.
 */
export interface ProblemAt {
	readonly uri: string;
	/** Workspace-relative, with forward slashes, as every other path the model reads is. */
	readonly path: string;
	/** Where the editor drew it. */
	readonly start: Position;
	readonly end: Position;
	readonly severity: Severity;
	/** Already one line. */
	readonly message: string;
	/** `ts`, `eslint`, whatever drew it. */
	readonly source?: string;
	/** The rule or error number, where there is one. */
	readonly code?: string;
}

/** Lines of a file, counting from 1, both ends included. */
export interface Lines {
	readonly start: number;
	readonly end: number;
}

/** Lines, and how many characters they come to - which is what a reply that repeats them costs. */
export interface Sized extends Lines {
	readonly chars: number;
}

/**
 * One declaration in a file's outline, as far as choosing a region needs to know it.
 *
 * `callable` is a function, a method or a constructor. `value` is a variable, a constant, a field or
 * a property - which is what the outline calls `const App = () => {…}` and a class field holding an
 * arrow function, so a value that spans several lines is as good a region as a function is.
 * Everything else - a class, a module, an interface - is `other` and is never the region by itself:
 * rewriting a whole class to fix one line in it is not what anybody asked for.
 */
export interface OutlineSpan extends Sized {
	readonly kind: 'callable' | 'value' | 'other';
}

/**
 * The most lines a fix may be handed to rewrite.
 *
 * A fix is a rewrite of the whole region, and a local model writes it at the speed it writes.
 * Measured with `qwen2.5-coder:7b` on functions with one type error whose cause was at the top: 20
 * lines took 7 seconds, 40 took 18, 60 took 32 and 80 took 47 - every one of them fixed, with only the
 * line that caused it changed. Past this the problem's own lines are handed over instead, with the
 * function still in front of the model as the code around them.
 */
export const FIX_MOST_LINES = 80;

/**
 * Characters of code per token of reply, rounded down from what was measured (3.26 to 3.40 on
 * tab-indented TypeScript, the model's own comment included). Down, because the mistake that costs
 * something is guessing a reply smaller than it will be. Also what turns a remote model's window
 * into the characters of context a question may carry (`contextBudget` in `pure/context.ts`).
 */
export const CHARS_PER_TOKEN = 3;

/**
 * How much of the reply's token limit the region may take. A reply that reaches the limit stops
 * wherever it is, and 120 lines measured that way came back with 26 of them gone - the rest is room
 * for the comment the model adds on the line it changed, and for a model that is wordier than this one.
 */
export const REPLY_SHARE = 0.8;

/**
 * The most characters the prompt bar takes on at once, whoever asks: `MOST_CHARS` in the workbench's
 * `promptRegion.ts`, repeated here because the two are separate compilations - a test holds them
 * equal. A reply allowed more tokens than that is still never handed more than the bar will take,
 * or the row is offered and the bar then refuses it, saying something about selecting fewer lines to
 * somebody who selected nothing.
 */
export const BAR_MOST_CHARS = 20000;

/** How big a region a fix may be handed, in lines and in characters. */
export interface Limits {
	readonly lines: number;
	readonly chars: number;
}

/** The limits for a reply of at most `maxTokens`: the fixed number of lines, and what fits in the reply. */
export function fixLimits(maxTokens: number): Limits {
	const tokens = Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 0;
	return { lines: FIX_MOST_LINES, chars: Math.min(BAR_MOST_CHARS, Math.floor(tokens * CHARS_PER_TOKEN * REPLY_SHARE)) };
}

/**
 * How many problems under the caret are offered AI actions, two rows each.
 *
 * A spelling checker reports every unknown word on a line, and each of them offered twice is a menu
 * that pushes the language server's own fixes - the ones that do not need a model - off the screen.
 * The worst of them are the ones offered; the rest are one caret move away.
 */
export const MOST_OFFERED = 3;

/**
 * The problems worth a row each, the worst first.
 *
 * Two copies of the same problem - some servers report one twice, and two servers can agree - are
 * one problem, and two identical rows is a menu that looks broken. `of` reads the problem out of
 * whatever the caller is carrying alongside it, so the caller gets its own objects back.
 */
export function offered<T>(items: readonly T[], of: (item: T) => ProblemAt, most: number = MOST_OFFERED): T[] {
	const seen = new Set<string>();
	const kept: T[] = [];
	for (const item of items) {
		const problem = of(item);
		const key = [problem.start.line, problem.start.character, problem.end.line, problem.end.character, problem.severity, problem.source ?? '', problem.code ?? '', problem.message].join('\0');
		if (!seen.has(key)) {
			seen.add(key);
			kept.push(item);
		}
	}
	return kept
		.sort((left, right) => {
			const a = of(left);
			const b = of(right);
			return severityRank(a.severity) - severityRank(b.severity) || a.start.line - b.start.line || a.start.character - b.start.character;
		})
		.slice(0, Math.max(0, most));
}

const SEVERITIES: ReadonlySet<string> = new Set<Severity>(['error', 'warning', 'info', 'hint']);

/**
 * The problem a row carried, checked field by field, or nothing where it is not one.
 *
 * A command can be run by anything - a keybinding, another extension - and what arrives is whatever
 * that sent. A field missing here is `undefined` in a sentence sent to a model; a severity the four
 * do not include is a crash in the sentence that names it; a negative line is a crash in the editor
 * that is asked for it. So each is checked, not trusted.
 */
export function problemFrom(argument: unknown): ProblemAt | undefined {
	if (typeof argument !== 'object' || argument === null) {
		return undefined;
	}
	const one = argument as { [key in keyof ProblemAt]?: unknown };
	const place = (at: unknown): at is Position => {
		const { line, character } = (typeof at === 'object' && at !== null ? at : {}) as { line?: unknown; character?: unknown };
		return Number.isInteger(line) && Number.isInteger(character) && (line as number) >= 0 && (character as number) >= 0;
	};
	const optional = (value: unknown) => value === undefined || typeof value === 'string';
	if (typeof one.uri !== 'string' || typeof one.path !== 'string' || typeof one.message !== 'string'
		|| typeof one.severity !== 'string' || !SEVERITIES.has(one.severity)
		|| !place(one.start) || !place(one.end) || !optional(one.source) || !optional(one.code)) {
		return undefined;
	}
	return one as ProblemAt;
}

/**
 * The whole lines a problem sits on.
 *
 * A problem that ends at the very start of a line did not reach that line - the same rule a
 * selection follows, and the same function, so the two cannot disagree about the case it exists for.
 */
export function problemLines(problem: ProblemAt): Lines {
	return linesOfSelection(problem.start.line, problem.end.line, problem.end.character);
}

function length(lines: Lines): number {
	return lines.end - lines.start + 1;
}

function fits(region: Sized, limits: Limits): boolean {
	return length(region) <= limits.lines && region.chars <= limits.chars;
}

/**
 * Whether a fix can be offered at all. A problem whose own lines are more than a fix may rewrite -
 * a whole-file complaint, one line of a minified bundle - is not one, and a row that opens a bar only
 * for it to refuse is a row that should not have been there.
 */
export function fixable(lines: Sized, limits: Limits): boolean {
	return fits(lines, limits);
}

/**
 * The lines a fix is handed to rewrite.
 *
 * A type error is reported on the token where the types stopped agreeing, and the reason is as often
 * a few lines above it - where the variable was declared, where the parameter was typed. Handed only
 * the line with the squiggle, a model can do nothing about a cause it may not change. So the region
 * is the innermost function around the problem, which is where the cause almost always is.
 *
 * Innermost, but not smaller than the problem: a callback written on the same line as the error
 * (`items.reduce((sum, item) => sum + item.price, '')`) is a function around it that adds nothing,
 * and the one around *that* is what was meant. Beyond the limits, the problem's own lines instead;
 * and a problem that is itself beyond them has no region at all, which is the caller's cue not to
 * offer a fix.
 */
export function fixRegion(lines: Sized, outline: readonly OutlineSpan[], limits: Limits): Lines | undefined {
	if (!fits(lines, limits)) {
		return undefined;
	}
	const own = length(lines);
	const around = outline
		.filter(span => counts(span) && span.start <= lines.start && lines.end <= span.end && length(span) > own)
		.sort((a, b) => length(a) - length(b))[0];
	return around && fits(around, limits)
		? { start: around.start, end: around.end }
		: { start: lines.start, end: lines.end };
}

function counts(span: OutlineSpan): boolean {
	return span.kind === 'callable' || (span.kind === 'value' && span.end > span.start);
}

/**
 * The lines an explanation is sent with: the same function a fix would rewrite, and where there is
 * none that fits, the problem's own lines - at most as many as a fix may take, so a problem that
 * covers a whole file does not send the whole file.
 */
export function explainRegion(lines: Sized, outline: readonly OutlineSpan[], limits: Limits): Lines {
	return fixRegion(lines, outline, limits) ?? { start: lines.start, end: Math.min(lines.end, lines.start + Math.max(1, limits.lines) - 1) };
}

/** How much of a problem's own text is worth naming beside the line it is on. */
const MOST_SPAN_CHARS = 60;

/**
 * What the prompt bar is asked, and what it shows in its box while it is asked.
 *
 * The line is **quoted** rather than numbered, because the model is shown the region and never the
 * line numbers - "line 42" means nothing to it, and the text of the line is something it can find.
 * The token the problem is about is named as well where it is shorter than the line, since a line
 * holds several things and the complaint is about one of them. A blank line is not quoted at all:
 * "on the line ``" reads as a mistake, and a missing brace reported past the end of a block is
 * exactly such a line.
 *
 * The last sentence is the one that was measured. The region is a whole function and the problem is
 * one line of it, and told "change only what the fix needs", `qwen2.5-coder:7b` replied with the one
 * changed line and nothing else - every time at 60 lines, half the time at 20 - which the bar would
 * put in place of the whole function. Told how many lines the region is and that all of them come
 * back, it rewrote 8 functions of 20 to 80 lines out of 8 with only the cause changed. The count is
 * the part that does it: "the whole region" without a number still failed at 60.
 */
export function fixInstruction(problem: ProblemAt, lineText: string, spanText: string, regionLines: number): string {
	const line = tidyLine(lineText).trim();
	const span = oneLine(spanText);
	let asked = `Fix this ${severityWord(problem.severity)}${namedBy(problem)}`;
	if (line.length > 0) {
		asked += ` on the line \`${line}\``;
	}
	if (span.length > 0 && span.length <= MOST_SPAN_CHARS && span !== line) {
		asked += ` at \`${span}\``;
	}
	const message = sentence(problem.message);
	const reply = regionLines > 1
		? `Reply with all ${regionLines} lines of the region, with the fix in them and every other line as it is.`
		: 'Reply with the whole line, with the fix in it.';
	return `${asked}${message ? `: ${message}` : '.'} ${reply}`;
}

/**
 * What the panel is asked. The lines themselves travel as a pinned region beside it, read from the
 * file when the question is sent, so the sentence only has to say where and what.
 */
export function explainProblemQuestion(problem: ProblemAt): string {
	const where = `the ${severityWord(problem.severity)}${namedBy(problem)} at line ${problemLines(problem).start} of \`${problem.path}\``;
	const message = sentence(problem.message);
	return `Explain ${where}${message ? `: ${message}` : '.'} What causes it here, and what would fix it?`;
}

/** How much of a message a row in the lightbulb shows. */
export const MOST_LABEL_CHARS = 50;

/**
 * The part of the row that says which problem it is about. Two problems on one line are two rows
 * each, and "Fix with Nexus AI" four times over is a menu nobody can choose from.
 *
 * Cut by characters as a reader counts them rather than by UTF-16 units, or a message with an emoji
 * in the wrong place is cut through the middle of it and the row ends in half a character. A server
 * that says nothing is named by what it reported instead, so the row does not end in a colon.
 */
export function actionLabel(message: string, severity: Severity = 'error'): string {
	const text = oneLine(message);
	if (text.length === 0) {
		return `${severityWord(severity)} with no message`;
	}
	const characters = Array.from(text);
	if (characters.length <= MOST_LABEL_CHARS) {
		return text;
	}
	return `${characters.slice(0, MOST_LABEL_CHARS - 1).join('').trimEnd()}…`;
}

/** ` (ts 2322)`, ` (eslint no-unused-vars)`, or nothing where the server said neither. */
function namedBy(problem: ProblemAt): string {
	const named = [problem.source, problem.code].filter(one => one).join(' ');
	return named ? ` (${named})` : '';
}

/** The message as the end of a sentence: one line, and a full stop where it had none. */
function sentence(message: string): string {
	const text = oneLine(message);
	return text.length === 0 || /[.!?]$/.test(text) ? text : `${text}.`;
}
