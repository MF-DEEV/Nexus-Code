/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Nexus Code — Nexus Graph extension entry point.

import * as vscode from 'vscode';
import { ImportScanAnalyzer } from './analyzers/importScanAnalyzer';
import { GraphViewProvider } from './graphViewProvider';
import { registerDebugErrorTracker } from './debugErrorTracker';

export function activate(context: vscode.ExtensionContext): void {
	const graphView = new GraphViewProvider(context.extensionUri, new ImportScanAnalyzer());

	context.subscriptions.push(
		graphView,
		vscode.window.registerWebviewViewProvider(GraphViewProvider.viewType, graphView, {
			webviewOptions: { retainContextWhenHidden: true },
		}),
		vscode.commands.registerCommand('nexusGraph.refresh', () => graphView.refresh()),
		vscode.commands.registerCommand('nexusGraph.clearErrors', () => graphView.clearErrorPath()),
		// Visual Debugging: paint the crash path in red whenever a debug session throws.
		registerDebugErrorTracker((_session, error) => {
			if (vscode.workspace.getConfiguration('nexusGraph').get<boolean>('highlightExceptions', true)) {
				void graphView.showErrorPath(error);
			}
		}),
		// Clear the highlight once the failed session is gone.
		vscode.debug.onDidTerminateDebugSession(() => graphView.clearErrorPath()),
	);
}

export function deactivate(): void { }
