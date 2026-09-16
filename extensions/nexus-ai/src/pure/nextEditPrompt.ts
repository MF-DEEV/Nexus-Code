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
