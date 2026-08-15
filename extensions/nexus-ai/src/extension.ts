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
import { ModelCatalog } from './modelCatalog';
import { ModelInstaller } from './modelInstaller';
import { ModelLibrary } from './modelLibrary';
import { OllamaProvider } from './providers/ollamaProvider';

export function activate(context: vscode.ExtensionContext): void {
	const provider = new OllamaProvider(
		() => vscode.workspace.getConfiguration('nexusAi').get<string>('ollama.baseUrl', 'http://localhost:11434'),
		fetch,
	);
	const installer = new ModelInstaller(provider);
	const catalog = new ModelCatalog(
		context.globalState,
		() => vscode.workspace.getConfiguration('nexusAi').get<boolean>('models.browseOnline', true),
	);
	const chatView = new ChatViewProvider(context, provider, installer, () => catalog.popular(4));
	const library = new ModelLibrary(catalog, installer, provider, {
		get chosen() { return chatView.chosenModel; },
		choose: model => chatView.chooseModel(model),
		refresh: () => chatView.refreshModels(),
	});
	const inline = chatView.inlineReview;

	context.subscriptions.push(
		installer,
		...library.register(),
		// How the editor says a change was accepted or rejected in the file, so the card in the
		// panel stops offering something that has already been decided.
		vscode.commands.registerCommand('nexusAi.inlineEditSettled', (uri: string, applied: boolean) => inline.settledInEditor(uri, applied)),
		// Deliberately not retainContextWhenHidden: the panel is rebuilt from the extension's own
		// transcript when it comes back, which costs no memory while it is away and, unlike a
		// retained view, does not lose an answer that arrived while it was hidden.
		vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, chatView),
		vscode.commands.registerCommand('nexusAi.refreshModels', () => chatView.refreshModels()),
		vscode.commands.registerCommand('nexusAi.newChat', () => chatView.newChat()),
		vscode.commands.registerCommand('nexusAi.showHistory', () => chatView.toggleHistory()),
		vscode.commands.registerCommand('nexusAi.filterGraph', () => filterGraphFromDescription(provider)),
		vscode.commands.registerCommand('nexusAi.mapFileIntoNodes', () => mapFileIntoNodes(provider, () => resolveModel(provider))),
		vscode.commands.registerCommand('nexusAi.changeFunction', (target?: ChangeTarget) => changeFunction(provider, () => resolveModel(provider), target)),
	);
}

export function deactivate(): void { }


