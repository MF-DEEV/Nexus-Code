/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Nexus Code — Nexus Graph extension entry point.

import * as vscode from 'vscode';
import { ImportScanAnalyzer } from './analyzers/importScanAnalyzer';
import { GraphViewProvider } from './graphViewProvider';
import { registerDebugErrorTracker } from './debugErrorTracker';
import { NexusGraphApi, NexusGraphExports } from './api/nexusGraph';
import { GraphFilter, parseLiteralQuery } from './pure/graphQuery';

const REFUSAL_MESSAGES: Record<string, string> = {
	'no-terms': 'Nothing to filter by.',
	'no-matches': 'No files match that filter.',
	'over-match': 'That filter keeps almost the whole graph — narrow it down.',
};

export function activate(context: vscode.ExtensionContext): NexusGraphExports {
	const analyzer = new ImportScanAnalyzer();
	const graphView = new GraphViewProvider(context.extensionUri, analyzer, context.workspaceState);

	context.subscriptions.push(
		analyzer,
		graphView,
		vscode.window.registerWebviewViewProvider(GraphViewProvider.viewType, graphView, {
			webviewOptions: { retainContextWhenHidden: true },
		}),
		vscode.commands.registerCommand('nexusGraph.refresh', () => graphView.refresh({ full: true })),
		vscode.commands.registerCommand('nexusGraph.openInEditor', () => graphView.openInEditor()),
		vscode.commands.registerCommand('nexusGraph.clearErrors', () => graphView.clearErrorPath()),
		vscode.commands.registerCommand('nexusGraph.filter', () => promptForFilter(graphView)),
		vscode.commands.registerCommand('nexusGraph.clearFilter', () => graphView.clearFilter()),
		// Visual Debugging: paint the crash path in red whenever a debug session throws.
		registerDebugErrorTracker((_session, error) => {
			if (vscode.workspace.getConfiguration('nexusGraph').get<boolean>('highlightExceptions', true)) {
				void graphView.showErrorPath(error);
			}
		}),
		// Clear the highlight once the failed session is gone.
		vscode.debug.onDidTerminateDebugSession(() => graphView.clearErrorPath()),
	);

	const api: NexusGraphApi = {
		apiVersion: 1,
		getGraph: options => graphView.ensureGraph(options),
		applyFilter: async filter => {
			const resolved = await graphView.applyFilter(filter as GraphFilter, { reveal: true });
			return { matched: resolved.ids.size, refused: resolved.refused };
		},
		clearFilter: async () => graphView.clearFilter(),
		revealNode: id => graphView.revealNode(id),
		nodeIdOf: uri => graphView.nodeIdOf(uri),
		onDidChangeGraph: graphView.onDidChangeGraph,
	};

	return {
		getAPI(version) {
			if (version !== 1) {
				throw new Error(`Nexus Graph has no API version ${version}.`);
			}
			return api;
		},
	};
}

async function promptForFilter(graphView: GraphViewProvider): Promise<void> {
	const text = await vscode.window.showInputBox({
		title: 'Filter Dependency Graph',
		prompt: 'auth   -test   folder:src   +2 (both directions)   >2 (dependencies)   <2 (dependents)',
		placeHolder: 'Terms to keep, prefixed with - to exclude',
	});
	if (text === undefined) {
		return;
	}
	if (text.trim() === '') {
		graphView.clearFilter();
		return;
	}

	const filter = parseLiteralQuery(text);
	if (!filter) {
		void vscode.window.showWarningMessage('That filter has no terms to match on.');
		return;
	}

	// Reveal before filtering: the first analysis of a large workspace takes a while, and the
	// webview already shows a progress state. Filtering first would leave the command looking dead.
	const resolved = await vscode.window.withProgress(
		{ location: { viewId: GraphViewProvider.viewType }, title: 'Filtering' },
		async () => {
			await graphView.reveal();
			return graphView.applyFilter(filter);
		},
	);

	if (resolved.refused) {
		void vscode.window.showWarningMessage(REFUSAL_MESSAGES[resolved.refused] ?? 'That filter cannot be applied.');
	}
}

export function deactivate(): void { }
