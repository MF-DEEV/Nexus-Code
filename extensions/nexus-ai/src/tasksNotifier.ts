/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { interruptedToast, TASK_BUTTONS, toastFor } from './pure/tasks/words';
import { TaskEvent, TaskRecord } from './pure/tasks/taskState';
import { TaskManager } from './tasks/taskManager';
import { TasksWindow } from './tasksWindow';

// Telling somebody a task wants them, without becoming the thing they learn to dismiss.
//
// A background task is worth interrupting for at exactly two moments: it has finished, and it is
// holding on a question only a person can answer. Not at every turn - that is the complaint filed
// against every tool that shipped this before, where the sound and the toast fire on each step of
// a run nobody asked to watch.
//
// **A toast is a pointer, never the surface.** An extension's notification is not sticky: it purges
// after ten or twelve seconds whether or not anybody was at the screen. So its buttons are exactly
// the row's buttons, and everything it says is still said by the row, the badge and the status bar
// after it has gone. A question a toast asked and nobody answered is a question the task is still
// holding.
//
// **Nothing is said about what is already on screen.** The tasks window being open, or the task's
// own conversation being the one in the panel, is the reader looking at it - and a toast about a
// row they are watching change is noise.
//
// A Stop the reader pressed is not news either, so only a run that stopped because it used every
// step it had is worth a word.

export class TasksNotifier implements vscode.Disposable {

	private readonly disposables: vscode.Disposable[] = [];

	constructor(
		private readonly tasks: TaskManager,
		private readonly window: TasksWindow,
		private readonly showsConversation: (conversationId: string) => boolean,
	) {
		this.disposables.push(tasks.onDidChange(event => this.onEvent(event)));
	}

	dispose(): void {
		for (const one of this.disposables) {
			one.dispose();
		}
	}

	/** Said once, after the ledger has been put in order, about the tasks the window came back to. */
	sayAboutInterrupted(): void {
		const count = this.tasks.interruptedAtActivation;
		if (count <= 0 || !this.wanted()) {
			return;
		}
		const said = interruptedToast(count);
		void vscode.window.showInformationMessage(said.message, ...said.buttons).then(pressed => {
			if (pressed) {
				void vscode.commands.executeCommand('nexusAi.tasks.show');
			}
		});
	}

	private onEvent(event: TaskEvent): void {
		const kind = event.kind === 'finished' ? 'finished'
			: event.kind === 'failed' ? 'failed'
				: event.kind === 'needsYou' ? 'needsYou'
					: event.kind === 'stopped' && event.task.stoppedBy === 'steps' ? 'stoppedBySteps'
						: undefined;
		if (!kind || !this.wanted() || this.onScreen(event.task)) {
			return;
		}
		const said = toastFor(kind, event.task);
		const show = said.warning ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
		void show(said.message, ...said.buttons).then(pressed => this.pressed(pressed, event.task));
	}

	/** The same call the row's own button makes, so a toast and a row cannot mean different things. */
	private pressed(pressed: string | undefined, task: TaskRecord): void {
		if (!pressed) {
			// A toast that purged unanswered has decided nothing: the question is still on the row.
			return;
		}
		const commands: Record<string, string> = {
			[TASK_BUTTONS.review]: 'nexusAi.tasks.review',
			[TASK_BUTTONS.apply]: 'nexusAi.tasks.apply',
			[TASK_BUTTONS.openInPanel]: 'nexusAi.tasks.open',
			[TASK_BUTTONS.allow]: 'nexusAi.tasks.allow',
			[TASK_BUTTONS.always]: 'nexusAi.tasks.allowAlways',
			[TASK_BUTTONS.deny]: 'nexusAi.tasks.deny',
		};
		const command = commands[pressed];
		if (command) {
			void vscode.commands.executeCommand(command, task.id);
			return;
		}
		void vscode.commands.executeCommand('nexusAi.tasks.show', task.id);
	}

	/** What the setting allows, read at the moment of saying rather than held. */
	private wanted(): boolean {
		const when = vscode.workspace.getConfiguration('nexusAi').get<string>('tasks.notify', 'always');
		if (when === 'off') {
			return false;
		}
		return when === 'always' || !vscode.window.state.focused;
	}

	/** Whether the reader is already looking at this task, on either of the two surfaces that show it. */
	private onScreen(task: TaskRecord): boolean {
		return this.window.isShowing || this.showsConversation(task.conversationId);
	}
}
