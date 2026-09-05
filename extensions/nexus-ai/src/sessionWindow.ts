/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

// The extension's half of the window that lists what this conversation has done.
//
// The same split the model library uses, for the same reason: the window is drawn in the workbench
// because an extension cannot paint over the workbench, and everything it knows comes from here.
// Core pulls the first state when it opens, this pushes every state after that, and every button
// in it comes back as one of the commands registered below.
//
// `showing` is turned off by any failure to push, exactly as the library does: a window that has
// gone away should not be sent a state every time a file changes, and the failure of the push is
// the only notice we get.

const OPEN_IN_EDITOR = 'nexus.sessionChanges.open';
const UPDATE_IN_EDITOR = 'nexus.sessionChanges.update';
const CLOSE_IN_EDITOR = 'nexus.sessionChanges.close';

/** One file of one turn, as the window lists it. */
export interface SessionFile {
	readonly path: string;
	readonly added: number;
	readonly removed: number;
	readonly created?: boolean;
	readonly omitted?: string;
}

/** One question and what it changed. */
export interface SessionTurn {
	readonly turn: string;
	readonly title: string;
	readonly takenAt: number;
	readonly state: string;
	readonly said: string;
	readonly added: string;
	readonly removed: string;
	readonly why: string;
	readonly files: readonly SessionFile[];
	readonly canReview: boolean;
	readonly canUndo: boolean;
	readonly canRedo: boolean;
}

export interface SessionState {
	readonly title: string;
	readonly said: string;
	readonly added: string;
	readonly removed: string;
	readonly turns: readonly SessionTurn[];
	readonly canReview: boolean;
	readonly canUndo: boolean;
	readonly empty?: string;
}

/** What the window needs from the conversation. Kept as an interface so neither side owns the other. */
export interface SessionHost {
	sessionState(): Promise<SessionState>;
	reviewTurnById(turn: string): Promise<void>;
	undoTurnById(turn: string): Promise<void>;
	redoTurnById(turn: string): Promise<void>;
	reviewEverything(): Promise<void>;
	undoEverything(): Promise<void>;
}

export class SessionWindow {

	private showing = false;

	constructor(private readonly host: SessionHost) { }

	/** Every button the window draws, answered here. */
	register(): vscode.Disposable[] {
		return [
			vscode.commands.registerCommand('nexusAi.session.opened', async () => {
				this.showing = true;
				return this.host.sessionState();
			}),
			vscode.commands.registerCommand('nexusAi.session.closed', () => {
				this.showing = false;
			}),
			vscode.commands.registerCommand('nexusAi.session.reviewTurn', async (turn: string) => {
				await this.host.reviewTurnById(turn);
				// Reviewing opens a tab behind the window, and a window over the thing it just
				// opened is a window nobody asked to keep.
				await this.close();
			}),
			vscode.commands.registerCommand('nexusAi.session.undoTurn', async (turn: string) => {
				await this.host.undoTurnById(turn);
				await this.push();
			}),
			vscode.commands.registerCommand('nexusAi.session.redoTurn', async (turn: string) => {
				await this.host.redoTurnById(turn);
				await this.push();
			}),
			vscode.commands.registerCommand('nexusAi.session.reviewAll', async () => {
				await this.host.reviewEverything();
				await this.close();
			}),
			vscode.commands.registerCommand('nexusAi.session.undoAll', async () => {
				await this.host.undoEverything();
				await this.push();
			}),
		];
	}

	async open(): Promise<void> {
		await vscode.commands.executeCommand(OPEN_IN_EDITOR);
	}

	/** The state again, where a window is up to receive it. */
	async push(): Promise<void> {
		if (!this.showing) {
			return;
		}
		await this.send(UPDATE_IN_EDITOR, await this.host.sessionState());
	}

	private async close(): Promise<void> {
		this.showing = false;
		await this.send(CLOSE_IN_EDITOR, undefined);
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
