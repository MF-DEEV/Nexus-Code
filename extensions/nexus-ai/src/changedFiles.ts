/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

// A mark in the file tree on what the assistant has changed in this conversation.
//
// Small, and the reason it is here: a change lands in a file that may not be open, and the only
// notice of it is a card in a panel that may be hidden. A dot on the file is how the rest of the
// editor says "something happened here".
//
// No colour. The only "modified" tokens with real values in all four theme kinds are the quick-diff
// gutter colours, which are blue - and this panel's own note says meaning is carried by shape and
// position rather than hue. The dot being there is the meaning. `gitDecoration.*` would be the
// obvious pick and is the wrong one twice over: it is contributed by the git extension, so a
// ThemeColor naming it resolves to nothing wherever git is off, with none of the fallback a
// stylesheet gets; and it would claim these are git's changes.
//
// `propagate: false`, because a dot on every folder up to the root turns the tree into confetti.

export class ChangedFiles implements vscode.FileDecorationProvider {

	private readonly changed = new Map<string, string>();
	private readonly emitter = new vscode.EventEmitter<vscode.Uri[]>();
	readonly onDidChangeFileDecorations = this.emitter.event;

	register(): vscode.Disposable[] {
		return [this.emitter, vscode.window.registerFileDecorationProvider(this)];
	}

	provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
		return this.changed.has(uri.toString())
			? { badge: '●', tooltip: vscode.l10n.t('Changed by Nexus AI in this conversation'), propagate: false }
			: undefined;
	}

	/**
	 * The whole set at once, rather than one file at a time.
	 *
	 * The event is fired with exactly the files whose mark changed, never with undefined: undefined
	 * asks the workbench to redraw every decoration in the workspace, and this happens on every
	 * answer.
	 */
	set(uris: readonly vscode.Uri[]): void {
		const wanted = new Map(uris.map(uri => [uri.toString(), uri.toString()]));
		const moved: vscode.Uri[] = [];
		for (const [key] of this.changed) {
			if (!wanted.has(key)) {
				moved.push(vscode.Uri.parse(key));
			}
		}
		for (const uri of uris) {
			if (!this.changed.has(uri.toString())) {
				moved.push(uri);
			}
		}
		this.changed.clear();
		for (const [key, value] of wanted) {
			this.changed.set(key, value);
		}
		if (moved.length > 0) {
			this.emitter.fire(moved);
		}
	}
}
