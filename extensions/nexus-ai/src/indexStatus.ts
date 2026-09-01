/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Where the reader finds out what the workspace search knows, and where they change it.
//
// The same argument as the completions indicator next to it: a search with no indicator is one whose
// results are ambiguous. Eight passages might be the best eight in the workspace, or the best eight
// of the third of it that has been read so far, or the best eight by wording alone because nothing
// on this machine can weigh meaning - and those are three different answers to trust differently.
//
// So the rung is always on screen, and the menu is the same item. Copilot publishes its own ladder
// in exactly this way, and the reason to copy the habit is not honesty for its own sake: somebody
// who can see they are on words alone can rephrase their question in the words the code uses.

import * as vscode from 'vscode';
import { SUGGESTED } from './index/embedModel';
import { ModelInstaller } from './modelInstaller';
import { IndexState, RepoIndex } from './repoIndex';

export class IndexStatus {

	private readonly item: vscode.StatusBarItem;

	constructor(
		private readonly index: RepoIndex,
		private readonly installer: ModelInstaller,
	) {
		// Left of the completions indicator at 99, which is itself left of the editor's own entry.
		this.item = vscode.window.createStatusBarItem('nexusAi.index', vscode.StatusBarAlignment.Right, 98);
		this.item.name = 'Nexus AI Codebase Index';
		this.item.command = 'nexusAi.index.showMenu';
		this.draw(index.state());
	}

	register(): vscode.Disposable[] {
		return [
			this.item,
			this.index.onDidChangeState(state => this.draw(state)),
			vscode.commands.registerCommand('nexusAi.index.showMenu', () => this.showMenu()),
		];
	}

	private draw(state: IndexState): void {
		if (!state.available) {
			this.item.hide();
			return;
		}
		this.item.text = `$(database) ${label(state)}`;
		this.item.tooltip = tooltip(state);
		this.item.show();
	}

	private async showMenu(): Promise<void> {
		const state = this.index.state();
		type Row = vscode.QuickPickItem & { run?: () => unknown };
		const rows: Row[] = [];

		if (state.chunks === 0) {
			rows.push({ label: '$(database) Build the Codebase Index', detail: 'Reads the workspace once. Searching works as soon as the words are in.', run: () => this.index.ensure() });
		} else {
			rows.push({ label: '$(search) Search the Codebase…', run: () => vscode.commands.executeCommand('nexusAi.searchCodebase') });
		}

		if (!state.model) {
			rows.push({
				label: `$(cloud-download) Install ${SUGGESTED}`,
				description: '622 MB',
				detail: 'Adds meaning to the search. Measured over 30 questions about this repository: 87% of answers in the top ten against 70% on the words alone.',
				run: () => this.installer.install(SUGGESTED),
			});
		}
		if (state.chunks > 0) {
			rows.push({ label: '$(refresh) Rebuild the Codebase Index', run: () => this.index.rebuild() });
		}
		rows.push({ label: '$(gear) Settings', run: () => vscode.commands.executeCommand('workbench.action.openSettings', 'nexusAi.index') });

		const picked = await vscode.window.showQuickPick(rows, { title: tooltip(state), placeHolder: label(state) });
		await picked?.run?.();
	}
}

function label(state: IndexState): string {
	if (state.chunks === 0) {
		return state.building ? 'Indexing…' : 'Not indexed';
	}
	if (state.building && state.model && state.embedded < state.chunks) {
		return `Indexing ${Math.floor(state.embedded / state.chunks * 100)}%`;
	}
	return state.rung === 'hybrid' ? `${state.files} files` : `${state.files} files, words only`;
}

function tooltip(state: IndexState): string {
	if (!state.available) {
		return 'Nothing to index.';
	}
	if (state.chunks === 0) {
		return state.building ? 'Reading the workspace.' : 'The workspace has not been indexed yet.';
	}
	const lines = [`${state.chunks} passages from ${state.files} files.`];
	if (state.rung === 'hybrid') {
		lines.push(state.embedded < state.chunks
			? `Searched by words, and by meaning for the ${state.embedded} read so far (${state.model}).`
			: `Searched by words and by meaning (${state.model}).`);
	} else {
		lines.push(state.note ?? 'Searched by words alone.');
	}
	if (state.stale) {
		lines.push('Too much has changed to keep up with; rebuild to catch up.');
	}
	return lines.join('\n');
}
