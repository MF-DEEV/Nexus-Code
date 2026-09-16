/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { CheckpointStore } from './checkpointStore';
import { saveIfWanted } from './editService';
import { EditBlock, placeEdit } from './pure/edits';

// A proposed change, shown in the file it would change.
//
// A card in a side panel tells you what a model wants to do. It does not tell you what that looks
// like where it lands - which line it sits between, what it lines up with, whether it is even the
// function you were thinking of. So the change goes into the document and the editor draws it: the
// new lines coloured as an insertion, the lines they replaced in a zone above coloured as a
// deletion, and Accept and Reject on the change itself with the keys this editor uses everywhere
// else. That is `nexus.inlineEdit.propose`, a core command in contrib/nexus.
//
// It is drawn there rather than from here because from out here it can only be an imitation: an
// extension may decorate lines and hang a lens over them, but a lens is not a toolbar and text
// inserted beside text is not a diff. This editor already knows how to show a change. The panel's
// job is to ask for one.
//
// The change goes into the buffer exactly as if it had been typed, so one Ctrl+Z takes it back.
// Accepting it saves the file, the same as accepting one from a card does - see `saveIfWanted`.

interface PendingReview {
	readonly id: string;
	readonly uri: vscode.Uri;
	/** As the edit named it, so the ledger and the card agree on what the file is called. */
	readonly path: string;
	/** Which turn this belongs to. A held change may be settled long after its turn finished. */
	readonly turn: string | undefined;
	/** Which answer and which block this came from, so the panel can be kept in step. */
	readonly message: number;
	readonly block: number;
}

export class InlineReview {

	private readonly pending = new Map<string, PendingReview>();
	private next = 0;

	constructor(
		private readonly settled: (message: number, block: number, applied: boolean) => void,
		private readonly checkpoints?: CheckpointStore,
	) { }

	/**
	 * Asks the editor to show the change where it lands. Returns false where the lines are no longer
	 * there to replace, or where no editor could show it - the caller's cue to say so rather than
	 * leave a card offering something that will not happen.
	 */
	async show(uri: vscode.Uri, edit: EditBlock, message: number, block: number, turn?: string): Promise<boolean> {
		const document = await vscode.workspace.openTextDocument(uri);
		const placed = placeEdit(document.getText(), edit);
		if (!placed.ok) {
			return false;
		}

		const from = document.positionAt(placed.start);
		const to = document.positionAt(placed.end);
		// A held change is already in the buffer while it is being looked at, so what was there has
		// to be kept before it goes in rather than after. This is the second of the two places text
		// reaches a file, and the reason the store is asked from here as well as from apply.
		if (turn) {
			await this.checkpoints?.touch(turn, edit.path, document.getText());
		}
		// Opened, because the editor can only draw a change in an editor that exists. Focus stays
		// where it is: the reader asked in the panel and is still reading the answer.
		await vscode.window.showTextDocument(document, { preview: false, preserveFocus: true });
		const id = `review-${this.next++}`;
		const drawn = await vscode.commands.executeCommand<boolean>(
			'nexus.inlineEdit.propose',
			uri.toString(),
			[from.line + 1, from.character + 1, to.line + 1, to.character + 1],
			placed.replacement,
			id);
		if (!drawn) {
			return false;
		}

		this.pending.set(id, { id, uri, path: edit.path, turn, message, block });
		return true;
	}

	/** Keeps the change. The same call the editor's own Accept makes. */
	async apply(id: string): Promise<void> {
		await this.resolve(id, 'nexus.inlineEdit.accept', true);
	}

	/** Puts the file back. The same call the editor's own Reject makes. */
	async discard(id: string): Promise<void> {
		await this.resolve(id, 'nexus.inlineEdit.reject', false);
	}

	/** Whether any change of ours is on screen waiting to be kept or put back. */
	get reviewing(): boolean {
		return this.pending.size > 0;
	}

	/** The review for one block of one answer, where there is one still open. */
	idFor(message: number, block: number): string | undefined {
		for (const review of this.pending.values()) {
			if (review.message === message && review.block === block) {
				return review.id;
			}
		}
		return undefined;
	}

	/**
	 * What the editor reports when somebody accepts or rejects in the file rather than on the card.
	 *
	 * By id, not by file. Two proposals in one file are ordinary - an answer that changes two
	 * functions writes two - and matching on the file settled whichever of them happened to be
	 * first in the map. That was already wrong on the card; with a ledger behind it, it records
	 * what one change left behind against the other one, and a later restore either refuses for a
	 * reason that is not true or writes over the wrong thing.
	 */
	async settledInEditor(id: string, applied: boolean): Promise<void> {
		const review = this.pending.get(id);
		if (!review) {
			return;
		}
		this.pending.delete(id);
		// The ledger first, the card after. The other way round is faster by a few milliseconds and
		// wrong: telling the panel is what makes it work out whether this answer can be put back,
		// and asked before the ledger knows what the turn left behind, the answer is no - a row
		// saying "cannot be undone now" over a change that had just been applied, which then sat
		// there being wrong because nothing else was going to ask again.
		await this.remember(review, applied);
		this.settled(review.message, review.block, applied);
	}

	/** Everything still waiting, for a new conversation to take with it. */
	async clear(): Promise<void> {
		for (const id of [...this.pending.keys()]) {
			await this.discard(id);
		}
	}

	/** Everything open in these files, taken out of the buffer before something else writes there. */
	async clearFor(uris: readonly vscode.Uri[]): Promise<void> {
		const named = new Set(uris.map(one => one.toString()));
		for (const review of [...this.pending.values()]) {
			if (named.has(review.uri.toString())) {
				await this.discard(review.id);
			}
		}
	}

	/**
	 * What became of a change, told to the checkpoint. Applied, the buffer is what the turn left.
	 * Discarded, the file is back where it was and there is nothing for a restore to put back.
	 */
	private async remember(review: PendingReview, applied: boolean): Promise<void> {
		if (!review.turn) {
			return;
		}
		if (applied) {
			// Saved before the state is recorded, for the same reason the edit path saves there:
			// format-on-save runs during the save, and a copy taken before it records a file the
			// editor is about to rewrite.
			await saveIfWanted(review.uri);
			await this.checkpoints?.settle(review.turn, review.path, review.uri);
		} else {
			this.checkpoints?.unsettle(review.turn, review.path);
		}
	}

	private async resolve(id: string, command: string, applied: boolean): Promise<void> {
		const review = this.pending.get(id);
		if (!review) {
			return;
		}
		this.pending.delete(id);
		await vscode.window.showTextDocument(review.uri, { preview: false, preserveFocus: true });
		await vscode.commands.executeCommand(command);
		// The ledger first, then the card - see the note on settledInEditor.
		await this.remember(review, applied);
		this.settled(review.message, review.block, applied);
	}
}
