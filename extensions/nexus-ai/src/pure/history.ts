/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Keeping what was said before.
//
// A conversation is found again by its first question - that is what anyone remembers about it -
// so that is its title. The list is ordered by when it was last touched, holds one entry per
// conversation however many times it is written, and is capped: past some number of them nobody is
// going back, and the ones nobody is going back to are the oldest.

/** A conversation as it is kept between sessions. Turns are opaque here; only the shape matters. */
export interface Remembered<Turn> {
	readonly id: string;
	readonly title: string;
	readonly updatedAt: number;
	readonly turns: readonly Turn[];
}

/** How long a title may be before it is cut. Long enough for a real question, short enough to read. */
const TITLE_LENGTH = 64;

/**
 * How a conversation is listed. Whitespace is flattened because a question typed over several
 * lines is still one question, and an empty one still needs something to be called.
 */
export function titleOf(text: string): string {
	const line = text.replace(/\s+/g, ' ').trim();
	if (line.length <= TITLE_LENGTH) {
		return line || 'Untitled';
	}
	// Cut at a word where there is one nearby, rather than through the middle of it.
	const cut = line.slice(0, TITLE_LENGTH - 1);
	const space = cut.lastIndexOf(' ');
	return `${space > TITLE_LENGTH - 20 ? cut.slice(0, space) : cut}…`;
}

/**
 * The list with this conversation at the front, however many times it has been written before.
 * Writing the same one twice must not leave two of it: the panel saves after every answer, so a
 * long conversation would otherwise fill the whole list with copies of itself.
 *
 * `pinned` names conversations that are never the ones dropped: a task still running in the
 * background keeps its transcript here, and a cap that could take it would leave the task with
 * nothing to continue from. The cap then falls on the oldest of the rest - and where everything
 * past it is pinned, the list is simply longer than the cap for as long as that lasts. The entry
 * being written is never dropped either, pinned or not, exactly as before.
 */
export function remember<Turn>(
	kept: readonly Remembered<Turn>[],
	entry: Remembered<Turn>,
	limit: number,
	pinned?: ReadonlySet<string>,
): Remembered<Turn>[] {
	const ordered = [entry, ...kept.filter(one => one.id !== entry.id)];
	let over = ordered.length - Math.max(1, limit);
	if (over <= 0) {
		return ordered;
	}
	// From the old end, so what goes is what nobody was going back to; the front is the entry
	// just written and is never a candidate.
	const survivors: Remembered<Turn>[] = [];
	for (let at = ordered.length - 1; at >= 1; at--) {
		if (over > 0 && !pinned?.has(ordered[at].id)) {
			over--;
			continue;
		}
		survivors.unshift(ordered[at]);
	}
	survivors.unshift(ordered[0]);
	return survivors;
}

/** The list without that conversation. */
export function forget<Turn>(kept: readonly Remembered<Turn>[], id: string): Remembered<Turn>[] {
	return kept.filter(one => one.id !== id);
}
