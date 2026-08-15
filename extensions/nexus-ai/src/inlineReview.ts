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
// function you were thinking of. So the proposal is put into the document: the lines that would go
// and the lines that would arrive, one above the other, coloured the way a diff is coloured, with
// Apply and Discard on a lens directly above them.
//
// Both halves are real text in the buffer while the review is open. That is deliberate. Ghost text
// cannot be selected, copied, scrolled to or read by a screen reader, and a change you cannot put
// your cursor in is one you cannot really check. Nothing is written to disk - the file is dirty,
// exactly as it would be if you had typed both versions yourself, and one Ctrl+Z takes it back.
//
// Neither half is remembered as a range. Ranges drift the moment anybody types above them; the
// text does not. Applying and discarding both find the pair again in the document as it is at that
// moment, which is the same rule the rest of the edit path follows.

export interface PendingReview {
	readonly id: string;
	readonly uri: vscode.Uri;
	readonly edit: EditBlock;
	/** Which answer and which block this came from, so the panel can be kept in step. */
	readonly message: number;
	readonly block: number;
}

const GONE = vscode.window.createTextEditorDecorationType({
	backgroundColor: new vscode.ThemeColor('diffEditor.removedLineBackground'),
	isWholeLine: true,
	overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.deletedForeground'),
	overviewRulerLane: vscode.OverviewRulerLane.Left,
});

const ARRIVING = vscode.window.createTextEditorDecorationType({
	backgroundColor: new vscode.ThemeColor('diffEditor.insertedLineBackground'),
	isWholeLine: true,
	overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.addedForeground'),
	overviewRulerLane: vscode.OverviewRulerLane.Left,
});

export class InlineReview implements vscode.CodeLensProvider {

	private readonly pending = new Map<string, PendingReview>();
	private readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChangeCodeLenses = this.changed.event;
	private next = 0;

	constructor(private readonly settled: (review: PendingReview, applied: boolean) => void) { }

	/**
	 * Puts the proposal into the file, under the lines it would replace. Returns false where the
	 * lines are no longer there to replace, which is the caller's cue to say so rather than to
	 * leave a card offering something that cannot happen.
	 */
	async show(uri: vscode.Uri, edit: EditBlock, message: number, block: number): Promise<boolean> {
		const document = await vscode.workspace.openTextDocument(uri);
		const before = document.getText();
		const placed = placeEdit(before, edit);
		if (!placed.ok) {
			return false;
		}
		// One review at a time over the same lines. A second proposal placed against a file that
		// already holds an unresolved one lands inside it, and neither can be told apart afterwards.
		if (this.overlaps(uri, before.slice(placed.start, placed.end))) {
			return false;
		}

		const change = new vscode.WorkspaceEdit();
		const at = document.positionAt(placed.end);
		// A line of its own, so the two halves read as two blocks rather than as one run-on line.
		change.insert(uri, at, `\n${placed.replacement}`);
		if (!await vscode.workspace.applyEdit(change)) {
			return false;
		}

		// The file's own words for the half that would go, not the model's. Where the match was a
		// loose one - the model was a tab out, which is the common case - those two differ, and a
		// review remembered as what the model wrote can never be found again in the file: no lens,
		// no colouring, and both halves left in the buffer with no way to resolve them.
		const id = `review-${this.next++}`;
		this.pending.set(id, {
			id, uri, message, block,
			edit: { ...edit, search: before.slice(placed.start, placed.end), replace: placed.replacement },
		});
		this.changed.fire();
		await this.reveal(uri, placed.start);
		this.paint();
		return true;
	}

	/** Keeps the change of a review, dropping the lines it replaces. */
	async apply(id: string): Promise<void> {
		await this.resolve(id, true);
	}

	/** Drops the change, leaving the file as it was. */
	async discard(id: string): Promise<void> {
		await this.resolve(id, false);
	}

