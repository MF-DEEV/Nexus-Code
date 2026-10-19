/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Where the reader finds out what Tab is doing, and where they change it.
//
// A completion feature with no indicator is one whose silence is ambiguous: no suggestion might
// mean the model had nothing to say, or that the backend is down, or that nothing is installed that
// can do this at all, and those three want three different things done about them. So the state is
// on the status bar, and the same item is the menu.
//
// The editor ships an inline-suggestion status of its own, and it is not usable here: it is behind
// a check for a configured chat provider, which this build deliberately does not have, and it draws
// the other product's icon. Snooze, though, is the editor's and is used as-is - it already knows
// how long it has left and how to say so.

import * as vscode from 'vscode';
import { InlineState, InlineTiming, NexusInlineCompletionProvider } from './inlineCompletionProvider';
import { SUGGESTED_MODEL } from './inlineModel';
import { ModelInstaller } from './modelInstaller';
import { NextEditModel } from './nextEditModel';
import { NextEditWatch } from './nextEditWatch';
import { NEXT_EDIT_MODEL_SIZE } from './pure/nextEditPrompt';
import { ModelRouter } from './providers/modelRouter';

export class InlineStatus {

	private readonly item: vscode.StatusBarItem;

	constructor(
		private readonly completions: NexusInlineCompletionProvider,
		private readonly provider: ModelRouter,
		private readonly installer: ModelInstaller,
		/**
		 * The other half of Tab. It shares this item rather than adding one: two entries for one key
		 * would be two things to understand where there is one thing happening.
		 */
		private readonly nextEdit: NextEditWatch,
	) {
		// Left of the editor's own AI-stats entry, which sits at 100 on the right.
		this.item = vscode.window.createStatusBarItem('nexusAi.inline', vscode.StatusBarAlignment.Right, 99);
		this.item.name = 'Nexus AI Completions';
		this.item.command = 'nexusAi.inline.showMenu';
		this.draw();
		this.item.show();
	}

	/** The next-edit model, so the menu can offer to install it. Attached once both exist. */
	private nextEditModel: NextEditModel | undefined;

	attachNextEdit(model: NextEditModel): void {
		this.nextEditModel = model;
	}

	register(): vscode.Disposable[] {
		return [
			this.item,
			this.completions.onDidChangeState(() => this.draw()),
			this.nextEdit.onDidChangeCounts(() => this.draw()),
			vscode.commands.registerCommand('nexusAi.inline.showMenu', () => this.showMenu()),
			vscode.commands.registerCommand('nexusAi.inline.toggle', () => this.toggle()),
			vscode.commands.registerCommand('nexusAi.inline.toggleForLanguage', () => this.toggleForLanguage()),
			vscode.commands.registerCommand('nexusAi.inline.pickModel', () => this.pickModel()),
			vscode.commands.registerCommand('nexusAi.nextEdit.toggle', () => this.toggleNextEdit()),
			vscode.commands.registerCommand('nexusAi.nextEdit.resume', () => this.nextEdit.resume()),
		];
	}

	private draw(): void {
		const state = this.completions.currentState;
		this.item.text = textFor(state);
		this.item.tooltip = tooltipFor(state, this.completions.lastTiming, this.completions.counts, this.nextEdit.counts);
		this.item.backgroundColor = state.kind === 'offline' || state.kind === 'no-model'
			? new vscode.ThemeColor('statusBarItem.warningBackground')
			: undefined;
	}

