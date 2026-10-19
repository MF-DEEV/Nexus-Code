/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Getting the next-edit model onto a machine without anybody typing `ollama pull`.
//
// Three ways in, and one install behind all of them: the card at the top of the model library, the
// step in the Setup walkthrough, and one offer in the editor the first time a change could have been
// carried on and was not. Each runs `nexusAi.nextEdit.install`, which opens the library - where the
// download is drawn with its progress and can be cancelled - and starts it. Once the model is there
// `NextEditModel` finds it and stage 2 is on; nothing else has to be switched.

import * as vscode from 'vscode';
import { ModelInstaller } from './modelInstaller';
import { NextEditModel } from './nextEditModel';
import { isNextEditModel, NEXT_EDIT_MODEL, NEXT_EDIT_MODEL_SIZE } from './pure/nextEditPrompt';

/** Where "Don't Ask Again" is kept. Global: it is about this person, not this folder. */
const DECLINED = 'nexusAi.nextEdit.offerDeclined';
/** What the Setup walkthrough step completes on, and what `when` clauses can read. */
const READY_CONTEXT = 'nexusAi.nextEdit.ready';

export class NextEditSetup implements vscode.Disposable {

	/** Asked once per window at most, whatever the answer: a second offer in one sitting is nagging. */
	private offered = false;
	/** Installs started from here, so the one that finishes can say what to do next. */
	private started = false;
	private readonly disposables: vscode.Disposable[] = [];

	constructor(
		private readonly memory: vscode.Memento,
		private readonly model: NextEditModel,
		private readonly installer: ModelInstaller,
		private readonly browse: () => Promise<void>,
	) { }

	register(): vscode.Disposable[] {
		this.disposables.push(
			vscode.commands.registerCommand('nexusAi.nextEdit.install', () => this.install()),
			vscode.commands.registerCommand('nexusAi.nextEdit.turnOn', () => this.turn(true)),
			vscode.commands.registerCommand('nexusAi.nextEdit.turnOff', () => this.turn(false)),
			this.model.onDidChange(() => this.sayReady()),
			this.installer.onSettled(settled => {
				if (!isNextEditModel(settled.model)) {
					return;
				}
				void this.model.refresh().then(() => {
					if (this.started && !settled.error && !settled.cancelled && this.model.state().on) {
						void vscode.window.showInformationMessage(vscode.l10n.t('Next edit predictions are on. Change a call, then press Tab to go to the next one that needs the same change.'));
					}
					this.started = false;
				});
			}),
		);
		void this.model.refresh().then(() => this.sayReady());
		return [this];
	}

	/**
	 * A change that a model could have carried on, with no model to carry it. Offered once a window,
	 * never after "Don't Ask Again", and never where the model is already there (switched off, say)
	 * or where it is not known what is installed - Ollama not running is not a reason to download.
	 */
	missed(): void {
		const state = this.model.state();
		if (this.offered || !state.listed || state.installed || this.memory.get<boolean>(DECLINED, false) || this.installer.pulling) {
			return;
		}
		this.offered = true;
		const install = vscode.l10n.t('Install');
		const never = vscode.l10n.t('Don\'t Ask Again');
		void vscode.window.showInformationMessage(
			vscode.l10n.t('Nexus can carry this change to the other calls in this file. That takes a {0} model that runs on this machine.', NEXT_EDIT_MODEL_SIZE),
			install, vscode.l10n.t('Not Now'), never,
		).then(chosen => {
			if (chosen === install) {
				void this.install();
			} else if (chosen === never) {
				void this.memory.update(DECLINED, true);
			}
		});
	}

	private async install(): Promise<void> {
		if (this.model.state().installed) {
			await this.turn(true);
			await this.browse();
			return;
		}
		this.started = true;
		// The library first, so the download is somewhere it can be watched and cancelled.
		await this.browse();
		void this.installer.install(NEXT_EDIT_MODEL);
	}

	private async turn(on: boolean): Promise<void> {
		await vscode.workspace.getConfiguration('nexusAi').update('nextEdit.useInstalledModel', on, vscode.ConfigurationTarget.Global);
	}

	private sayReady(): void {
		void vscode.commands.executeCommand('setContext', READY_CONTEXT, this.model.state().on);
	}

	dispose(): void {
		for (const one of this.disposables) {
			one.dispose();
		}
	}
}
