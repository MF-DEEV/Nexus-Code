/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Nexus Code — dependency graph webview host: runs the analyzer, streams the graph to
// the webview, and keeps graph <-> editor navigation in sync both ways.

import * as vscode from 'vscode';
import { DependencyAnalyzer } from './analyzers/dependencyAnalyzer';
import { ErrorPath } from './debugErrorTracker';
import { DependencyGraph } from './pure/graph';
import { GraphFilter, ResolvedFilter, resolveFilter } from './pure/graphQuery';

type WebviewRequest =
	| { type: 'ready' }
	| { type: 'refresh' }
	| { type: 'open'; id: string }
	| { type: 'clearErrors' }
	| { type: 'clearFilter' };

/** A crash frame mapped onto the graph: node id (present in the current graph) + source line. */
interface ErrorPathFrame {
	readonly id: string;
	readonly line: number;
}

/** How long to wait for a freshly revealed webview view to resolve before giving up. */
const VIEW_RESOLVE_TIMEOUT_MS = 5000;

function delay(milliseconds: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, milliseconds));
}

export class GraphViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {

	static readonly viewType = 'nexusGraph.view';

	private view: vscode.WebviewView | undefined;
	private analysisCts: vscode.CancellationTokenSource | undefined;
	private refreshTimer: ReturnType<typeof setTimeout> | undefined;
	private knownNodeIds = new Set<string>();
	private lastGraph: DependencyGraph | undefined;
	private activeFilter: GraphFilter | undefined;
	private visibilitySub: vscode.Disposable | undefined;
	private lastErrorPath: { message: string; frames: ErrorPathFrame[] } | undefined;
	private signalViewResolved: (() => void) | undefined;
	private readonly viewResolved = new Promise<void>(resolve => { this.signalViewResolved = resolve; });
	private readonly onDidChangeGraphEmitter = new vscode.EventEmitter<void>();
	readonly onDidChangeGraph = this.onDidChangeGraphEmitter.event;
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
		this.onDidChangeGraphEmitter.dispose();
		for (const disposable of this.disposables) {
			disposable.dispose();
		}
	}

	resolveWebviewView(webviewView: vscode.WebviewView): void {
		this.view = webviewView;
		this.signalViewResolved?.();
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

	/**
	 * The current graph, analysing it if necessary. Deliberately independent of the webview:
	 * anything asking for graph data while the Explorer tab is selected would otherwise get
	 * nothing at all.
	 */
	async ensureGraph(options?: { refresh?: boolean }): Promise<DependencyGraph> {
		if (this.lastGraph && !options?.refresh) {
			return this.lastGraph;
		}
		this.analysisCts?.cancel();
		this.analysisCts = new vscode.CancellationTokenSource();
		const graph = await this.analyzer.analyze(this.analysisCts.token);
		this.lastGraph = graph;
		this.knownNodeIds = new Set(graph.nodes.map(node => node.id));
		this.onDidChangeGraphEmitter.fire();
		return graph;
	}

	async refresh(): Promise<void> {
		this.post({ type: 'busy' });
		try {
			const graph = await this.ensureGraph({ refresh: true });
			this.post({ type: 'graph', ...graph, activeId: this.activeEditorNodeId() });
			// The filter names terms, not ids, so it is re-resolved against the new graph
			// rather than replayed — files that appeared since now match too. No reveal here:
			// re-analysis happens on every save and must not steal the side bar.
			if (this.activeFilter) {
				await this.applyFilter(this.activeFilter);
			}
		} catch (error) {
			this.post({ type: 'error', message: error instanceof Error ? error.message : String(error) });
		}
	}

	/**
	 * Dims everything outside the filter. Returns what was refused, if anything.
	 * `reveal` brings the graph on screen — without it a filter typed while the file tree is
	 * showing would post into a view that does not exist yet and appear to do nothing.
	 */
	async applyFilter(filter: GraphFilter, options?: { reveal?: boolean }): Promise<ResolvedFilter> {
		const graph = await this.ensureGraph();
		const resolved = resolveFilter(graph, filter);
		if (resolved.refused) {
			return resolved;
		}
		this.activeFilter = filter;
		if (options?.reveal) {
			await this.reveal();
		}
		this.post({ type: 'filter', ids: [...resolved.ids], label: resolved.label });
		return resolved;
	}

	clearFilter(): void {
		this.activeFilter = undefined;
		this.post({ type: 'clearFilter' });
	}

	/**
	 * Brings the graph on screen and waits for its webview. Revealing a never-opened view
	 * resolves the webview asynchronously, so posting straight afterwards would go nowhere.
	 */
	async reveal(): Promise<boolean> {
		try {
			await vscode.commands.executeCommand(`${GraphViewProvider.viewType}.focus`);
		} catch {
			// view container not available (e.g. no workspace) — nothing to reveal
		}
		if (!this.view) {
			await Promise.race([this.viewResolved, delay(VIEW_RESOLVE_TIMEOUT_MS)]);
		}
		return this.view !== undefined;
	}

	async revealNode(id: string): Promise<void> {
		await this.reveal();
		this.post({ type: 'focus', id });
	}

	private async onMessage(message: WebviewRequest): Promise<void> {
		switch (message.type) {
			case 'ready':
				await this.refresh();
				if (this.lastErrorPath) {
					this.post({ type: 'errorPath', ...this.lastErrorPath });
				}
				break;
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
			case 'clearErrors':
				this.clearErrorPath();
				break;
			case 'clearFilter':
				this.clearFilter();
				break;
		}
	}

	/**
	 * Lights up the crash path in red on the graph: reveals the view, ensures the graph is
	 * built, maps each stack frame to a node and posts the ordered path to the webview.
	 */
	async showErrorPath(error: ErrorPath): Promise<void> {
		// Reveal the graph so the red path is actually visible when the app crashes.
		if (!await this.reveal()) {
			return;
		}
		if (this.knownNodeIds.size === 0) {
			await this.refresh();
		}

		const frames: ErrorPathFrame[] = [];
		let previousId: string | undefined;
		for (const frame of error.frames) {
			if (!frame.path) {
				continue; // framework / anonymous frame — not a workspace file
			}
			const nodeId = this.toNodeId(vscode.Uri.file(frame.path));
			if (!nodeId || !this.knownNodeIds.has(nodeId) || nodeId === previousId) {
				continue; // outside the workspace, not in the graph, or a duplicate of the frame above
			}
			frames.push({ id: nodeId, line: frame.line });
			previousId = nodeId;
		}

		if (frames.length === 0) {
			return; // crash happened entirely outside the analyzed workspace — nothing to highlight
		}
		this.lastErrorPath = { message: error.message, frames };
		this.post({ type: 'errorPath', ...this.lastErrorPath });
	}

	/** Clears any crash-path highlight from the graph. */
	clearErrorPath(): void {
		this.lastErrorPath = undefined;
		this.post({ type: 'clearErrors' });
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
	<div id="errorBanner" class="hidden">
		<span id="errorIcon">&#x26A0;</span>
		<span id="errorText"></span>
		<button id="errorDismiss" title="Clear crash highlight">&#x2715;</button>
	</div>
	<div id="filterBanner" class="hidden">
		<span id="filterText"></span>
		<span id="filterCount"></span>
		<button id="filterDismiss" title="Clear filter">&#x2715;</button>
	</div>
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
