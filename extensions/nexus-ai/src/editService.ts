/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { CheckpointStore } from './checkpointStore';
import { EditBlock, placeEdit, PROBLEMS, sizeOf } from './pure/edits';
import { insideWorkspace, judge, Verdict } from './pure/safety';

// Where an edit stops being text and becomes a change to a file.
//
// Everything decided here is decided again at the moment of applying, never once when the reply
// arrived: the file is read fresh, the lines are found again, and an edit that no longer fits is
// refused. Between a model finishing a sentence and somebody clicking Apply there is a person with
// a keyboard, and they are the one who is right.
//
// The change goes through a WorkspaceEdit rather than writing the file, which is what makes it land
// in the open editor and makes one Ctrl+Z take it back. It is then saved, because a change that
// exists only in a buffer is one the rest of the machine - a test runner, a build, a terminal -
// disagrees about; `nexusAi.saveAfterChange` is there for anyone who would rather look first.

export type EditState = 'applied' | 'held' | 'refused' | 'failed' | 'discarded';

/**
 * Puts the change on disk, unless the reader has said not to.
 *
 * The change lands through a WorkspaceEdit either way, so it is still one Ctrl+Z and still the
 * editor's own undo stack. What saving decides is only whether everything else on the machine can
 * see it: a test runner, a build, a terminal, another window. A change that is only in a buffer is
 * one the rest of the machine disagrees about, and that is a strange thing to hand somebody by
 * default. `nexusAi.saveAfterChange` turns it off for anyone who would rather look first.
 */
export async function saveIfWanted(uri: vscode.Uri): Promise<void> {
	if (!vscode.workspace.getConfiguration('nexusAi').get<boolean>('saveAfterChange', true)) {
		return;
	}
	try {
		const document = await vscode.workspace.openTextDocument(uri);
		if (document.isDirty) {
			await document.save();
		}
	} catch {
		// Read-only, gone, or refused by something else. The change is still in the editor, which
		// is where it matters most, and saying so here would interrupt for something recoverable.
	}
}

export interface EditOutcome {
	readonly state: EditState;
	/** Why, in the words the card will show. */
	readonly because: string;
	/** True where the lines were found only after ignoring whitespace, which the card says out loud. */
	readonly loose?: boolean;
}

export class EditService {

	/**
	 * Optional so anything that only wants to weigh an edit need not build a store to do it, and so
	 * the checkpoint machinery can be switched off without this file knowing.
	 */
	constructor(
		private readonly checkpoints?: CheckpointStore,
		/**
		 * Held while this writes, so the next-edit watch does not read our own writing as somebody's
		 * editing. Optional like the store: nothing here needs it to work, and a window without the
		 * watch simply has nobody to tell.
		 */
		private readonly hold?: () => vscode.Disposable,
	) { }

	/** A hold, or a disposable that holds nothing, so every caller can write the same two lines. */
	private holding(): vscode.Disposable {
		return this.hold?.() ?? new vscode.Disposable(() => { });
	}

	/** The file an edit names, for anything that needs it before deciding what to do with it. */
	uriOf(path: string): vscode.Uri | undefined {
		return insideWorkspace(path) ? this.uriFor(path) : undefined;
	}

	/** The file an edit names, or nothing where there is no workspace to name it in. */
	private uriFor(path: string): vscode.Uri | undefined {
		const root = vscode.workspace.workspaceFolders?.[0];
		if (!root) {
			return undefined;
		}
		return vscode.Uri.joinPath(root.uri, ...path.replace(/\\/g, '/').split('/').filter(part => part && part !== '.'));
	}

	/** The text as it is right now, for anything that needs to reason about what is really there. */
	async textOfPath(path: string): Promise<string | undefined> {
		const uri = this.uriOf(path);
		return uri ? this.textOf(uri) : undefined;
	}

	/** The text as it is right now, unsaved changes included, or undefined for a file that is not there. */
	private async textOf(uri: vscode.Uri): Promise<string | undefined> {
		try {
			return (await vscode.workspace.openTextDocument(uri)).getText();
		} catch {
			return undefined;
		}
	}

	/**
	 * What would happen to this edit, without doing it. Used to decide whether a mode that applies
	 * by itself may apply this one, and to fill in a card before anybody clicks anything.
	 */
	async weigh(edit: EditBlock): Promise<{ readonly verdict: Verdict; readonly because: string; readonly problem?: string }> {
		const uri = this.uriFor(edit.path);
		if (!uri) {
			return { verdict: 'refuse', because: 'there is no folder open to write into' };
		}
		const text = await this.textOf(uri);
		const placed = placeEdit(text, edit);
		if (!placed.ok) {
			return { verdict: 'refuse', because: PROBLEMS[placed.reason], problem: placed.reason };
		}
		return judge(edit.path, sizeOf(edit).removed, text === undefined);
	}

