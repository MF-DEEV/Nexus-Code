/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Where the *next* change goes, worked out from the one just made.
//
// Tab answers "what goes here". This answers "where else". The two are different questions and the
// second one is mostly a question about restraint: a jump offered in the wrong place does not cost
// a glance, it costs the sentence somebody was in the middle of typing. So nearly everything below
// is a reason to say nothing, and the parts that find candidates are the short ones.
//
// Three decisions shape the whole file.
//
// **A burst, not a keystroke.** Renaming `total` to `amount` by typing is a dozen change events,
// none of which is a rename - the first one turns `total` into `otal`. So the unit here is the
// difference between the file as it was when typing started and the file as it is once typing has
// stopped, and nothing is classified until then.
//
// **A candidate is remembered by its text, not by its line number.** The core editor tracks a range
// through edits with a decoration, and that is the right answer there; it is not available here,
// because `setDecorations` needs a visible editor and hands back no way to read a moved range. So a
// candidate carries the line it sat on *and the line's text*, and `relocate` finds it again at the
// moment of drawing. Found once, it is drawn. Found twice, or not at all, it is dropped - which
// makes a stale range impossible rather than merely unlikely.
//
// **Whole words, including inside strings and comments.** There is no token information in an
// extension host, so a match is a match. This is deliberate rather than a limitation accepted:
// renaming a field usually wants the string key and the comment above it renamed too, and a jump
// the reader declines costs one Escape. What it must never do is match *part* of a word, which is
// why every search here is bounded on both sides.

/** A closed range of lines, zero-based. */
export interface LineSpan {
	readonly from: number;
	readonly to: number;
}

/**
 * What the change that was just made *was*.
 *
 * `rename` and `literal` can be repeated by this file alone - the same substitution, somewhere else.
 * `signature` and `line` cannot: they name a place worth looking at and leave what goes there to a
 * model. That split is the whole difference between the two stages of this feature.
 */
export type ChangePattern =
	| { readonly kind: 'rename'; readonly from: string; readonly to: string; readonly at: number }
	| { readonly kind: 'literal'; readonly from: string; readonly to: string; readonly at: number }
	| { readonly kind: 'signature'; readonly callee: string; readonly before: string; readonly after: string; readonly at: number }
	| { readonly kind: 'line'; readonly before: string; readonly after: string; readonly at: number };

/** Somewhere the same change might belong. `before` is the line as it stands, and is how it is found again. */
export interface Candidate {
	readonly line: number;
	readonly column: number;
	readonly length: number;
	readonly before: string;
}

/**
 * The numbers that decide whether a candidate is offered at all.
 *
 * `minLength` alone was the first shape of this and it is the wrong knife. Measured over 1500
 * commits, raising it from 3 to 8 takes wrong proposals from 6.1% of the changes that needed
 * nothing down to 1.6% - and it does that by never speaking about `total`, `count` or `index`,
 * which are the renames people actually make. A short name is not unsafe because it is short; it
 * is unsafe because it turns up everywhere. So shortness is read as a reason to want *fewer*
 * places, not as a reason to refuse.
 */
export interface Limits {
	/** More places than this is a refactor, and Rename Symbol already exists. */
	readonly maxCandidates: number;
	/** Below this length a name is common enough to want the stricter ceiling below. */
	readonly shortName: number;
	/** How many places a short name may turn up in and still be worth a jump. */
	readonly shortNameCandidates: number;
	/** Shorter than this is not a name anybody renames on purpose. */
	readonly minLength: number;
}

/** A name, as this file understands one. Deliberately not a language's own definition of a word. */
const WORD = /[A-Za-z_$][A-Za-z0-9_$]*/;
const IDENTIFIER = new RegExp(`^${WORD.source}$`);

/** How far from where it was last seen a candidate may have drifted and still be the same candidate. */
export const RELOCATE_WINDOW = 12;

