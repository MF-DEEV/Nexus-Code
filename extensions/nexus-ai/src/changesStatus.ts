/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { FileChange } from './pure/checkpoints';
import { SessionChanges, statusLines, statusText } from './pure/changes';

// The one place outside the panel that says the assistant has changed something.
//
// The panel is where the changes are, and the panel is hidden half the time - so a person who
// closed the sidebar has no way of knowing that four files are sitting there changed and unread.
// This is that notice, and it is also the menu: reviewing and putting back are two clicks from
// anywhere in the window.
//
// It is hidden when there is nothing, which is where this differs from the completions item beside
// it. That one exists because its silence is ambiguous - no suggestion could mean three different
// things. Here silence is not ambiguous: nothing changed means nothing changed.
//
// No background colour, ever. `statusBarItem.warningBackground` is this product's "something is
// wrong" and it is already spent on the completions item; changes waiting to be read are not a
// fault, and painting them as one teaches people to ignore the colour that matters.

export interface StatusChanges {
	readonly session: SessionChanges | undefined;
	readonly files: readonly FileChange[];
}

export class ChangesStatus {

	private readonly item: vscode.StatusBarItem;

	constructor(private readonly changes: () => StatusChanges) {
		// Left of the completions item at 99, which is itself left of the editor's own entry at 100.
		this.item = vscode.window.createStatusBarItem('nexusAi.changes', vscode.StatusBarAlignment.Right, 98);
		this.item.name = 'Nexus AI Changes';
		this.item.command = 'nexusAi.changes.showMenu';
		this.draw();
	}

	register(): vscode.Disposable[] {
		return [
			this.item,
			vscode.commands.registerCommand('nexusAi.changes.showMenu', () => this.showMenu()),
		];
	}

	/** Called whenever what the conversation has done to the workspace changes. */
	draw(): void {
		const { session, files } = this.changes();
		if (!session) {
			this.item.hide();
			return;
		}
		this.item.text = statusText(session);
		const tooltip = new vscode.MarkdownString(statusLines(session, files).join('\n'));
		// Nothing here is a command link and nothing here comes from a model, but a tooltip built
		// from file names is a tooltip built from strings somebody else chose.
		tooltip.isTrusted = false;
		this.item.tooltip = tooltip;
		this.item.show();
	}

	private async showMenu(): Promise<void> {
		const { session } = this.changes();
		const choices: (vscode.QuickPickItem & { run(): Thenable<unknown> })[] = [
			{
				label: '$(diff-multiple) Review All Changes',
				detail: session ? `Everything this conversation changed: ${session.said}.` : undefined,
				run: () => vscode.commands.executeCommand('nexusAi.changes.review'),
			},
			{
				label: '$(list-tree) Changes in This Conversation…',
				detail: 'Every question, what it changed, and a way back to before it.',
				run: () => vscode.commands.executeCommand('nexusAi.changes.session'),
			},
			{
				label: '$(discard) Undo the Last Answer\'s Changes',
				run: () => vscode.commands.executeCommand('nexusAi.changes.undoTurn'),
			},
			{
				label: '$(discard) Undo Everything This Conversation Did',
				run: () => vscode.commands.executeCommand('nexusAi.changes.undoAll'),
			},
		];
		const picked = await vscode.window.showQuickPick(choices, { placeHolder: 'Nexus AI changes' });
		await picked?.run();
	}
}
