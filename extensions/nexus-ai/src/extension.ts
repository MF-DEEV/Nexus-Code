/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Nexus Code - Nexus AI extension entry point.

import * as vscode from 'vscode';
import { ChatViewProvider } from './chatViewProvider';
import { CloudConnections } from './cloudConnections';
import { filterGraphFromDescription, resolveModel } from './filterCommand';
import { ChangeTarget, changeFunction } from './changeFunctionCommand';
import { mapFileIntoNodes } from './mapFileCommand';
import { ModelCatalog } from './modelCatalog';
import { ModelInstaller } from './modelInstaller';
import { ModelLibrary } from './modelLibrary';
import { ModelRouter } from './providers/modelRouter';
import { OllamaProvider } from './providers/ollamaProvider';

export function activate(context: vscode.ExtensionContext): void {
	// The local backend, and the only one that exists until somebody connects another by hand.
	const local = new OllamaProvider(
		() => vscode.workspace.getConfiguration('nexusAi').get<string>('ollama.baseUrl', 'http://localhost:11434'),
		fetch,
	);
	const connections = new CloudConnections(context);
	// What the rest of the extension talks to. It routes on the model's name and nothing else, so
	// every caller goes on asking one provider about one model exactly as it did before.
	const provider = new ModelRouter(local, connections);
	// Installing is downloading, and only the local backend downloads anything.
	const installer = new ModelInstaller(local);
	const catalog = new ModelCatalog(
		context.globalState,
		() => vscode.workspace.getConfiguration('nexusAi').get<boolean>('models.browseOnline', true),
	);
	const chatView = new ChatViewProvider(context, provider, installer, () => catalog.popular(4));
	const library = new ModelLibrary(catalog, installer, local, connections, {
		get chosen() { return chatView.chosenModel; },
		choose: model => chatView.chooseModel(model),
		refresh: () => chatView.refreshModels(),
	});
	const inline = chatView.inlineReview;

	// What was connected last time, put back. Not awaited: activation must not wait on a keychain,
	// and `onChanged` redraws whatever is on screen once it has.
	void connections.restore();

	context.subscriptions.push(
		installer,
		connections,
		{ dispose: () => chatView.disposeAgent() },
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


