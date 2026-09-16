/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { CheckpointStore } from './checkpointStore';
import { EditService, saveIfWanted } from './editService';
import { InlineReview } from './inlineReview';
import { Collapsed, CurrentFile, FileVerdict, RestoreState, planRestore } from './pure/checkpoints';

// Putting a turn back.
//
// One rule holds this together and it is worth stating before the code: **the whole restore is one
// `applyEdit` call, always.** The workbench gives every apply its own undo group and cascades a
// single undo across every file in it (bulkEditService.ts, where a missing group id makes a fresh
// `UndoRedoGroup`), so one apply is one Ctrl+Z for the whole turn - and two applies are two, with
// the second undo landing on files the first one already put back. There is a test that counts the
// calls in this file, because nothing in the type system can.
//
// The files are put back on disk too, the same way the changes reached it - otherwise the editor
// would say a file is as it was while a test run on the same machine still reads what the turn
// wrote. It is still one apply, so Ctrl+Z is still a way out of the way out.

export interface RestoredFile {
	readonly path: string;
	readonly state: RestoreState;
	readonly because: string;
}

export interface RestoreReport {
	readonly turn: string;
	readonly files: readonly RestoredFile[];
	/** The checkpoint that puts this back, where one could be taken. This is Redo. */
	readonly undo?: string;
	/** Set where nothing was done at all, and why. */
	readonly refused?: string;
}

/** One file, ready to be shown side by side: what it was, and where it is now. */
export interface ReviewedFile {
	readonly path: string;
	readonly uri: vscode.Uri;
	/** The hash of the text it had before, or nothing where no copy was kept. */
	readonly before?: string;
	readonly created?: boolean;
	readonly added: number;
	readonly removed: number;
}

export class RestoreService {

	constructor(
		private readonly store: CheckpointStore,
		private readonly edits: EditService,
		private readonly reviews: InlineReview,
		/**
		 * Held while this writes, so the next-edit watch does not read a restore as somebody
		 * editing. Optional: nothing here needs it, and a window without the watch has nobody to tell.
		 */
		private readonly hold?: () => vscode.Disposable,
	) { }

	/** This turn and everything after it, put back. */
	async to(conversation: string, turn: string): Promise<RestoreReport> {
		return this.put(conversation, turn, this.store.chainTo(conversation, turn));
	}

	/** The whole conversation, back to where it found the files. */
	async all(conversation: string): Promise<RestoreReport> {
		return this.put(conversation, conversation, this.store.chainAll(conversation));
	}

	/** One file, put back across the whole conversation. The rest of the turn is left alone. */
	async file(conversation: string, path: string): Promise<RestoreReport> {
		return this.put(conversation, conversation, this.store.chainAll(conversation).filter(one => one.path === path));
	}

	/** What is worth showing side by side, for one turn or for the whole conversation. */
	async review(conversation: string, turn?: string): Promise<readonly ReviewedFile[]> {
		const wanted = turn ? this.store.chainTo(conversation, turn) : this.store.chainAll(conversation);
		const reviewed: ReviewedFile[] = [];
		for (const file of wanted) {
			const uri = this.edits.uriOf(file.path);
			if (!uri || file.omitted) {
				continue;
			}
			reviewed.push({
				path: file.path,
				uri,
				...(file.before !== undefined && this.store.has(file.before) ? { before: file.before } : {}),
				...(file.created ? { created: true } : {}),
				added: file.added,
				removed: file.removed,
			});
		}
		return reviewed;
	}

