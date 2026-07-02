/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Nexus Code — Nexus Graph extension entry point.

import * as vscode from 'vscode';
import { ImportScanAnalyzer } from './analyzers/importScanAnalyzer';
import { GraphViewProvider } from './graphViewProvider';

export function activate(context: vscode.ExtensionContext): void {
	const graphView = new GraphViewProvider(context.extensionUri, new ImportScanAnalyzer());

	context.subscriptions.push(
		graphView,
		vscode.window.registerWebviewViewProvider(GraphViewProvider.viewType, graphView, {
			webviewOptions: { retainContextWhenHidden: true },
		}),
		vscode.commands.registerCommand('nexusGraph.refresh', () => graphView.refresh()),
		vscode.commands.registerCommand('nexusGraph.toggle', async () => {
			// Toggle between the classic file explorer and the architecture graph.
			if (graphView.isVisible) {
				await vscode.commands.executeCommand('workbench.view.explorer');
			} else {
				await vscode.commands.executeCommand('nexusGraph.view.focus');
			}
		}),
	);
}

export function deactivate(): void { }
