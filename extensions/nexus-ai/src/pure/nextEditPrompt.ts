/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Asking a model what goes at a place found without one.
//
// `pure/nextEdit.ts` can repeat a substitution: the same name, somewhere else. It cannot finish a
// change that is not a copy of itself - a parameter added to a signature does not turn the other
// call sites into the same text, and that is most of what a person actually does after the first
// edit. So the place is still found by reading the code, and only *what goes in it* is asked.
//
// **The question is a rewrite, not a diff.** The model is shown the change already made, the code
// around one other place, and that place between conflict markers, and it writes the place again.
// Asking a small local model for a patch means asking it to count lines, which it cannot do; asking
// it to write six tokens between two markers it has seen a million times in its training data is
// the same question in a shape it can answer. The format is Zed's, published with its dataset, in
// the variant that rides on the plain fill-in-the-middle markers `qwen2.5-coder` already uses - so
// this needs no new provider method: it is `infill`, with both halves non-empty by construction.
//
// **`NO_EDITS` is the most important token in it.** Most places offered to a model want nothing
// done to them, and a model with no way to say so will invent something rather than stay quiet. It
// is a plain word in the answer rather than a stop sequence, because a stop sequence is removed
// before anybody sees it and "the model refused" would then be indistinguishable from "the model
// wrote nothing".

/** The marker each half of the question is fenced with. Git's, because every model has read them. */
export const CURRENT = '<<<<<<< CURRENT';
export const SEPARATOR = '=======';
export const UPDATED = '>>>>>>> UPDATED';
/** How the model says that nothing belongs here. */
export const NO_EDITS = 'NO_EDITS';

/** The markers as prefixes, because a model closes the region in whichever spelling it remembers. */
const MARKER_START = '<<<<<<<';
const MARKER_END = '>>>>>>>';

/** The change that was just made, as the model is shown it. */
export interface EditEvent {
	readonly path: string;
	/** Zero-based. Written out one-based, as a diff does. */
	readonly line: number;
	readonly was: string;
	readonly now: string;
}

/** One place worth asking about: the line itself, and enough either side to read it. */
export interface Site {
	readonly path: string;
	readonly before: readonly string[];
	readonly region: string;
	readonly after: readonly string[];
	/**
	 * Zero-based line of `region` in the file. Only needed where the change just made may sit inside
	 * the window, which is what Sweep's "before" half has to show as it was.
	 */
	readonly line?: number;
}

/** The two halves of a fill-in-the-middle request, and what ends it. */
export interface Framed {
	readonly prefix: string;
	readonly suffix: string;
	readonly stop: readonly string[];
}

/**
 * The change just made, written as a diff of one line.
 *
 * Every pattern this feature reads is one line replaced by one line, so this is the whole of what a
 * unified diff would say and none of the arithmetic it would need.
 */
export function historyDiff(event: EditEvent): string {
	const at = event.line + 1;
	return [
		`--- a/${event.path}`,
		`+++ b/${event.path}`,
		`@@ -${at},1 +${at},1 @@`,
		`-${event.was}`,
		`+${event.now}`,
	].join('\n');
}

/**
 * The question, in the shape the model was trained to read a repository in.
 *
 * Everything that is context - the edit already made, the file's name - goes in the prefix, and the
 * suffix holds only the code after the place being asked about. That is not a preference: Ollama
 * decides a request is a fill-in-the-middle request on both halves being non-empty, and a model
 * trained on `<|file_sep|>` treats what follows it as code rather than as something to imitate.
 */
