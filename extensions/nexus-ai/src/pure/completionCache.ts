/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Not asking again for something already answered.
//
// The obvious cache - remember the completion for this exact cursor position - is nearly useless,
// because the cursor moves on every keystroke and a local model takes long enough that the reader
// has typed two more characters by the time it answers. What makes a completion feel instant is the
// case where the reader types *what the model already suggested*: the answer is known, the only
// question is how much of it they have caught up with.
//
// So a lookup is a longest-prefix search. Remembered against `foo(a` is the completion `, b, c)`;
// after typing `,` the prefix is `foo(a,` and what is left of the remembered answer, ` b, c)`, is
// still the right suggestion. It is handed back with nothing asked of the model at all.

interface Entry {
	readonly prefix: string;
	readonly suffix: string;
	readonly completion: string;
}

/** How much of the text after the cursor has to still match for a remembered answer to hold. */
const SUFFIX_GUARD_CHARS = 40;

export class CompletionCache {

	private readonly entries: Entry[] = [];

	constructor(private readonly capacity = 256) { }

	/**
	 * The completion for this position, if one is already known.
	 *
	 * The longest remembered prefix that the current one starts with wins, and what is returned is
	 * the remainder of its answer once the characters the reader has since typed are taken off. The
	 * text after the cursor is checked too, loosely: an answer worked out for one continuation of
	 * the file is not an answer for a different one.
	 */
	get(prefix: string, suffix: string): string | undefined {
		let best: { entry: Entry; typed: string } | undefined;
		for (const entry of this.entries) {
			if (!prefix.startsWith(entry.prefix)) {
				continue;
			}
			if (!sameAhead(entry.suffix, suffix)) {
				continue;
			}
			const typed = prefix.slice(entry.prefix.length);
			if (!entry.completion.startsWith(typed) || entry.completion.length === typed.length) {
				continue;
			}
			if (!best || entry.prefix.length > best.entry.prefix.length) {
				best = { entry, typed };
			}
		}
		return best ? best.entry.completion.slice(best.typed.length) : undefined;
	}

	set(prefix: string, suffix: string, completion: string): void {
		if (completion.length === 0) {
			return;
		}
		this.entries.unshift({ prefix, suffix, completion });
		if (this.entries.length > this.capacity) {
			this.entries.length = this.capacity;
		}
	}

	/**
	 * Forgets everything. Called when the model changes, because a remembered answer is an answer
	 * from a particular model, and when the document changes somewhere other than at the cursor,
	 * because then the prefixes these were remembered against describe a file that no longer exists.
	 */
	clear(): void {
		this.entries.length = 0;
	}

	get size(): number {
		return this.entries.length;
	}
}

/** Whether two continuations of a file are close enough that one answer serves for both. */
function sameAhead(remembered: string, current: string): boolean {
	return remembered.slice(0, SUFFIX_GUARD_CHARS) === current.slice(0, SUFFIX_GUARD_CHARS);
}