	private async showMenu(): Promise<void> {
		const state = this.completions.currentState;
		const settings = vscode.workspace.getConfiguration('nexusAi');
		const on = settings.get<boolean>('inline.enabled', true);
		const language = vscode.window.activeTextEditor?.document.languageId;

		const choices: (vscode.QuickPickItem & { run(): Promise<void> | void })[] = [];

		if (state.kind === 'no-model') {
			choices.push({
				label: `$(cloud-download) Install ${SUGGESTED_MODEL}`,
				detail: 'Nothing installed here can fill in code. This one is small, fast and made for it.',
				run: () => this.installer.install(SUGGESTED_MODEL),
			});
		}
		const jumps = vscode.workspace.getConfiguration('nexusAi').get<boolean>('nextEdit.enabled', true);
		// The menu Tab already has is where somebody looks for what makes Tab better, so the model is
		// offered here too - once it is known not to be installed, and only through the same install.
		const trained = this.nextEditModel?.state();
		if (trained?.listed && !trained.installed && !this.installer.pulling) {
			choices.push({
				label: `$(cloud-download) Install Next Edit Predictions (${NEXT_EDIT_MODEL_SIZE})`,
				detail: 'Change one call, and Tab carries the change to the others. Runs on this machine.',
				run: () => void vscode.commands.executeCommand('nexusAi.nextEdit.install'),
			});
		}
		const resting = this.nextEdit.counts.resting;
		if (resting) {
			choices.push({
				label: '$(debug-continue) Resume Next Edit Prediction',
				detail: 'Paused itself because the last few jumps went unused.',
				run: () => this.nextEdit.resume(),
			});
		}
		choices.push(
			{
				label: on ? '$(circle-slash) Turn Off Completions' : '$(check) Turn On Completions',
				run: () => this.toggle(),
			},
			{
				label: jumps ? '$(circle-slash) Turn Off Next Edit Prediction' : '$(check) Turn On Next Edit Prediction',
				detail: 'After a change, point at the next place that needs the same one.',
				run: () => this.toggleNextEdit(),
			},
			...(language ? [{
				label: `$(circle-slash) Turn Off for ${language}`,
				run: () => this.toggleForLanguage(),
			}] : []),
			{
				label: '$(bell-slash) Snooze Completions',
				detail: 'Quiet for a while, then back on by itself.',
				run: () => void vscode.commands.executeCommand('editor.action.inlineSuggest.snooze'),
			},
			{
				label: '$(list-selection) Change the Model',
				detail: state.kind === 'ready' ? `Currently ${state.model}` : undefined,
				run: () => this.pickModel(),
			},
			{
				label: '$(gear) Settings',
				run: () => void vscode.commands.executeCommand('workbench.action.openSettings', 'nexusAi.inline'),
			},
		);

		const picked = await vscode.window.showQuickPick(choices, {
			title: `Nexus AI Completions - ${plainly(state)}`,
			placeHolder: 'What would you like to do?',
		});
		await picked?.run();
	}

	private async toggleNextEdit(): Promise<void> {
		const settings = vscode.workspace.getConfiguration('nexusAi');
		await settings.update('nextEdit.enabled', !settings.get<boolean>('nextEdit.enabled', true), vscode.ConfigurationTarget.Global);
	}

	private async toggle(): Promise<void> {
		const settings = vscode.workspace.getConfiguration('nexusAi');
		await settings.update('inline.enabled', !settings.get<boolean>('inline.enabled', true), vscode.ConfigurationTarget.Global);
	}

	private async toggleForLanguage(): Promise<void> {
		const language = vscode.window.activeTextEditor?.document.languageId;
		if (!language) {
			return;
		}
		const settings = vscode.workspace.getConfiguration('nexusAi');
		const enable = { ...settings.get<Record<string, boolean>>('inline.enable', {}) };
		const was = typeof enable[language] === 'boolean' ? enable[language] : enable['*'] !== false;
		enable[language] = !was;
		await settings.update('inline.enable', enable, vscode.ConfigurationTarget.Global);
	}

