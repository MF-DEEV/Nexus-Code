/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { TaskManager } from './tasks/taskManager';
import { emptySentence, newTaskNote, rowOf, summaryOf } from './pure/tasks/words';

// The extension's half of the window that lists the background tasks.
//
// The same split as the model library and the session window, for the same reason: the window is
// drawn in the workbench because an extension paints inside its own view and nowhere near the rest
// of the screen, and everything it knows comes from here. Core pulls the first state when it opens,
// this pushes every state after that, and every button in it comes back as one of the commands
// below.
//
// Pushes are throttled and `showing` is turned off by any failure to push, exactly as the library
// does: a window that has gone away should not be sent a state every time a step changes, and the
// failure of the push is the only notice we get.

const OPEN_IN_EDITOR = 'nexus.tasks.open';
const UPDATE_IN_EDITOR = 'nexus.tasks.update';
const CLOSE_IN_EDITOR = 'nexus.tasks.close';

/** How often a state reaches the window while a task is working. The model library's own rate. */
const PUSH_EVERY_MS = 100;

/** One task as the window lists it. Mirrored in core; a test holds the two field lists together. */
export interface TaskRow {
	readonly id: string;
	readonly title: string;
	readonly model: string;
	/** queued | waiting | setting-up | running | needs-you | done | failed | stopped | interrupted | applied | kept | lost */
	readonly state: string;
	readonly word: string;
	readonly label: string;
	readonly because: string;
	readonly files: string;
	readonly added: string;
	readonly removed: string;
	readonly branch: string;
	readonly startedAt: number;
	readonly endedAt: number;
	readonly spoken: string;
	readonly current: boolean;
	readonly canOpen: boolean;
	readonly canStop: boolean;
	readonly canAnswer: boolean;
	readonly canReview: boolean;
	readonly canApply: boolean;
	readonly canKeep: boolean;
	readonly canDiscard: boolean;
	readonly canOpenWindow: boolean;
	readonly canContinue: boolean;
	readonly canForget: boolean;
}

export interface TasksState {
	readonly tasks: readonly TaskRow[];
	readonly summary: string;
	readonly footer: string;
	readonly empty: string;
	readonly model: string;
	readonly newTaskNote: string;
}

/** What the window needs of the panel, kept as an interface so neither side owns the other. */
export interface TasksHost {
	/** The conversation on screen, so the row for it is marked rather than looking like the rest. */
	shownConversation(): string | undefined;
	/** Puts a task's conversation in the panel, which is how a row is read rather than glanced at. */
	openConversation(conversationId: string): Promise<void>;
	chosenModel(): string;
}

export class TasksWindow implements vscode.Disposable {

	private showing = false;
	private queued: ReturnType<typeof setTimeout> | undefined;
	private readonly disposables: vscode.Disposable[] = [];

	constructor(
		private readonly tasks: TaskManager,
		private readonly host: TasksHost,
	) {
		this.disposables.push(tasks.onDidChange(() => this.push()));
	}

	dispose(): void {
		clearTimeout(this.queued);
		for (const one of this.disposables) {
			one.dispose();
		}
	}