export function frameNextEdit(event: EditEvent, site: Site, family: string | undefined, repoName: string, stops: readonly string[]): Framed {
	const separator = family === 'qwen' ? '<|file_sep|>' : family === 'starcoder' ? '<file_sep>' : undefined;
	const head = separator
		? `${family === 'qwen' ? '<|repo_name|>' : '<repo_name>'}${repoName}\n`
		+ `${separator}edit_history\n${historyDiff(event)}\n\n${separator}${site.path}\n`
		// Every other family gets the same thing as a comment: the only form that cannot break the
		// syntax of the file whatever the model does with it.
		: `// the change just made, in ${event.path}\n`
		+ `${historyDiff(event).split('\n').map(line => `// ${line}`).join('\n')}\n\n// ${site.path}\n`;

	const prefix = `${head}${site.before.join('\n')}\n${CURRENT}\n${site.region}\n${SEPARATOR}\n`;
	const suffix = `\n${site.after.join('\n')}\n`;
	// The markers are given as their prefixes rather than in full. Asked this question for real,
	// `qwen2.5-coder:7b` closed the region with `>>>>>>> OTHER` - the other spelling git uses - and
	// carried on writing the rest of the function underneath it. A stop sequence that only matches
	// the exact words we wrote would not have caught that.
	// `NO_EDITS` is deliberately absent: it has to survive into the answer to be read.
	return { prefix, suffix, stop: [MARKER_END, MARKER_START, SEPARATOR, ...stops] };
}

export type NextEditReply =
	| { readonly kind: 'edit'; readonly replacement: string }
	| { readonly kind: 'no' }
	| { readonly kind: 'unusable'; readonly why: string };

/**
 * What came back, or why it cannot be used.
 *
 * Refusing is the common case and the cheap one. What is being proposed here replaces a line
 * somebody is not looking at, so anything that is not plainly one line of code in the same shape as
 * the one it replaces is thrown away rather than tidied up: a model that answered with an
 * explanation, or with the whole function, or with the line it was given, has not answered.
 */
export function parseNextEdit(reply: string, region: string, stops: readonly string[]): NextEditReply {
	const text = reply.replace(/\r\n/g, '\n');
	if (new RegExp(`(^|\\s)${NO_EDITS}(\\s|$)`).test(text)) {
		return { kind: 'no' };
	}
	for (const stop of stops) {
		if (text.includes(stop)) {
			return { kind: 'unusable', why: `wrote ${stop} as text` };
		}
	}
	if (text.includes('<|cursor|>')) {
		return { kind: 'unusable', why: 'wrote a cursor marker as text' };
	}
	// Everything from the first conflict marker onwards is the model saying the region ended - in
	// whatever spelling - and then writing past it. That is not part of the answer.
	const all = text.split('\n');
	const ends = all.findIndex(line => line.startsWith(MARKER_START) || line.startsWith(MARKER_END) || line.trim() === SEPARATOR);
	const lines = (ends >= 0 ? all.slice(0, ends) : all).filter((line, at) => at === 0 || line.trim().length > 0);
	const replacement = (lines[0] ?? '').replace(/\s+$/, '');
	if (replacement.trim().length === 0) {
		return { kind: 'unusable', why: 'empty' };
	}
	if (lines.length > 1) {
		return { kind: 'unusable', why: 'more than one line for a one-line place' };
	}
	if (replacement.trim() === region.trim()) {
		return { kind: 'no' };
	}
	// A rewrite that throws away the indentation it was given is a rewrite of a different line.
	if (indentOf(replacement) !== indentOf(region)) {
		return { kind: 'unusable', why: 'changed the indentation' };
	}
	return { kind: 'edit', replacement };
}

function withoutTrailingBlanks(lines: string[]): string[] {
	let end = lines.length;
	while (end > 0 && lines[end - 1] === '') {
		end--;
	}
	return lines.slice(0, end);
}

function indentOf(line: string): string {
	return line.slice(0, line.length - line.trimStart().length);
}

/**
 * The narrowest span of the line that actually changed, so the editor draws a word being replaced
 * rather than the whole line being rewritten.
 *
 * Returns undefined where the two lines are the same, which the caller reads as nothing to show.
 */
export function narrowTo(was: string, now: string): { readonly column: number; readonly length: number; readonly text: string } | undefined {
	if (was === now) {
		return undefined;
	}
	let start = 0;
	while (start < was.length && start < now.length && was[start] === now[start]) {
		start++;
	}
	let tail = 0;
	while (tail < was.length - start && tail < now.length - start
		&& was[was.length - 1 - tail] === now[now.length - 1 - tail]) {
		tail++;
	}
	return { column: start, length: was.length - tail - start, text: now.slice(start, now.length - tail) };
}

