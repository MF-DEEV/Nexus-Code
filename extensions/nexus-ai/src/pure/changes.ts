/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { FileChange, TurnSummary } from './checkpoints';

// Every word the reader sees or hears about what a turn did to their files.
//
// The panel draws and nothing else, which means it must not be the one deciding whether to say "1
// file" or "1 files", whether the button says Undo or Undo the rest, or whether there is a button
// at all. All of that is here, where it can be read and tested without a browser.
//
// Two strings per row, deliberately. What is on screen is short because the panel can be 170px
// wide: "3 files" and "+42" and "-7", laid out. What a screen reader is given is a sentence,
// because a reader reads `+42` as "plus forty two" and a middle dot as "middle dot", and a row that
// sounds like punctuation is a row nobody can use.

/** Where a turn's changes stand. One class on the row, and it decides every button. */
export type ChangesState = 'open' | 'partial' | 'undone' | 'stale';

export interface TurnChanges {
	readonly state: ChangesState;
	/** What the row says first: "3 files", "Undone", "Cannot be undone now". */
	readonly said: string;
	/** "+42", or empty where there is nothing to say and the span should not be drawn at all. */
	readonly added: string;
	readonly removed: string;
	/** The same thing as a sentence, for anyone listening rather than looking. */
	readonly spoken: string;
	/** Why some of it did not happen, named. Empty where all of it did. */
	readonly why: string;
	/** The label on each button, or empty where that button is not offered. */
	readonly review: string;
	readonly undo: string;
	readonly redo: string;
}

export interface SessionChanges {
	readonly said: string;
	readonly added: string;
	readonly removed: string;
	readonly spoken: string;
	readonly canReview: boolean;
	readonly canUndo: boolean;
}

/** "1 file", "3 files" - the one bit of grammar that would otherwise be in the webview. */
export function filesLabel(count: number): string {
	return count === 1 ? '1 file' : `${count} files`;
}

function countLabel(count: number, sign: string): string {
	return count > 0 ? `${sign}${count}` : '';
}

function spokenCounts(files: number, added: number, removed: number): string {
	const parts = [`${filesLabel(files)} changed`];
	if (added > 0) {
		parts.push(`${added} ${added === 1 ? 'line' : 'lines'} added`);
	}
	if (removed > 0) {
		parts.push(`${removed} ${removed === 1 ? 'line' : 'lines'} removed`);
	}
	return `${parts.join(', ')}.`;
}

/**
 * The row drawn under an answer, or nothing at all where the answer changed nothing.
 *
 * Nothing is the common case for a question, and a row saying "0 files" under every one of them is
 * noise that teaches the reader to stop looking at the row that matters.
 */
export function describeChanges(summary: TurnSummary, state: ChangesState, held: readonly string[] = [], canRedo = false, canUndo = true): TurnChanges | undefined {
	if (summary.files.length === 0) {
		return undefined;
	}
	const counts = { added: countLabel(summary.added, '+'), removed: countLabel(summary.removed, '-') };

	if (state === 'undone') {
		return {
			state,
			said: 'Undone',
			added: '',
			removed: '',
			spoken: `Undone. ${filesLabel(summary.files.length)} put back.`,
			why: '',
			review: '',
			undo: '',
			// Only where there is really a way forward. A Redo that answers "there is no way
			// forward from here" is a button that should not have been drawn.
			redo: canRedo ? 'Redo' : '',
		};
	}
	if (state === 'stale') {
		return {
			state,
			said: 'Cannot be undone now',
			added: '',
			removed: '',
			spoken: `The changes from this answer cannot be undone now. ${whyOf(held)}`.trim(),
			why: whyOf(held),
			review: '',
			undo: '',
			redo: '',
		};
	}

	const partial = state === 'partial';
	return {
		state,
		said: filesLabel(summary.files.length),
		...counts,
		spoken: `${spokenCounts(summary.files.length, summary.added, summary.removed)}${partial ? ` ${whyOf(held)}` : ''}`.trim(),
		why: partial ? whyOf(held) : '',
		review: 'Review',
		// A different word where some of it is already refused, because "Undo" on a row that cannot
		// undo everything is a promise the next click will not keep.
		//
		// And no word at all on anything but the last answer that changed something. Putting back an
		// earlier one means putting back everything after it too - there is no way to unpick one
		// answer from the middle without deciding what the later ones meant - and a button called
		// Undo that quietly reverts three more answers is the worst thing this feature could do.
		// That operation exists and is the checkpoint on the question, where it is named for what it
		// is and asks first.
		undo: canUndo ? (partial ? 'Undo the rest' : 'Undo') : '',
		redo: '',
	};
}

/** Which files were left alone, named. A refusal nobody can act on is a refusal not worth making. */
function whyOf(held: readonly string[]): string {
	if (held.length === 0) {
		return '';
	}
	if (held.length === 1) {
		return `${held[0]} has changed since, so it was left alone.`;
	}
	if (held.length === 2) {
		return `${held[0]} and ${held[1]} have changed since, so they were left alone.`;
	}
	return `${held[0]}, ${held[1]} and ${held.length - 2} more have changed since, so they were left alone.`;
}

/** What the whole conversation has done to the workspace, for the strip above the composer. */
export function describeSession(files: readonly FileChange[], added: number, removed: number): SessionChanges | undefined {
	if (files.length === 0) {
		return undefined;
	}
	return {
		said: filesLabel(files.length),
		added: countLabel(added, '+'),
		removed: countLabel(removed, '-'),
		spoken: spokenCounts(files.length, added, removed),
		canReview: true,
		canUndo: true,
	};
}

/** The status bar entry. A codicon and a count: anything longer crowds out the editor's own. */
export function statusText(session: SessionChanges): string {
	return `$(diff-multiple) ${session.said}`;
}

/** What the status bar says on hover: the files themselves, because the count alone names nothing. */
export function statusLines(session: SessionChanges, files: readonly FileChange[]): readonly string[] {
	const head = `Nexus AI has changed ${session.said} in this conversation.`;
	const listed = files.slice(0, 12).map(file => {
		const counts = [countLabel(file.added, '+'), countLabel(file.removed, '-')].filter(Boolean).join(' ');
		const note = file.created ? ' (new)' : '';
		return `- ${file.path}${note}${counts ? ` ${counts}` : ''}`;
	});
	const rest = files.length > listed.length ? [`- and ${files.length - listed.length} more`] : [];
	return [head, ...listed, ...rest];
}
