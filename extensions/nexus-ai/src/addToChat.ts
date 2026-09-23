/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Pointing at something and saying "this".
//
// Everything here ends in the composer and nothing here sends, with one exception that is named
// after what it does. That is the whole design: the panel took what the editor happened to be
// showing at the moment Enter was pressed, so a question written about forty lines could be asked
// about a different forty lines by the time it went - and the way out of that is not a better guess
// but a pill somebody put there on purpose, which they can see and take back out.
//
// The lines are not copied into the message. What is copied is where they were, and they are read
// again when the question is sent, from the file as it is then.

import * as vscode from 'vscode';
import { ChatViewProvider } from './chatViewProvider';
import { linesOfSelection, Pinned } from './pure/picked';

/**
 * Schemes a pinned thing can honestly be read back out of.
 *
 * `editorTextFocus` is true in more places than "a file": the commit box, the debug watch and
 * expression inputs, and the left-hand side of a diff a provider made up for the occasion are all
 * editors by that key, and none of them is a resource anybody can open later. Rather than staging a
 * pill that would quietly read the wrong thing, those say so. The list is upstream's own, plus the
 * notebook cell, which `openTextDocument` handles.
 */
export const READABLE: ReadonlySet<string> = new Set(['file', 'vscode-remote', 'untitled', 'vscode-userdata', 'vscode-notebook-cell']);

/**
 * How many resources one gesture may stage.
 *
 * A reader who selects a folder's worth of files in the tree and right-clicks means "these", not
 * "all fifty": fifty pills is not a message anybody can read, and fifty files is several times the
 * budget. What did not go in is said.
 */
const MOST_AT_ONCE = 10;

/** The lines the reader has selected, held still: where they are, not what they say. */
export function selectionRegion(editor: vscode.TextEditor): Pinned | undefined {
	if (!READABLE.has(editor.document.uri.scheme)) {
		return undefined;
	}
	const selection = editor.selection;
	return { ...pinnedFile(editor.document.uri), ...linesOfSelection(selection.start.line, selection.end.line, selection.end.character) };
}

/** A whole file, pointed at. */
export function pinnedFile(uri: vscode.Uri): Pinned {
	return { uri: uri.toString(), path: shownPath(uri) };
}

/** A folder, pointed at. */
export function pinnedFolder(uri: vscode.Uri): Pinned {
	return { uri: uri.toString(), path: shownPath(uri), folder: true };
}

/**
 * What it is called where the reader can see it.
 *
 * `asRelativePath` hands back the whole path for a file with no folder around it, which on a pill in
 * a 170px panel is a row of temp directories - so that case keeps the name alone, the same trade the
 * context chips already make.
 */
function shownPath(uri: vscode.Uri): string {
	const relative = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/');
	return relative.length > 60 ? relative.split('/').pop() ?? relative : relative;
}

/**
 * The resources a menu entry was invoked on.
 *
 * The explorer calls a command as `(uri, uris)`: the row that was clicked, and the whole selection
 * where the click was inside one. Neither is guaranteed - clicking empty space with more than one
 * root of a workspace open passes `{}` rather than a resource, and the palette passes nothing at
 * all - so the last thing to fall back on is the editor the reader was in, which is not always the
 * active one: by the time a command runs from the palette the composer usually has the focus.
 */
export function resourcesFrom(target: unknown, targets: unknown, editor?: vscode.TextEditor): vscode.Uri[] {
	if (Array.isArray(targets)) {
		const many = targets.filter((one): one is vscode.Uri => one instanceof vscode.Uri);
		if (many.length) {
			return many;
		}
	}
	if (target instanceof vscode.Uri) {
		return [target];
	}
	return editor ? [editor.document.uri] : [];
}

/** The editor commands and the file-tree commands, which share everything but their first line. */
export function registerAddToChat(panel: ChatViewProvider): vscode.Disposable[] {
	return [
		vscode.commands.registerCommand('nexusAi.addSelectionToChat', () => addSelection(panel)),
		vscode.commands.registerCommand('nexusAi.explainSelection', () => explainSelection(panel)),
		vscode.commands.registerCommand('nexusAi.addFileToChat', (target?: unknown, targets?: unknown) =>
			addResources(panel, target, targets, false)),
		vscode.commands.registerCommand('nexusAi.addFolderToChat', (target?: unknown, targets?: unknown) =>
			addResources(panel, target, targets, true)),
		// One key for both, because "add this to the chat" is one thought. With something selected it
		// means the selection; with nothing selected the file is what "this" points at - the same
		// split the editor's own context menu makes, and the one Cursor made first.
		vscode.commands.registerCommand('nexusAi.addToChat', () => {
			const editor = panel.lastTextEditor;
			return editor && !editor.selection.isEmpty
				? addSelection(panel)
				: addResources(panel, undefined, undefined, false);
		}),
	];
}

async function addSelection(panel: ChatViewProvider): Promise<void> {
	const region = await regionOrReason(panel);
	if (region) {
		await panel.stage([region]);
	}
}

async function explainSelection(panel: ChatViewProvider): Promise<void> {
	const region = await regionOrReason(panel);
	if (region) {
		await panel.askAboutSelection(region);
	}
}

/** The selection, or the reason there is nothing to point at, said rather than left silent. */
async function regionOrReason(panel: ChatViewProvider): Promise<Pinned | undefined> {
	const editor = panel.lastTextEditor;
	if (!editor) {
		void vscode.window.showInformationMessage(vscode.l10n.t('Open a file and select some lines first.'));
		return undefined;
	}
	const region = selectionRegion(editor);
	if (!region) {
		void vscode.window.showInformationMessage(
			vscode.l10n.t('Nexus AI cannot read this editor back later, so there is nothing to add. Save it to a file first.'));
		return undefined;
	}
	return region;
}

async function addResources(panel: ChatViewProvider, target: unknown, targets: unknown, folders: boolean): Promise<void> {
	const found = resourcesFrom(target, targets, panel.lastTextEditor);
	const readable = found.filter(uri => READABLE.has(uri.scheme));
	if (readable.length === 0) {
		void vscode.window.showInformationMessage(found.length
			? vscode.l10n.t('Nexus AI cannot read that back later, so there is nothing to add.')
			: vscode.l10n.t('Open a file first, or right-click one in the Explorer.'));
		return;
	}
	// Asked rather than assumed: the menu entry only shows on one or the other, but a keybinding or a
	// script can call either command on anything, and a file pinned as a folder reads as an empty one.
	const kinds = await Promise.all(readable.map(uri => isFolder(uri)));
	const wanted = readable.filter((_, at) => kinds[at] === folders);
	if (wanted.length === 0) {
		void vscode.window.showInformationMessage(folders
			? vscode.l10n.t('That is a file, not a folder.')
			: vscode.l10n.t('That is a folder. Use Add Folder to Chat.'));
		return;
	}
	const taking = wanted.slice(0, MOST_AT_ONCE);
	await panel.stage(taking.map(uri => folders ? pinnedFolder(uri) : pinnedFile(uri)));
	if (wanted.length > taking.length) {
		void vscode.window.showInformationMessage(vscode.l10n.t(
			'Added {0} of {1}. More than that is a listing rather than a question - ask about a folder instead.',
			taking.length, wanted.length));
	}
}

/** Whether this is a folder. An untitled or in-memory resource has no answer, and is not one. */
async function isFolder(uri: vscode.Uri): Promise<boolean> {
	try {
		return ((await vscode.workspace.fs.stat(uri)).type & vscode.FileType.Directory) !== 0;
	} catch {
		return false;
	}
}
