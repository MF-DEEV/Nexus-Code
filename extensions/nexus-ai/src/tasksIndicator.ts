/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { badgeOf, RUN_IN_PANEL, newTaskNote, statusItemOf } from './pure/tasks/words';
import { TaskManager } from './tasks/taskManager';
import { TasksWindow } from './tasksWindow';

// Where a task says it exists while nobody is looking at it.
//
// Three surfaces, and each answers a different question. The **status bar item** is the only one
// that is always on screen, so it is what says a task is running at all - hidden when there are
// none, so a reader who never uses this feature never sees it. The **badge** on the panel's own
// container says how many tasks want something: a question waiting, or a finish nobody has looked
// at, which are the two states where a person is the missing part. And the **context key** swaps
// the panel's title-bar button between a list and a bell, because a menu item cannot carry a
// number and a bell that is not a list is the honest maximum there.
//
// The quick pick is the fallback, not a second window: in a build without the core patch the window
// command answers nothing, and a reader who asked for their tasks has to be given something. It is
// three rows, deliberately - a second list of the same tasks is the "second place saying the same
// thing" this product's own history removed once already.

/** Left of the index at 98, which is left of the completions at 99. Higher is further left. */
const PRIORITY = 97;

export class TasksIndicator implements vscode.Disposable {

	private readonly item: vscode.StatusBarItem;
	private readonly disposables: vscode.Disposable[] = [];

	constructor(
		private readonly tasks: TaskManager,
		private readonly window: TasksWindow,
		private readonly setBadge: (badge: { value: number; tooltip: string } | undefined) => void,
		private readonly askInPanel: (text: string) => Promise<void>,
		private readonly chosenModel: () => string,
	) {
		this.item = vscode.window.createStatusBarItem('nexusAi.tasks', vscode.StatusBarAlignment.Right, PRIORITY);
		this.item.name = vscode.l10n.t('Nexus AI Background Tasks');
		this.item.command = 'nexusAi.tasks.showMenu';
		this.disposables.push(this.item, tasks.onDidChange(() => this.draw()));
		this.draw();
	}

	dispose(): void {
		for (const one of this.disposables) {
			one.dispose();
		}
	}

	register(): vscode.Disposable[] {
		return [
			this,
			// With a task's id (a toast's Show Tasks), the window opens on that task.
			vscode.commands.registerCommand('nexusAi.tasks.show', (id?: unknown) => this.open(typeof id === 'string' ? id : undefined)),
			vscode.commands.registerCommand('nexusAi.tasks.showAttention', () => this.open()),
			vscode.commands.registerCommand('nexusAi.tasks.showMenu', () => this.showMenu()),
		];
	}

	/** Everything the three surfaces say, worked out in one place from the one ledger. */
	draw(): void {
		const records = this.tasks.records();
		const said = statusItemOf(records);
		if (!said) {
			this.item.hide();
		} else {
			this.item.text = said.text;
			this.item.tooltip = said.tooltip;
			this.item.backgroundColor = said.warning ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
			this.item.show();
		}
		const badge = badgeOf(records, Date.now());
		this.setBadge(badge);
		// The panel's title-bar button is two menu items, one of which is drawn at a time. A menu
		// item cannot carry a count, so the count is the badge and this is only the change of icon.
		void vscode.commands.executeCommand('setContext', 'nexusAi.tasks.attention', badge !== undefined);
	}

	/** The window, or the menu where this build cannot draw one. */
	async open(task?: string): Promise<void> {
		if (!await this.window.show(task)) {
			await this.showMenu();
		}
	}

	private async showMenu(): Promise<void> {
		const rows: { readonly label: string; readonly description?: string; readonly run: () => Promise<void> }[] = [
			{ label: vscode.l10n.t('$(tasklist) Background Tasks…'), run: () => this.open() },
			{ label: vscode.l10n.t('$(add) Start a Background Task…'), description: newTaskNote(this.chosenModel()), run: () => this.start() },
			{ label: vscode.l10n.t('$(gear) Settings'), run: async () => { await vscode.commands.executeCommand('workbench.action.openSettings', 'nexusAi.tasks'); } },
		];
		const picked = await vscode.window.showQuickPick(rows, {
			title: vscode.l10n.t('Background Tasks'),
			placeHolder: this.tasks.parallelismSentence(),
		});
		await picked?.run();
	}

	/** The palette's and the menu's way in; the window and the composer have their own. */
	async start(): Promise<void> {
		const text = await vscode.window.showInputBox({
			title: vscode.l10n.t('Start a Background Task'),
			prompt: newTaskNote(this.chosenModel()),
			placeHolder: vscode.l10n.t('Describe a task to run in the background'),
			ignoreFocusOut: true,
		});
		if (!text) {
			return;
		}
		const outcome = await this.tasks.start({ text });
		if (outcome.refused !== undefined) {
			const pressed = await vscode.window.showInformationMessage(outcome.refused, ...(outcome.offerPanel ? [RUN_IN_PANEL] : []));
			if (pressed === RUN_IN_PANEL) {
				await this.askInPanel(text);
			}
		}
	}
}