	/**
	 * Does it. Reads the file again first, so an edit written against a version that has since been
	 * typed over is refused here rather than applied to whatever is in its place now.
	 */
	async apply(edit: EditBlock, turn?: string): Promise<EditOutcome> {
		// Checked here as well as before the card was drawn, because this is the one place it
		// matters: Apply is a button, and a button can be clicked on a card drawn before anything
		// was checked at all.
		if (!insideWorkspace(edit.path)) {
			return { state: 'refused', because: 'that path is outside the workspace' };
		}
		const uri = this.uriFor(edit.path);
		if (!uri) {
			return { state: 'refused', because: 'there is no folder open to write into' };
		}

		const text = await this.textOf(uri);
		const placed = placeEdit(text, edit);
		if (!placed.ok) {
			return { state: 'refused', because: PROBLEMS[placed.reason] };
		}

		// Kept before the change is built, and only the first time this turn touches this file: what
		// a restore puts back is what was there when the turn started, not what the turn's own
		// earlier edit left behind. `text` is the read already done, so nothing is read twice, and
		// undefined is how a file the turn creates is told apart from one it changes.
		if (turn) {
			await this.checkpoints?.touch(turn, edit.path, text);
		}

		const change = new vscode.WorkspaceEdit();
		if (text === undefined) {
			change.createFile(uri, { ignoreIfExists: false });
			change.insert(uri, new vscode.Position(0, 0), placed.replacement);
		} else {
			const document = await vscode.workspace.openTextDocument(uri);
			change.replace(uri, new vscode.Range(document.positionAt(placed.start), document.positionAt(placed.end)), placed.replacement);
		}

		const held = this.holding();
		try {
			if (!await vscode.workspace.applyEdit(change)) {
				return { state: 'failed', because: 'the editor refused the change' };
			}
			await saveIfWanted(uri);
		} finally {
			held.dispose();
		}
		// What this turn left here, so a later restore can tell its own work from somebody else's.
		// After the save, never before it: saving is where format-on-save runs, and a copy taken
		// ahead of it records a file the editor is about to rewrite - which reads, at the next
		// undo, as somebody having typed in it.
		if (turn) {
			await this.checkpoints?.settle(turn, edit.path, uri);
		}
		await this.reveal(uri, placed.start);
		return { state: 'applied', because: '', loose: !placed.exact };
	}

	/**
	 * Puts a whole file there, making it if it is not. The one change that cannot be written as a
	 * search and a replace - `placeEdit` needs lines to find, and a new file has none - so it is
	 * here rather than expressed as an edit that would have to be special-cased anyway.
	 *
	 * It goes through a WorkspaceEdit like everything else, which is what matters: the file opens
	 * dirty in the editor, one Ctrl+Z takes it back, and nothing is on disk until it is saved.
	 */
	async write(path: string, content: string, turn?: string): Promise<EditOutcome> {
		if (!insideWorkspace(path)) {
			return { state: 'refused', because: 'that path is outside the workspace' };
		}
		const uri = this.uriFor(path);
		if (!uri) {
			return { state: 'refused', because: 'there is no folder open to write into' };
		}
		const before = await this.textOf(uri);
		if (before === content) {
			return { state: 'refused', because: 'the file already says exactly that' };
		}

		// Before the change is built, and only on the first touch of this turn - the same rule the
		// edit path follows, and for the same reason: an agent run is many writes to the same files,
		// and what a restore puts back is what was there when the question was asked.
		if (turn) {
			await this.checkpoints?.touch(turn, path, before);
		}

		const change = new vscode.WorkspaceEdit();
		if (before === undefined) {
			change.createFile(uri, { ignoreIfExists: true });
			change.insert(uri, new vscode.Position(0, 0), content);
		} else {
			const document = await vscode.workspace.openTextDocument(uri);
			change.replace(uri, new vscode.Range(document.positionAt(0), document.positionAt(before.length)), content);
		}
		const held = this.holding();
		try {
			if (!await vscode.workspace.applyEdit(change)) {
				return { state: 'failed', because: 'the editor refused the change' };
			}
			await saveIfWanted(uri);
		} finally {
			held.dispose();
		}
		if (turn) {
			await this.checkpoints?.settle(turn, path, uri);
		}
		await this.reveal(uri, 0);
		return { state: 'applied', because: '' };
	}

	/** Shows what just changed. An edit nobody can see happen is one nobody can check. */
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
			// Showing it is a courtesy; failing to show it is not a reason to say the edit failed.
		}
	}
}