// **A model trained for this asks the question its own way.** Sweep's next-edit model
// (`sweepai/sweep-next-edit-1.5B`, a Qwen2.5-Coder fine-tune) was trained on `<|file_sep|>`
// sections: the change just made as a `.diff`, then the window before that change, the window now,
// and an empty `updated/` section it writes the window into. The layout below is its own
// `run_model.py`, character for character. It is a raw prompt - no template, no hole - so it goes
// through `generate`, never `infill`.
//
// It has no word for "nothing": it says so by writing the window back unchanged, which is the only
// way it can answer at all and so is something it was actually trained to do.

/** How a model is asked what goes at the next place. */
export type NextEditFormat = 'fim' | 'sweep';

/** Which prompt a model reads, from its name: a trained format is named for what it was trained on. */
export function nextEditFormatOf(model: string): NextEditFormat {
	return /sweep-next-edit/i.test(model) ? 'sweep' : 'fim';
}

/** The model the library, the Setup walkthrough and the editor's own offer install, exactly as pulled. */
export const NEXT_EDIT_MODEL = 'hf.co/sweepai/sweep-next-edit-1.5B';
/** Said wherever installing it is offered, so nobody is surprised by the download. */
export const NEXT_EDIT_MODEL_SIZE = '1.5 GB';

/** Whether a model is one trained for next edit, which answers no question and fills no hole. */
export function isNextEditModel(model: string): boolean {
	return nextEditFormatOf(model) === 'sweep';
}

/** A next-edit model among the ones installed on this machine, or nothing. */
export function installedNextEditModel(installed: readonly string[]): string | undefined {
	return installed.find(isNextEditModel);
}

/**
 * The model that answers next-edit questions: the one named in `nextEdit.model`, else one trained
 * for this that is installed - unless the reader turned that off - else nothing, which means the
 * Tab model where `useModel` says to borrow it.
 *
 * Installed is enough. Somebody who pressed Install on a model whose whole job is this has said yes,
 * and a second switch after the download is a switch nobody finds.
 */
export function nextEditModelFor(named: string, installed: string | undefined, useInstalled: boolean): string {
	const chosen = named.trim();
	// The card's Turn Off is about the model trained for this, however it was chosen: named in the
	// setting or simply installed. A Tab-style model named there is somebody else's choice.
	if (chosen && !(isNextEditModel(chosen) && !useInstalled)) {
		return chosen;
	}
	return useInstalled && installed ? installed : '';
}

/**
 * Whether stage 2 asks a model at all: the switch, or a model trained for this named in
 * `nextEdit.model`. Naming one is installing it and pointing at it, which is a clearer yes than any
 * switch; borrowing the Tab model still waits for the switch, because that is the case measured as
 * an interruption.
 */
export function asksAModel(useModel: boolean, named: string): boolean {
	return useModel || nextEditFormatOf(named.trim()) === 'sweep';
}

/**
 * Lines either side of the place: what the reader set, else 8 for a model that fills one line and 4
 * for Sweep, which writes the whole window back and so pays for every line of it in output.
 */
export function contextLinesFor(set: number | undefined, named: string): number {
	if (set !== undefined) {
		return Math.max(0, Math.floor(set));
	}
	return nextEditFormatOf(named.trim()) === 'sweep' ? 4 : 8;
}

const FILE_SEP = '<|file_sep|>';
/** What ends Sweep's answer: the next section, or the end of the text. From its own example. */
export const SWEEP_STOPS: readonly string[] = [FILE_SEP, '</s>'];

/** The lines of the window as they stand now: before, the place, after. */
export function windowOf(site: Site): string[] {
	return [...site.before, site.region, ...site.after];
}

/**
 * The window as it was before the change just made.
 *
 * Usually the same as the window now - the change was somewhere else, which is why there is a next
 * place at all. Where the window is in the same file and reaches the line that changed, that line
 * is shown as it was, or the model is told nothing happened here when something just did.
 */
