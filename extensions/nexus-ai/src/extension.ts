/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Nexus Code - Nexus AI extension entry point.

import * as vscode from 'vscode';
import { ChatViewProvider } from './chatViewProvider';
import { filterGraphFromDescription, resolveModel } from './filterCommand';
import { ChangeTarget, changeFunction } from './changeFunctionCommand';
import { mapFileIntoNodes } from './mapFileCommand';
import { OllamaProvider } from './providers/ollamaProvider';

export function activate(context: vscode.ExtensionContext): void {
	const provider = new OllamaProvider(
		() => vscode.workspace.getConfiguration('nexusAi').get<string>('ollama.baseUrl', 'http://localhost:11434'),
		fetch,
	);
	const chatView = new ChatViewProvider(context, provider);
	const inline = chatView.inlineReview;

	context.subscriptions.push(
		// A proposal is shown in the file it would change, with Apply and Discard above it: a card
		// in a side panel says what a model wants to do, not what it looks like where it lands.
		vscode.languages.registerCodeLensProvider({ scheme: 'file' }, inline),
		vscode.commands.registerCommand('nexusAi.applyInline', (id: string) => inline.apply(id)),
		vscode.commands.registerCommand('nexusAi.discardInline', (id: string) => inline.discard(id)),
		vscode.window.onDidChangeVisibleTextEditors(() => inline.paint()),
		vscode.workspace.onDidChangeTextDocument(event => {
			if (vscode.window.visibleTextEditors.some(editor => editor.document === event.document)) {
				inline.paint();
			}
		}),
		// Deliberately not retainContextWhenHidden: the panel is rebuilt from the extension's own
		// transcript when it comes back, which costs no memory while it is away and, unlike a
		// retained view, does not lose an answer that arrived while it was hidden.
		vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, chatView),
		vscode.commands.registerCommand('nexusAi.refreshModels', () => chatView.refreshModels()),
		vscode.commands.registerCommand('nexusAi.newChat', () => chatView.newChat()),
		vscode.commands.registerCommand('nexusAi.filterGraph', () => filterGraphFromDescription(provider)),
		vscode.commands.registerCommand('nexusAi.mapFileIntoNodes', () => mapFileIntoNodes(provider, () => resolveModel(provider))),
		vscode.commands.registerCommand('nexusAi.changeFunction', (target?: ChangeTarget) => changeFunction(provider, () => resolveModel(provider), target)),
	);
}

export function deactivate(): void { }