	/** Every button the window draws, answered here. */
	register(): vscode.Disposable[] {
		return [
			vscode.commands.registerCommand('nexusAi.tasks.opened', () => {
				this.showing = true;
				// Opening the window is looking at every task in it, which is what clears the badge.
				for (const one of this.tasks.records()) {
					this.tasks.markSeen(one.id);
				}
				return this.state();
			}),
			vscode.commands.registerCommand('nexusAi.tasks.closed', () => {
				this.showing = false;
			}),
			vscode.commands.registerCommand('nexusAi.tasks.start', async (text: string) => {
				const outcome = await this.tasks.start({ text });
				return outcome.refused ?? '';
			}),
			vscode.commands.registerCommand('nexusAi.tasks.open', async (id: string) => {
				const record = this.tasks.find(id);
				if (record) {
					this.tasks.markSeen(id);
					await this.close();
					await this.host.openConversation(record.conversationId);
				}
			}),
			vscode.commands.registerCommand('nexusAi.tasks.stop', (id: string) => this.tasks.stop(id)),
			vscode.commands.registerCommand('nexusAi.tasks.allow', (id: string) => this.tasks.answer(id, 'run')),
			vscode.commands.registerCommand('nexusAi.tasks.allowAlways', (id: string) => this.tasks.answer(id, 'always')),
			vscode.commands.registerCommand('nexusAi.tasks.deny', (id: string) => this.tasks.answer(id, 'skip')),
			vscode.commands.registerCommand('nexusAi.tasks.review', async (id: string) => {
				await this.close();
				await this.tasks.review(id);
			}),
			vscode.commands.registerCommand('nexusAi.tasks.apply', async (id: string) => {
				const report = await this.tasks.apply(id);
				await this.push();
				if (report) {
					void vscode.window.showInformationMessage(report);
				}
			}),
			vscode.commands.registerCommand('nexusAi.tasks.keep', async (id: string) => {
				const said = await this.tasks.keep(id);
				await this.push();
				if (said) {
					void vscode.window.showInformationMessage(said);
				}
			}),
			vscode.commands.registerCommand('nexusAi.tasks.discard', async (id: string) => {
				await this.tasks.discard(id);
				await this.push();
			}),
			vscode.commands.registerCommand('nexusAi.tasks.openWindow', async (id: string) => {
				await this.close();
				await this.tasks.openInNewWindow(id);
			}),
			vscode.commands.registerCommand('nexusAi.tasks.continue', async (id: string) => {
				const record = this.tasks.find(id);
				if (!record) {
					return;
				}
				// A continuation is a sentence, so it is asked for rather than assumed: the row's
				// Continue is a way into the conversation with the question already being typed.
				await this.close();
				await this.host.openConversation(record.conversationId);
			}),
			vscode.commands.registerCommand('nexusAi.tasks.forget', async (id: string) => {
				this.tasks.forget(id);
				await this.push();
			}),
		];
	}

	/** True where the window is up, so a notification about a task on screen can be held back. */
	get isShowing(): boolean {
		return this.showing;
	}

	/** Opens it. False where this build has no window to open, which is the caller's cue to fall back. */
	async show(): Promise<boolean> {
		const opened = await vscode.commands.executeCommand<boolean>(OPEN_IN_EDITOR).then(one => one === true, () => false);
		this.showing = opened;
		return opened;
	}

	/** The state again, where a window is up to receive it. Trailing edge, so a busy task is cheap. */
	push(): Promise<void> {
		if (!this.showing || this.queued) {
			return Promise.resolve();
		}
		return new Promise<void>(resolve => {
			this.queued = setTimeout(async () => {
				this.queued = undefined;
				await this.send(UPDATE_IN_EDITOR, this.state());
				resolve();
			}, PUSH_EVERY_MS);
		});
	}

	private async close(): Promise<void> {
		this.showing = false;
		await this.send(CLOSE_IN_EDITOR, undefined);
	}

	private state(): TasksState {
		const now = Date.now();
		const shown = this.host.shownConversation();
		const records = [...this.tasks.records()].sort((left, right) => (right.startedAt ?? right.createdAt) - (left.startedAt ?? left.createdAt));
		const model = this.host.chosenModel();
		return {
			tasks: records.map(one => rowOf(one, now, one.conversationId === shown)),
			summary: summaryOf(records),
			footer: this.tasks.parallelismSentence(),
			empty: emptySentence(process.platform === 'darwin'),
			model,
			newTaskNote: newTaskNote(model),
		};
	}

	private async send(command: string, payload: unknown): Promise<void> {
		try {
			await vscode.commands.executeCommand(command, payload);
		} catch {
			// No window there, or a workbench that does not know this command. Either way there is
			// nobody to push to, and going on pushing would be a message a second into the void.
			this.showing = false;
		}
	}
}