	/** Whether these lines are already part of a review nobody has resolved yet. */
	private overlaps(uri: vscode.Uri, lines: string): boolean {
		for (const review of this.pending.values()) {
			if (review.uri.toString() !== uri.toString()) {
				continue;
			}
			if (review.edit.search.includes(lines) || lines.includes(review.edit.search)) {
				return true;
			}
		}
		return false;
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

	/** Everything still waiting, for the panel to draw and for a new conversation to clear. */
	async clear(): Promise<void> {
		for (const id of [...this.pending.keys()]) {
			await this.discard(id);
		}
	}

	provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
		const lenses: vscode.CodeLens[] = [];
		for (const review of this.pending.values()) {
			if (review.uri.toString() !== document.uri.toString()) {
				continue;
			}
			const found = this.find(document, review);
			if (!found) {
				continue;
			}
			const line = new vscode.Range(found.gone.start, found.gone.start);
			lenses.push(
				new vscode.CodeLens(line, { title: '$(check) Apply', command: 'nexusAi.applyInline', arguments: [review.id] }),
				new vscode.CodeLens(line, { title: '$(close) Discard', command: 'nexusAi.discardInline', arguments: [review.id] }),
				new vscode.CodeLens(line, { title: 'Nexus AI', command: '' }),
			);
		}
		return lenses;
	}

	/** Redraws the colouring wherever a reviewed file is on screen. */
	paint(): void {
		for (const editor of vscode.window.visibleTextEditors) {
			const gone: vscode.Range[] = [];
			const arriving: vscode.Range[] = [];
			for (const review of this.pending.values()) {
				if (review.uri.toString() !== editor.document.uri.toString()) {
					continue;
				}
				const found = this.find(editor.document, review);
				if (found) {
					gone.push(found.gone);
					arriving.push(found.arriving);
				}
			}
			editor.setDecorations(GONE, gone);
			editor.setDecorations(ARRIVING, arriving);
		}
	}

	/**
	 * Where the two halves are now. Found by their text rather than remembered as ranges, because a
	 * range is wrong the moment anybody types a line above it, and this is a review somebody is
	 * expected to read - which takes as long as it takes.
	 */
	private find(document: vscode.TextDocument, review: PendingReview): { gone: vscode.Range; arriving: vscode.Range } | undefined {
		const text = document.getText();
		const pair = `${review.edit.search}\n${review.edit.replace}`;
		const at = text.indexOf(pair);
		if (at < 0 || text.indexOf(pair, at + 1) >= 0) {
			return undefined;
		}
		const middle = at + review.edit.search.length;
		return {
			gone: new vscode.Range(document.positionAt(at), document.positionAt(middle)),
			arriving: new vscode.Range(document.positionAt(middle + 1), document.positionAt(at + pair.length)),
		};
	}

	private async resolve(id: string, keepTheChange: boolean): Promise<void> {
		const review = this.pending.get(id);
		if (!review) {
			return;
		}
		this.pending.delete(id);

		const document = await vscode.workspace.openTextDocument(review.uri);
		const found = this.find(document, review);
		if (found) {
			const change = new vscode.WorkspaceEdit();
			// One half goes, and the newline that separated them goes with it, or the file keeps a
			// blank line nobody asked for at every place a change was reviewed.
			change.delete(review.uri, keepTheChange
				? new vscode.Range(found.gone.start, found.arriving.start)
				: new vscode.Range(found.gone.end, found.arriving.end));
			await vscode.workspace.applyEdit(change);
		}

		this.changed.fire();
		this.paint();
		this.settled(review, keepTheChange);
	}

	private async reveal(uri: vscode.Uri, offset: number): Promise<void> {
		try {
			const document = await vscode.workspace.openTextDocument(uri);
			const at = document.positionAt(Math.min(offset, document.getText().length));
			await vscode.window.showTextDocument(document, {
				preview: false,
				preserveFocus: true,
				selection: new vscode.Range(at, at),
			});
		} catch {
			// Showing it is a courtesy. Failing to show it is not a reason to call the review failed.
		}
	}
}