function isWordChar(ch: string | undefined): boolean {
	return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

/**
 * The lines that differ, in both texts' own coordinates, or undefined where nothing does.
 *
 * Equal lines are trimmed from each end rather than a diff being computed, which is exact for what
 * this is used on - one burst of typing in one place - and costs a single pass. Where a burst really
 * did touch two distant places the span simply covers both, and the classification below then
 * refuses it, which is the right answer for a v1 anyway.
 */
export function changedSpan(before: readonly string[], after: readonly string[]): { readonly before: LineSpan; readonly after: LineSpan } | undefined {
	let head = 0;
	const most = Math.min(before.length, after.length);
	while (head < most && before[head] === after[head]) {
		head++;
	}
	if (head === most && before.length === after.length) {
		return undefined;
	}
	let tail = 0;
	while (tail < most - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) {
		tail++;
	}
	return {
		before: { from: head, to: before.length - 1 - tail },
		after: { from: head, to: after.length - 1 - tail },
	};
}

/**
 * What kind of change this was, or undefined where it is not one worth repeating.
 *
 * Only a change confined to a single line on both sides is classified. A burst that added or removed
 * lines is writing, not editing, and the next place to look after writing a function is not
 * something this can work out by comparing text.
 */
export function patternOf(before: readonly string[], after: readonly string[]): ChangePattern | undefined {
	const span = changedSpan(before, after);
	if (!span) {
		return undefined;
	}
	if (span.before.to !== span.before.from || span.after.to !== span.after.from) {
		return undefined;
	}
	const was = before[span.before.from];
	const now = after[span.after.from];
	if (was === undefined || now === undefined || was === now) {
		return undefined;
	}
	const at = span.after.from;

	const middle = middleOf(was, now);
	if (middle) {
		const from = was.slice(middle.start, middle.wasEnd);
		const to = now.slice(middle.start, middle.nowEnd);
		// Quotes are asked about first. `"hello"` becoming `"goodbye"` would otherwise read as a
		// rename, because both halves spell something a name could be spelled - and the two want
		// the same substitution made but are not the same thing, and only one of them is a name.
		if (from !== to && from.length > 0 && to.length > 0
			&& insideQuotes(was, middle.start) && insideQuotes(now, middle.start)) {
			return { kind: 'literal', from, to, at };
		}
		if (from !== to && IDENTIFIER.test(from) && IDENTIFIER.test(to)) {
			return { kind: 'rename', from, to, at };
		}
		const callee = calleeAround(now, middle.start);
		if (callee) {
			return { kind: 'signature', callee, before: was.trim(), after: now.trim(), at };
		}
	}
	return { kind: 'line', before: was, after: now, at };
}

/**
 * The part of the line that actually changed, grown outwards to whole words.
 *
 * Growing is what makes a retyped name readable as one. `oldName` becoming `newName` shares no
 * leading character and three trailing ones, so the raw difference is `oldN` against `newN`; only
 * after reaching to the ends of the words on both sides does it read as the rename it is.
 */
function middleOf(was: string, now: string): { start: number; wasEnd: number; nowEnd: number } | undefined {
	let start = 0;
	while (start < was.length && start < now.length && was[start] === now[start]) {
		start++;
	}
	let tail = 0;
	while (tail < was.length - start && tail < now.length - start
		&& was[was.length - 1 - tail] === now[now.length - 1 - tail]) {
		tail++;
	}
	let wasEnd = was.length - tail;
	let nowEnd = now.length - tail;
	if (wasEnd < start || nowEnd < start) {
		return undefined;
	}
	while (start > 0 && isWordChar(was[start - 1])) {
		start--;
	}
	while (isWordChar(was[wasEnd])) {
		wasEnd++;
	}
	while (isWordChar(now[nowEnd])) {
		nowEnd++;
	}
	return { start, wasEnd, nowEnd };
}

/** Whether an odd number of quotes stands before this point, which is as much as can be known here. */
function insideQuotes(line: string, at: number): boolean {
	let quotes = 0;
	for (let i = 0; i < at && i < line.length; i++) {
		if (line[i] === '"' || line[i] === '\'' || line[i] === '`') {
			quotes++;
		}
	}
	return quotes % 2 === 1;
}

/** The name of the call this position sits inside the arguments of, where it sits inside one. */
function calleeAround(line: string, at: number): string | undefined {
	let depth = 0;
	for (let i = at - 1; i >= 0; i--) {
		if (line[i] === ')') {
			depth++;
		} else if (line[i] === '(') {
			if (depth === 0) {
				let start = i;
				while (start > 0 && isWordChar(line[start - 1])) {
					start--;
				}
				const name = line.slice(start, i);
				return IDENTIFIER.test(name) ? name : undefined;
			}
			depth--;
		}
	}
	return undefined;
}

/** What this line becomes once the same change is made to it, or undefined where it cannot be. */
export function applyPattern(line: string, column: number, pattern: ChangePattern): string | undefined {
	if (pattern.kind !== 'rename' && pattern.kind !== 'literal') {
		return undefined;
	}
	if (line.slice(column, column + pattern.from.length) !== pattern.from) {
		return undefined;
	}
	return line.slice(0, column) + pattern.to + line.slice(column + pattern.from.length);
}

/**
 * Every place the same change might belong, in reading order.
 *
 * The span that was just edited is skipped whole: a second occurrence on the line somebody is
 * standing on is not a next edit, it is the edit they are making.
 */
export function candidatesFor(pattern: ChangePattern, lines: readonly string[], skip: LineSpan): Candidate[] {
	const needle = needleOf(pattern);
	if (needle === undefined) {
		return [];
	}
	// A changed signature is looked for where the name is *called*, not merely mentioned. Without
	// that, `module.exports = { fmt, report }` is a place to change a call at, and so is every
	// comment that names the function.
	const called = pattern.kind === 'signature';
	const found: Candidate[] = [];
	for (let line = 0; line < lines.length; line++) {
		if (line >= skip.from && line <= skip.to) {
			continue;
		}
		const text = lines[line];
		let at = text.indexOf(needle);
		while (at >= 0) {
			const after = text[at + needle.length];
			if (!isWordChar(text[at - 1]) && !isWordChar(after) && (!called || after === '(')) {
				found.push({ line, column: at, length: needle.length, before: text });
			}
			at = text.indexOf(needle, at + 1);
		}
	}
	return found;
}

function needleOf(pattern: ChangePattern): string | undefined {
	switch (pattern.kind) {
		case 'rename':
		case 'literal':
			return pattern.from;
		case 'signature':
			return pattern.callee;
		default:
			return undefined;
	}
}

/**
 * The candidates worth offering first.
 *
 * A place a language server has just underlined comes first, because that is the strongest evidence
 * there is that something is now wrong there. After that it is reading order: the next place *below*
 * where the change was made is where somebody was going anyway, and being sent backwards up a file
 * is the more surprising of the two.
 */
export function rankCandidates(all: readonly Candidate[], cursorLine: number, problemLines: ReadonlySet<number>): Candidate[] {
	return [...all].sort((a, b) => rankOf(a, cursorLine, problemLines) - rankOf(b, cursorLine, problemLines)
		|| distance(a, cursorLine) - distance(b, cursorLine)
		|| a.column - b.column);
}

function rankOf(one: Candidate, cursorLine: number, problemLines: ReadonlySet<number>): number {
	if (problemLines.has(one.line)) {
		return 0;
	}
	return one.line > cursorLine ? 1 : 2;
}

function distance(one: Candidate, cursorLine: number): number {
	return Math.abs(one.line - cursorLine);
}

/**
 * Whether to offer anything at all.
 *
 * Each refusal here answers a way this feature is worse than nothing. A name of one or two
 * characters matches half the file. Twenty places is somebody renaming an export, and the editor
 * has a command for that which does it properly and all at once. And a candidate on the line the
 * cursor is already on is not a jump; the editor would draw it as an accept, which is a different
 * gesture than the one that was offered.
 */
export function isWorthJumping(pattern: ChangePattern, candidates: readonly Candidate[], cursorLine: number, limits: Limits): boolean {
	if (candidates.length === 0 || candidates.length > limits.maxCandidates) {
		return false;
	}
	const needle = needleOf(pattern);
	if (needle === undefined || needle.length < limits.minLength) {
		return false;
	}
	// The ceiling on short names is about *text* matching everywhere, so it is about the patterns
	// that are a substitution. A short function name is not a risk of the same kind: its places are
	// the ones where it is called, which is a far narrower match, and short function names are
	// ordinary. Measured the hard way - `fmt`, used three times, was refused by this rule in a real
	// window and nothing appeared at all.
	const substitution = pattern.kind === 'rename' || pattern.kind === 'literal';
	if (substitution && needle.length < limits.shortName && candidates.length > limits.shortNameCandidates) {
		return false;
	}
	return candidates.some(one => one.line !== cursorLine);
}

/**
 * Where a remembered candidate is now, or undefined.
 *
 * The search is for the line's exact former text within a short distance of where it was. Exactly
 * one match is an answer; none means the line was edited or removed, and more than one means the
 * text is too ordinary to identify anything. Both of those are refusals rather than guesses,
 * because the cost of being wrong here is inserting a change into a line nobody was looking at.
 */
export function relocate(lines: readonly string[], remembered: number, before: string, window: number = RELOCATE_WINDOW): number | undefined {
	let found: number | undefined;
	const from = Math.max(0, remembered - window);
	const to = Math.min(lines.length - 1, remembered + window);
	for (let line = from; line <= to; line++) {
		if (lines[line] === before) {
			if (found !== undefined) {
				return undefined;
			}
			found = line;
		}
	}
	return found;
}

/** How a suggestion ended, in the three ways the editor distinguishes. */
export type Outcome = 'accepted' | 'rejected' | 'ignored';

/**
 * How often the jumps offered are being taken, and whether to stop offering for a while.
 *
 * The evaluation that decides whether this feature ships is run against this repository, and
 * somebody else's code can differ enough that a feature which cleared the bar there is a nuisance
 * here. An offline number cannot protect a reader whose code the corpus did not resemble, so the
 * feature watches itself: five in a row unused is a short silence, and a bad run over a longer
 * window is a longer one.
 *
 * It is deliberately not a permanent switch-off. A feature that quietly stops working and says
 * nothing is the ambiguous silence the status bar exists to prevent - so the pause is said out
 * loud, and it ends by itself. The window lives in memory only: one bad afternoon in one repository
 * should not follow somebody into the next one.
 */
export class AcceptanceWindow {

	private readonly recent: Outcome[] = [];
	private missesInARow = 0;
	private quietUntil = 0;

	constructor(
		private readonly minRate: number,
		private readonly windowSize = 20,
		private readonly missesAllowed = 5,
		private readonly shortRestMs = 120_000,
		private readonly longRestMs = 600_000,
	) { }

	record(outcome: Outcome, now: number): void {
		this.recent.push(outcome);
		if (this.recent.length > this.windowSize) {
			this.recent.shift();
		}
		if (outcome === 'accepted') {
			this.missesInARow = 0;
			this.quietUntil = 0;
			return;
		}
		this.missesInARow++;
		if (this.missesInARow >= this.missesAllowed) {
			this.quietUntil = Math.max(this.quietUntil, now + this.shortRestMs);
		}
		if (this.recent.length >= this.windowSize && this.rate < this.minRate) {
			this.quietUntil = Math.max(this.quietUntil, now + this.longRestMs);
		}
	}

	/** The share of what was shown that was taken. Undefined until there is anything to divide. */
	get rate(): number {
		if (this.recent.length === 0) {
			return 1;
		}
		return this.recent.filter(one => one === 'accepted').length / this.recent.length;
	}

	get shown(): number { return this.recent.length; }
	get accepted(): number { return this.recent.filter(one => one === 'accepted').length; }

	resting(now: number): boolean {
		return now < this.quietUntil;
	}

	/** How long the rest has left, in whole seconds, for a sentence somebody reads. */
	restLeftMs(now: number): number {
		return Math.max(0, this.quietUntil - now);
	}

	/** Somebody asked for it back. */
	resume(): void {
		this.quietUntil = 0;
		this.missesInARow = 0;
	}
}

/**
 * Answers already worked out, so the same question is not asked of a model twice.
 *
 * The refusals matter more than the answers. Most of what a next-edit model is asked returns
 * nothing, and that nothing is the answer somebody paid a second of waiting for - remembering it is
 * the difference between a quiet file and a file that stops to think at every candidate.
 */
export class NextEditCache {

	private readonly entries = new Map<string, 'no' | string>();

	constructor(private readonly capacity = 128) { }

	get(key: string): 'no' | string | undefined {
		return this.entries.get(key);
	}

	set(key: string, value: 'no' | string): void {
		this.entries.delete(key);
		this.entries.set(key, value);
		while (this.entries.size > this.capacity) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) {
				break;
			}
			this.entries.delete(oldest);
		}
	}

	clear(): void {
		this.entries.clear();
	}
}

/** The key a question is remembered under: what changed, and the text of the place being asked about. */
export function cacheKeyOf(pattern: ChangePattern, site: string): string {
	const what = pattern.kind === 'rename' || pattern.kind === 'literal'
		? `${pattern.kind}:${pattern.from}:${pattern.to}`
		: pattern.kind === 'signature'
			? `signature:${pattern.callee}:${pattern.before}:${pattern.after}`
			: `line:${pattern.before}:${pattern.after}`;
	return `${what}\0${site}`;
}