	private async put(conversation: string, turn: string, wanted: readonly Collapsed[]): Promise<RestoreReport> {
		if (wanted.length === 0) {
			return { turn, files: [], refused: 'there is nothing kept for that' };
		}

		// What is really there, read from the buffer rather than the disk: a file with unsaved
		// changes in it is what the reader is looking at, and it is what a restore is decided
		// against.
		const now: CurrentFile[] = [];
		const uris = new Map<string, vscode.Uri>();
		for (const file of wanted) {
			const uri = this.edits.uriOf(file.path);
			if (!uri) {
				continue;
			}
			uris.set(file.path, uri);
			now.push({
				path: file.path,
				hash: await this.store.hashOf(uri),
				kept: file.created ? true : file.before !== undefined && this.store.has(file.before),
			});
		}

		const verdicts = planRestore(wanted, now);
		const doing = verdicts.filter(verdict => verdict.kind !== 'leave');
		if (doing.length === 0) {
			return { turn, files: verdicts.map(said) };
		}

		// A proposal still open in one of these files is half in the buffer. Left there, the
		// full-range replace below would swallow it and the panel would go on offering it.
		await this.reviews.clearFor([...doing].map(verdict => uris.get(verdict.path)!).filter(Boolean));

		// Taken before anything is written, over exactly the files that are about to change, so
		// going forward again is the same operation as going back.
		const undo = await this.store.takeUndo(conversation, turn, await Promise.all(doing.map(async verdict => ({
			path: verdict.path,
			text: await this.store.currentText(uris.get(verdict.path)!),
			becomes: verdict.kind === 'write' ? verdict.hash : undefined,
		}))));

		const change = new vscode.WorkspaceEdit();
		const wrote: string[] = [];
		const lost: string[] = [];
		let first: vscode.Uri | undefined;
		for (const verdict of doing) {
			const uri = uris.get(verdict.path)!;
			if (verdict.kind === 'remove') {
				change.deleteFile(uri, { ignoreIfNotExists: true, recursive: false });
				wrote.push(verdict.path);
				continue;
			}
			const text = await this.store.textAt(verdict.hash);
			if (text === undefined) {
				// The copy went missing between being counted and being read. Never write an empty
				// file in its place.
				lost.push(verdict.path);
				continue;
			}
			const document = await this.open(uri);
			if (!document) {
				change.createFile(uri, { ignoreIfExists: true });
				change.insert(uri, new vscode.Position(0, 0), text);
			} else {
				change.replace(uri, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), text);
			}
			wrote.push(verdict.path);
			first ??= uri;
		}

		// The one apply. See the note at the top of this file: this is what makes the whole turn
		// one entry on the undo stack.
		const held = this.hold?.() ?? new vscode.Disposable(() => { });
		let applied: boolean;
		try {
			applied = wrote.length > 0 ? await vscode.workspace.applyEdit(change) : true;
			if (applied) {
				// Put back on disk too, or the editor says the file is as it was while everything
				// else on the machine still reads what the turn wrote.
				for (const verdict of doing) {
					if (verdict.kind === 'write') {
						await saveIfWanted(uris.get(verdict.path)!);
					}
				}
			}
		} finally {
			held.dispose();
		}
		if (first && applied) {
			await this.reveal(first);
		}

		const done = new Set(applied ? wrote : []);
		const missing = new Set(lost);
		return {
			turn,
			files: verdicts.map(verdict => {
				if (verdict.kind === 'leave') {
					return said(verdict);
				}
				if (missing.has(verdict.path)) {
					return { path: verdict.path, state: 'failed' as RestoreState, because: 'the copy kept of this file is gone' };
				}
				if (!done.has(verdict.path)) {
					return { path: verdict.path, state: 'failed' as RestoreState, because: 'the editor refused the change' };
				}
				return { path: verdict.path, state: (verdict.kind === 'remove' ? 'removed' : 'restored') as RestoreState, because: '' };
			}),
			...(applied && undo ? { undo } : {}),
		};
	}

	private async open(uri: vscode.Uri): Promise<vscode.TextDocument | undefined> {
		try {
			return await vscode.workspace.openTextDocument(uri);
		} catch {
			return undefined;
		}
	}

	/** Shows what just happened. A change nobody can see is one nobody can check. */
	private async reveal(uri: vscode.Uri): Promise<void> {
		try {
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: false, preserveFocus: true });
		} catch {
			// Showing it is a courtesy; failing to show it is not a reason to say it did not happen.
		}
	}
}

function said(verdict: FileVerdict): RestoredFile {
	return verdict.kind === 'leave'
		? { path: verdict.path, state: verdict.state, because: verdict.because }
		: { path: verdict.path, state: verdict.kind === 'remove' ? 'removed' : 'restored', because: '' };
}
