/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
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
// Nothing is written to disk. The file is left dirty exactly as it would be if the change had been
// typed, and one Ctrl+Z takes it back.

interface PendingReview {
	readonly id: string;
	readonly uri: vscode.Uri;
	/** Which answer and which block this came from, so the panel can be kept in step. */
	readonly message: number;
	readonly block: number;
}

export class InlineReview {

	private readonly pending = new Map<string, PendingReview>();
	private next = 0;

	constructor(private readonly settled: (message: number, block: number, applied: boolean) => void) { }

	/**
	 * Asks the editor to show the change where it lands. Returns false where the lines are no longer
	 * there to replace, or where no editor could show it - the caller's cue to say so rather than
	 * leave a card offering something that will not happen.
	 */
	async show(uri: vscode.Uri, edit: EditBlock, message: number, block: number): Promise<boolean> {
		const document = await vscode.workspace.openTextDocument(uri);
		const placed = placeEdit(document.getText(), edit);
		if (!placed.ok) {
			return false;
		}

		const from = document.positionAt(placed.start);
		const to = document.positionAt(placed.end);
		// Opened, because the editor can only draw a change in an editor that exists. Focus stays
		// where it is: the reader asked in the panel and is still reading the answer.
		await vscode.window.showTextDocument(document, { preview: false, preserveFocus: true });
		const drawn = await vscode.commands.executeCommand<boolean>(
			'nexus.inlineEdit.propose',
			uri.toString(),
			[from.line + 1, from.character + 1, to.line + 1, to.character + 1],
			placed.replacement);
		if (!drawn) {
			return false;
		}

		const id = `review-${this.next++}`;
		this.pending.set(id, { id, uri, message, block });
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

	/** The review for one block of one answer, where there is one still open. */
	idFor(message: number, block: number): string | undefined {
		for (const review of this.pending.values()) {
			if (review.message === message && review.block === block) {
				return review.id;
			}
		}
		return undefined;
	}

	/** What the editor reports when somebody accepts or rejects in the file rather than on the card. */
	settledInEditor(uri: string, applied: boolean): void {
		for (const review of this.pending.values()) {
			if (review.uri.toString() === uri) {
				this.pending.delete(review.id);
				this.settled(review.message, review.block, applied);
				return;
			}
		}
	}

	/** Everything still waiting, for a new conversation to take with it. */
	async clear(): Promise<void> {
		for (const id of [...this.pending.keys()]) {
			await this.discard(id);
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
		this.settled(review.message, review.block, applied);
	}
}
