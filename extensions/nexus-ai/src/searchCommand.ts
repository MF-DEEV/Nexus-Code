/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Searching the workspace without asking anybody a question about it.
//
// The panel is the reason this index exists, but it is not the only use of it, and this one is worth
// having on its own: a list of passages that answer a sentence, opening at the line. It is also the
// surface an end-to-end test can drive, which the panel - a webview inside a sidebar - is not.
//
// Deliberately not a live filter over keystrokes. Every search embeds the question, which means a
// round trip to a model, and a quick pick that fired one of those per character would spend its
// time cancelling itself. The question is asked once, on Enter.

import * as vscode from 'vscode';
import { citationOf } from './pure/index/retrieval';
import { RepoIndex } from './repoIndex';

export async function searchCodebase(index: RepoIndex): Promise<void> {
	const question = await vscode.window.showInputBox({
		title: 'Search the Codebase',
		prompt: 'Describe what you are looking for, in your own words',
		placeHolder: 'where is the inline completion debounce handled',
	});
	if (!question?.trim()) {
		return;
	}

	const found = await vscode.window.withProgress(
		{ location: vscode.ProgressLocation.Window, title: 'Searching the codebase' },
		() => index.search(question, vscode.workspace.getConfiguration('nexusAi').get<number>('index.hits', 8)),
	);

	if (found.hits.length === 0) {
		const state = index.state();
		vscode.window.showInformationMessage(state.chunks === 0
			? 'The workspace has not been indexed yet.'
			: 'Nothing in the workspace matched that.');
		return;
	}

	type Row = vscode.QuickPickItem & { readonly at: number };
	const rows: Row[] = found.hits.map((hit, at) => ({
		label: hit.symbol || hit.path.split('/').pop() || hit.path,
		description: citationOf(hit),
		at,
	}));

	const picked = await vscode.window.showQuickPick(rows, {
		// Said rather than implied: eight passages found by wording alone is a different answer from
		// eight found by meaning, and the reader can only rephrase if they know which one they got.
		title: found.rung === 'hybrid' ? 'Found by words and meaning' : 'Found by words alone',
		placeHolder: found.literal ? question : `${question} — nothing matched literally; nearest by meaning`,
		matchOnDescription: true,
	});
	if (!picked) {
		return;
	}

	const hit = found.hits[picked.at];
	const uri = (await vscode.workspace.findFiles(hit.path, undefined, 1))[0];
	if (!uri) {
		vscode.window.showWarningMessage(`${hit.path} is no longer in the workspace.`);
		return;
	}
	const document = await vscode.workspace.openTextDocument(uri);
	const line = Math.min(Math.max(0, hit.startLine - 1), Math.max(0, document.lineCount - 1));
	await vscode.window.showTextDocument(document, {
		selection: new vscode.Range(line, 0, line, document.lineAt(line).text.length),
	});
}
