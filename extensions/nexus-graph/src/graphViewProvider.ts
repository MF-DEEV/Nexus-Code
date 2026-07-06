/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Nexus Code — dependency graph webview host: runs the analyzer, streams the graph to
// the webview, and keeps graph <-> editor navigation in sync both ways.

import * as vscode from 'vscode';
import { DependencyAnalyzer } from './analyzers/dependencyAnalyzer';

type WebviewRequest =
	| { type: 'ready' }
	| { type: 'refresh' }
	| { type: 'open'; id: string };

export class GraphViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {

	static readonly viewType = 'nexusGraph.view';

	private view: vscode.WebviewView | undefined;
	private analysisCts: vscode.CancellationTokenSource | undefined;
	private refreshTimer: ReturnType<typeof setTimeout> | undefined;
	private knownNodeIds = new Set<string>();
	private visibilitySub: vscode.Disposable | undefined;
	private readonly disposables: vscode.Disposable[] = [];

	constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly analyzer: DependencyAnalyzer,
	) {
		this.disposables.push(
			vscode.window.onDidChangeActiveTextEditor(editor => this.onActiveEditorChanged(editor)),
			vscode.workspace.onDidSaveTextDocument(document => this.onDocumentSaved(document)),
		);
	}

	dispose(): void {
		this.analysisCts?.cancel();
		if (this.refreshTimer !== undefined) {
			clearTimeout(this.refreshTimer);
		}
		this.visibilitySub?.dispose();
		for (const disposable of this.disposables) {
			disposable.dispose();
		}
	}

	resolveWebviewView(webviewView: vscode.WebviewView): void {
		this.view = webviewView;
		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')],
		};
		webviewView.webview.html = this.renderHtml(webviewView.webview);
		webviewView.webview.onDidReceiveMessage((message: WebviewRequest) => this.onMessage(message));
		this.visibilitySub?.dispose();
		this.visibilitySub = webviewView.onDidChangeVisibility(() => {
			if (webviewView.visible) {
				this.focusActiveEditorNode();
			}
		});
	}

	async refresh(): Promise<void> {
		if (!this.view) {
			return;
		}
		this.analysisCts?.cancel();
		this.analysisCts = new vscode.CancellationTokenSource();
		this.post({ type: 'busy' });
		try {
			const graph = await this.analyzer.analyze(this.analysisCts.token);
			this.knownNodeIds = new Set(graph.nodes.map(node => node.id));
			this.post({ type: 'graph', ...graph, activeId: this.activeEditorNodeId() });
		} catch (error) {
			this.post({ type: 'error', message: error instanceof Error ? error.message : String(error) });
		}
	}

	private async onMessage(message: WebviewRequest): Promise<void> {
		switch (message.type) {
			case 'ready':
			case 'refresh':
				await this.refresh();
				break;
			case 'open': {
				const workspaceRoot = vscode.workspace.workspaceFolders?.[0];
				if (workspaceRoot) {
					const uri = vscode.Uri.joinPath(workspaceRoot.uri, ...message.id.split('/'));
					try {
						await vscode.window.showTextDocument(uri, { preserveFocus: false });
					} catch {
						// file disappeared since the last scan — refresh the stale graph
						await this.refresh();
					}
				}
				break;
			}
		}
	}

	private onActiveEditorChanged(editor: vscode.TextEditor | undefined): void {
		if (!editor || !this.view?.visible) {
			return;
		}
		const nodeId = this.toNodeId(editor.document.uri);
		if (nodeId && this.knownNodeIds.has(nodeId)) {
			this.post({ type: 'focus', id: nodeId });
		}
	}

	private focusActiveEditorNode(): void {
		const nodeId = this.activeEditorNodeId();
		if (nodeId) {
			this.post({ type: 'focus', id: nodeId });
		}
	}

	private onDocumentSaved(document: vscode.TextDocument): void {
		if (!this.view?.visible || !/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(document.uri.path)) {
			return;
		}
		if (this.refreshTimer !== undefined) {
			clearTimeout(this.refreshTimer);
		}
		this.refreshTimer = setTimeout(() => this.refresh(), 1000);
	}

	private activeEditorNodeId(): string | undefined {
		const editor = vscode.window.activeTextEditor;
		if (!editor) {
			return undefined;
		}
		const nodeId = this.toNodeId(editor.document.uri);
		return nodeId && this.knownNodeIds.has(nodeId) ? nodeId : undefined;
	}

	private toNodeId(uri: vscode.Uri): string | undefined {
		if (uri.scheme !== 'file') {
			return undefined;
		}
		const relPath = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/');
		return relPath === uri.path ? undefined : relPath; // asRelativePath returns input when outside workspace
	}

	private post(message: unknown): void {
		this.view?.webview.postMessage(message);
	}

	private renderHtml(webview: vscode.Webview): string {
		const cytoscapeUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'cytoscape.min.js'));
		const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'graph.js'));
		const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'graph.css'));
		const nonce = generateNonce();
		return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<link href="${styleUri}" rel="stylesheet">
	<title>Dependency Graph</title>
</head>
<body>
	<div id="status">Analyzing workspace…</div>
	<div id="warning" class="hidden"></div>
	<div id="toolbar" class="hidden">
		<span id="counts"></span>
		<button id="fit" title="Fit graph to view">Fit</button>
		<button id="refresh" title="Re-analyze workspace">&#x21bb;</button>
	</div>
	<div id="graph"></div>
	<script nonce="${nonce}" src="${cytoscapeUri}"></script>
	<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
	}
}

function generateNonce(): string {
	const characters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
	let nonce = '';
	for (let i = 0; i < 32; i++) {
		nonce += characters.charAt(Math.floor(Math.random() * characters.length));
	}
	return nonce;
}