	/**
	 * Offers only the models that can actually do this.
	 *
	 * A picker listing everything installed would be offering the reader a way to choose a model
	 * that answers a half-written function with a paragraph about it. Asking the backend costs one
	 * request per model, which is fine here - this is a menu somebody opened, not a keystroke.
	 */
	private async pickModel(): Promise<void> {
		const picked = await vscode.window.showQuickPick(this.capableModels(), {
			title: 'Model for Tab Completions',
			placeHolder: 'Only models that can fill in code are listed',
		});
		if (picked) {
			await vscode.workspace.getConfiguration('nexusAi').update('inline.model', picked.model, vscode.ConfigurationTarget.Global);
		}
	}

	private async capableModels(): Promise<(vscode.QuickPickItem & { model: string })[]> {
		let installed;
		try {
			installed = await this.provider.listModels();
		} catch {
			return [{ label: '$(warning) Ollama is not answering', model: '', description: 'Start it and try again' }];
		}
		const capable: (vscode.QuickPickItem & { model: string })[] = [
			{ label: '$(sparkle) Choose automatically', model: '', description: 'The best installed model that can fill in code' },
		];
		for (const model of installed.filter(one => !one.remote)) {
			if (await this.provider.canInfill(model.name)) {
				capable.push({ label: model.name, model: model.name, description: model.parameterSize });
			}
		}
		return capable;
	}

	dispose(): void {
		this.item.dispose();
	}
}

function textFor(state: InlineState): string {
	switch (state.kind) {
		case 'working': return '$(loading~spin) Nexus';
		case 'disabled': return '$(circle-slash) Nexus';
		case 'no-model': return '$(warning) Nexus';
		case 'offline': return '$(debug-disconnect) Nexus';
		default: return '$(check) Nexus';
	}
}

function plainly(state: InlineState): string {
	switch (state.kind) {
		case 'working': return 'thinking';
		case 'disabled': return state.forLanguage ? `off for ${state.forLanguage}` : 'off';
		case 'no-model': return 'no model';
		case 'offline': return 'Ollama not answering';
		default: return 'on';
	}
}

function tooltipFor(
	state: InlineState,
	timing: InlineTiming | undefined,
	counts: { shown: number; accepted: number },
	jumps: { shown: number; accepted: number; resting: boolean; restLeftMs: number },
): vscode.MarkdownString {
	const lines: string[] = [];
	switch (state.kind) {
		case 'ready':
			lines.push(`Tab completions are on, answered by \`${state.model}\`.`);
			break;
		case 'working': lines.push(`Asking \`${state.model}\`...`); break;
		case 'disabled': lines.push(state.forLanguage ? `Off for ${state.forLanguage} files.` : 'Off everywhere.'); break;
		case 'no-model': lines.push('Nothing installed on this machine can fill in code.', '', 'Filling a hole is a mode a model has to have been trained for; a chat model asked to do it answers with prose. Click to install one that can.'); break;
		case 'offline': lines.push('Ollama is not answering, so nothing is being asked of it.'); break;
	}
	if (timing) {
		const measured = [
			timing.firstTokenMs !== undefined ? `first token ${timing.firstTokenMs}ms` : undefined,
			`${timing.totalMs}ms in total`,
			timing.replyTokens !== undefined ? `${timing.replyTokens} tokens` : undefined,
		].filter(Boolean).join(', ');
		lines.push('', `Last completion: ${measured}.`);
	}
	if (counts.shown > 0) {
		lines.push('', `${counts.accepted} of ${counts.shown} shown were kept.`);
	}
	// The next-edit half keeps its own count on purpose. Tab completions are taken far more often,
	// and one number covering both would hide a run of jumps nobody wanted behind them.
	if (jumps.resting) {
		lines.push('', `Next edit: paused for ${Math.ceil(jumps.restLeftMs / 1000)}s - the last few jumps went unused.`);
	} else if (jumps.shown > 0) {
		lines.push('', `Next edit: ${jumps.accepted} of ${jumps.shown} jumps taken.`);
	}
	const markdown = new vscode.MarkdownString(lines.join('\n'));
	markdown.isTrusted = false;
	return markdown;
}