function windowBefore(event: EditEvent, site: Site): string[] {
	const now = windowOf(site);
	if (site.line === undefined || site.path !== event.path) {
		return now;
	}
	const at = event.line - (site.line - site.before.length);
	if (at < 0 || at >= now.length || now[at] !== event.now) {
		return now;
	}
	const was = [...now];
	was[at] = event.was;
	return was;
}

/** Sweep's question: the change as a diff section, the window before it and now, and an open section. */
export function frameSweep(event: EditEvent, site: Site): string {
	return [
		`${FILE_SEP}${event.path}.diff`,
		'original:',
		event.was,
		'updated:',
		event.now,
		`${FILE_SEP}original/${site.path}`,
		windowBefore(event, site).join('\n'),
		`${FILE_SEP}current/${site.path}`,
		windowOf(site).join('\n'),
		`${FILE_SEP}updated/${site.path}`,
	].join('\n');
}

/**
 * How many tokens Sweep needs to write the window back: it always writes all of it, so the budget
 * is the window's, not the place's. Three characters to a token, the rule `tokensFor` uses, and
 * room for the place to grow.
 */
export function sweepMaxTokens(site: Site): number {
	const chars = windowOf(site).join('\n').length;
	return Math.min(1024, Math.ceil(chars / 3) + 64);
}

/**
 * What Sweep wrote, as the same answer `parseNextEdit` gives.
 *
 * The whole window comes back. Anything but the place itself being different is thrown away: the
 * place is the only line this feature has looked at and checked is still there, and an answer that
 * rewrites its neighbours is an answer to a question nobody asked here. The line it wrote for the
 * place then goes through the same rules as any other model's: one line, same indentation.
 */
export function parseSweep(reply: string, site: Site): NextEditReply {
	const text = reply.replace(/\r\n/g, '\n');
	if (text.includes(FILE_SEP)) {
		return { kind: 'unusable', why: `wrote ${FILE_SEP} as text` };
	}
	// The section header ends the prompt without a newline, so the window starts after one.
	const body = text.startsWith('\n') ? text.slice(1) : text;
	// Trailing whitespace and trailing blank lines are not part of the answer on either side: the
	// model ends its section with a newline or two whatever the window ended with, and a window that
	// ends in a blank line - every place near the end of a file that ends with a newline - would
	// otherwise never line up with what came back, and a right answer would read as a rewrite.
	const trimmedWas = withoutTrailingBlanks(windowOf(site).map(line => line.replace(/\s+$/, '')));
	const trimmedNow = withoutTrailingBlanks(body.split('\n').map(line => line.replace(/\s+$/, '')));
	if (trimmedWas.join('\n') === trimmedNow.join('\n')) {
		return { kind: 'no' };
	}
	// Lines that agree from either end; the rest is what the model changed.
	let head = 0;
	while (head < trimmedWas.length && head < trimmedNow.length && trimmedWas[head] === trimmedNow[head]) {
		head++;
	}
	let tail = 0;
	while (tail < trimmedWas.length - head && tail < trimmedNow.length - head
		&& trimmedWas[trimmedWas.length - 1 - tail] === trimmedNow[trimmedNow.length - 1 - tail]) {
		tail++;
	}
	const place = site.before.length;
	const changedWas = trimmedWas.slice(head, trimmedWas.length - tail);
	const changedNow = trimmedNow.slice(head, trimmedNow.length - tail);
	if (head !== place || changedWas.length !== 1) {
		return { kind: 'unusable', why: 'changed something other than the place' };
	}
	if (changedNow.length !== 1) {
		return { kind: 'unusable', why: 'more than one line for a one-line place' };
	}
	const replacement = changedNow[0];
	if (replacement.trim().length === 0) {
		return { kind: 'unusable', why: 'empty' };
	}
	if (indentOf(replacement) !== indentOf(site.region)) {
		return { kind: 'unusable', why: 'changed the indentation' };
	}
	return { kind: 'edit', replacement };
}
