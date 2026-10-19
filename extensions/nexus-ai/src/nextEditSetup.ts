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
			// Any model arriving may be this one under another name, and any install proves Ollama is up -
			// which, when it was not at start, is the only other moment the list is read again.
			this.installer.onSettled(settled => {
				const ours = isNextEditModel(settled.model);
				// What the Tab model refused before is not what this one would say: answers are per place,
				// not per model, so they go with the model that gave them.
				if (ours && !settled.error && !settled.cancelled) {
					this.model.forget();
				}
				void this.model.refresh().then(() => {
					if (ours && this.started) {
						this.started = false;
						if (settled.error) {
							void vscode.window.showWarningMessage(vscode.l10n.t('Next edit predictions could not be installed: {0}', settled.error));
						} else if (!settled.cancelled && this.model.state().on) {
							void vscode.window.showInformationMessage(vscode.l10n.t('Next edit predictions are on. Change a call, then press Tab to go to the next one that needs the same change.'));
						}
					}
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
		if (!state.listed) {
			// Ollama was not running when this window started. Ask again, quietly, and offer next time.
			void this.model.refresh();
			return;
		}
		// A model named in the setting is a choice somebody made; installing another would change nothing.
		if (this.offered || state.installed || state.named || this.memory.get<boolean>(DECLINED, false) || this.installer.pulling) {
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
		// One download at a time, and the one already running is not thrown away for this one.
		const pulling = this.installer.pulling;
		if (pulling && pulling !== NEXT_EDIT_MODEL) {
			await this.browse();
			void vscode.window.showInformationMessage(vscode.l10n.t('{0} is downloading. Install next edit predictions when it is done.', pulling));
			return;
		}
		this.started = true;
		// The library first, so the download is somewhere it can be watched and cancelled.
		await this.browse();
		void this.installer.install(NEXT_EDIT_MODEL);
	}

	/**
	 * The card's Turn On and Turn Off. On also clears a model named in `nextEdit.model` that is not
	 * one trained for this - it would otherwise go on answering, and the button would do nothing.
	 */
	private async turn(on: boolean): Promise<void> {
		const settings = vscode.workspace.getConfiguration('nexusAi');
		await settings.update('nextEdit.useInstalledModel', on, vscode.ConfigurationTarget.Global);
		const named = settings.inspect<string>('nextEdit.model');
		if (on) {
			for (const [value, target] of [[named?.globalValue, vscode.ConfigurationTarget.Global], [named?.workspaceValue, vscode.ConfigurationTarget.Workspace]] as const) {
				if (value && !isNextEditModel(value)) {
					await settings.update('nextEdit.model', undefined, target);
				}
			}
		}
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
