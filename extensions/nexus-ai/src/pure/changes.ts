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

/** What a whole conversation has done, for the window that lists it turn by turn. */
export interface SessionChanges {
	readonly said: string;
	readonly added: string;
	readonly removed: string;
	readonly spoken: string;
}

/** "1 file", "3 files" - the one bit of grammar that would otherwise be in the webview. */
export function filesLabel(count: number): string {
	return count === 1 ? '1 file' : `${count} files`;
}

/** "+42", or nothing at all where there is nothing to say and the span should not be drawn. */
export function countLabel(count: number, sign: string): string {
	return count > 0 ? `${sign}${count}` : '';
}

function spokenLines(added: number, removed: number): string {
	const parts = [];
	if (added > 0) {
		parts.push(`${added} ${added === 1 ? 'line' : 'lines'} added`);
	}
	if (removed > 0) {
		parts.push(`${removed} ${removed === 1 ? 'line' : 'lines'} removed`);
	}
	return parts.length === 0 ? 'No lines changed.' : `${parts.join(', ')}.`;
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

// --- what is still waiting to be answered ----------------------------------------------------------
//
// The bar above the composer is a queue, not a history. It holds the changes nobody has said yes or
// no to yet, and the moment the last one is answered it is gone. That distinction is the whole
// point of it: a bar that goes on listing files after every change in them has been accepted is a
// bar that has to be dismissed, and a thing you dismiss is a thing you stop reading.
//
// What a turn did to the files afterwards is a different question with a different answer - the
// undo on the question that asked for it - and it is deliberately not drawn here.

/** One file waiting, as the expanded list draws it. */
export interface PendingFile {
	/** Workspace-relative, as the edit named it. What is sent back to open the file. */
	readonly path: string;
	/** Just the name, which is what the eye reads first. */
	readonly name: string;
	/** The rest of the path, shown small and elided from the left where there is no room. */
	readonly where: string;
	/** "+42", or empty where there is nothing to say and the span should not be drawn. */
	readonly added: string;
	readonly removed: string;
	/** A file that is not there yet, which is a different mark from a file being changed. */
	readonly created: boolean;
	readonly spoken: string;
}

export interface PendingChanges {
	/** "1 file with changes", "3 files with changes". */
	readonly said: string;
	readonly spoken: string;
	readonly accept: string;
	readonly reject: string;
	readonly files: readonly PendingFile[];
}

/** One change still waiting, as the extension knows it before any of it is put into words. */
export interface Waiting {
	readonly path: string;
	readonly added: number;
	readonly removed: number;
	readonly created?: boolean;
}

/**
 * The bar above the composer, or nothing at all where nothing is waiting.
 *
 * Two changes to one file are one row: the reader answers per file, and a file named twice in a
 * list of three reads as three files.
 */
export function describePending(waiting: readonly Waiting[]): PendingChanges | undefined {
	const byPath = new Map<string, { added: number; removed: number; created: boolean }>();
	for (const one of waiting) {
		const already = byPath.get(one.path);
		byPath.set(one.path, {
			added: (already?.added ?? 0) + one.added,
			removed: (already?.removed ?? 0) + one.removed,
			created: (already?.created ?? false) || !!one.created,
		});
	}
	if (byPath.size === 0) {
		return undefined;
	}
	let added = 0;
	let removed = 0;
	const files: PendingFile[] = [...byPath.entries()].map(([path, counts]) => {
		added += counts.added;
		removed += counts.removed;
		return {
			path,
			name: baseName(path),
			where: parentOf(path),
			added: countLabel(counts.added, '+'),
			removed: countLabel(counts.removed, '-'),
			created: counts.created,
			spoken: `${baseName(path)}${counts.created ? ', a new file' : ''}. ${spokenLines(counts.added, counts.removed)}`,
		};
	});
	return {
		said: `${filesLabel(files.length)} with changes`,
		spoken: `${spokenCounts(files.length, added, removed)} Waiting to be accepted or rejected.`,
		accept: 'Accept all',
		reject: 'Reject all',
		files,
	};
}

// --- what an undo would do -------------------------------------------------------------------------
//
// Asked before it happens, and answered with the files themselves rather than a count. "Undo 3
// files" is a sentence somebody agrees to without knowing what they agreed to; a list naming each
// file, what would happen to it and how much of it, is one they can actually refuse.

export type UndoAction = 'delete' | 'restore' | 'held';

export interface UndoFile {
	readonly path: string;
	readonly name: string;
	readonly where: string;
	readonly action: UndoAction;
	/** "Delete", "Restore", or the reason it would be left alone. */
	readonly what: string;
	readonly added: string;
	readonly removed: string;
	/** Whether there is a copy to show side by side. A file with none offers no diff. */
	readonly canDiff: boolean;
	readonly spoken: string;
}

export interface UndoPreview {
	readonly title: string;
	/** The sentence above the list, which changes when the list is empty. */
	readonly said: string;
	readonly files: readonly UndoFile[];
	readonly confirm: string;
	readonly cancel: string;
	/** False where there is nothing an undo could do, and the confirm should not be offered. */
	readonly canConfirm: boolean;
}

/** One row per file an undo would touch, in the words the reader is asked to agree to. */
export function describeUndo(files: readonly UndoFile[]): UndoPreview {
	const doing = files.filter(file => file.action !== 'held');
	return {
		title: 'Undo these changes?',
		// Never a reason of its own: each row carries why it would be left alone, and the reasons
		// differ - already as it was, typed in since, the copy gone. One sentence covering all of
		// them would be wrong for most.
		said: files.length === 0
			? 'Nothing was kept for this message.'
			: doing.length === 0
				? 'There is nothing left to put back:'
				: 'Putting these changes back will make the following changes:',
		files,
		confirm: 'Undo',
		cancel: 'Cancel',
		canConfirm: doing.length > 0,
	};
}

export function baseName(path: string): string {
	const at = path.lastIndexOf('/');
	return at < 0 ? path : path.slice(at + 1);
}

export function parentOf(path: string): string {
	const at = path.lastIndexOf('/');
	return at < 0 ? '' : path.slice(0, at);
}

/** The whole conversation in one line, for the window that lists it. */
export function describeSession(files: readonly FileChange[], added: number, removed: number): SessionChanges | undefined {
	if (files.length === 0) {
		return undefined;
	}
	return {
		said: filesLabel(files.length),
		added: countLabel(added, '+'),
		removed: countLabel(removed, '-'),
		spoken: spokenCounts(files.length, added, removed),
	};
}
