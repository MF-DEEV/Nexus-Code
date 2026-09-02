/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { CheckpointStore } from './checkpointStore';
import { ReviewedFile } from './restoreService';

// Showing what a turn did, side by side.
//
// This one is not drawn here. The window already has a multi-file diff editor - the same one the
// git extension opens for a stash - and reviewing a change is exactly what it is for. Building a
// panel of our own would mean a fourth diff renderer in the product, and it would arrive without
// the things that make the real one useful: folding the unchanged parts, walking the changes with
// a key, editing the file while looking at it, and above all **Revert Block** in the gutter, which
// is per-hunk undo that we get for nothing.
//
// Revert Block is the reason the left-hand side is a read-only virtual document rather than a
// second real file: the editor offers it only where the modified side is writable and the original
// is not. So the snapshot is served from `nexus-checkpoint:` and the right-hand side is the real
// file, and a hunk reverted there goes through the editor's own edit stack - one Ctrl+Z takes it
// back, and nothing is written to disk.
//
// The one thing that had to be got right is the identity of the tab. `vscode.changes`, the
// sanctioned wrapper, mints a random source URI every time it is called, and the multi-diff input
// matches on exactly that - so clicking Review twice leaves two tabs with the same name and no way
// to tell them apart or close the stale one. `_workbench.openMultiDiffEditor` takes the source URI,
// which makes the tab findable, revealable and closeable. It is underscore-prefixed and the git
// extension in this repository calls it four times; a test holds it against upstream drift.

/** Where the copy of a file as it was before is served from. Read-only by construction. */
export const SNAPSHOT_SCHEME = 'nexus-checkpoint';

/** The identity of the review tab. One at a time, so Review always means "this, now". */
const SOURCE_SCHEME = 'nexus-changes';

const OPEN_MULTI_DIFF = '_workbench.openMultiDiffEditor';

export class ChangesReview implements vscode.TextDocumentContentProvider {

	/** Bumped on every open, so a new review is a new tab rather than a stale one revealed. */
	private revision = 0;

	constructor(private readonly store: CheckpointStore) { }

	/** The text a file had before. An address with no copy behind it is an empty left-hand side. */
	async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
		const hash = new URLSearchParams(uri.query).get('h');
		return (hash ? await this.store.textAt(hash) : undefined) ?? '';
	}

	/**
	 * Opens the review. Answers false where there is nothing to show, which is the caller's cue to
	 * say so rather than open an empty tab.
	 */
	async open(title: string, files: readonly ReviewedFile[]): Promise<boolean> {
		if (files.length === 0) {
			return false;
		}
		await this.closeExisting();
		const revision = ++this.revision;
		const resources = files.map(file => ({
			originalUri: this.snapshotUri(file, revision),
			modifiedUri: file.uri,
		}));
		try {
			// A Uri, not a string. The command takes the source as a Uri - the git extension, which
			// is the precedent for calling this at all, passes one - and a string arrives as an
			// object with no scheme, which opens nothing and says nothing.
			await vscode.commands.executeCommand(OPEN_MULTI_DIFF, {
				title,
				multiDiffSourceUri: vscode.Uri.from({ scheme: SOURCE_SCHEME, path: `/${revision}` }),
				resources,
			});
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * The address of one file as it was. The path is the real one so the tab reads as the file it
	 * is about; the copy is named in the query, where it cannot be mistaken for part of the name.
	 */
	private snapshotUri(file: ReviewedFile, revision: number): vscode.Uri {
		return vscode.Uri.from({
			scheme: SNAPSHOT_SCHEME,
			path: `/${revision}/${file.path}`,
			// A file the turn made has nothing before it, which is an empty left-hand side rather
			// than a missing one: the editor draws that as an addition, which is what it is.
			query: file.before && !file.created ? `h=${file.before}` : '',
		});
	}

	/** Whether the tab on screen is ours, for the buttons that only belong on it. */
	isReviewTab(tab: vscode.Tab | undefined): boolean {
		const input = tab?.input;
		if (!(input instanceof vscode.TabInputTextMultiDiff)) {
			return false;
		}
		return input.textDiffs.some(one => one.original?.scheme === SNAPSHOT_SCHEME);
	}

	/** Every file the review on screen is about, for the per-file buttons in its toolbar. */
	private async closeExisting(): Promise<void> {
		for (const group of vscode.window.tabGroups.all) {
			for (const tab of group.tabs) {
				if (this.isReviewTab(tab)) {
					await vscode.window.tabGroups.close(tab, true);
				}
			}
		}
	}
}
