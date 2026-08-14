/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Nexus Code ??? Nexus AI extension entry point.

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
	const chatView = new ChatViewProvider(context.extensionUri, provider);

	context.subscriptions.push(
		vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, chatView, {
			webviewOptions: { retainContextWhenHidden: true },
		}),
		vscode.commands.registerCommand('nexusAi.refreshModels', () => chatView.refreshModels()),
		vscode.commands.registerCommand('nexusAi.filterGraph', () => filterGraphFromDescription(provider)),
		vscode.commands.registerCommand('nexusAi.mapFileIntoNodes', () => mapFileIntoNodes(provider, () => resolveModel(provider))),
		vscode.commands.registerCommand('nexusAi.changeFunction', (target?: ChangeTarget) => changeFunction(provider, () => resolveModel(provider), target)),
	);
}

export function deactivate(): void { }


