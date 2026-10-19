/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { DependencyAnalyzer } from './analyzers/dependencyAnalyzer';
import { ErrorPath } from './debugErrorTracker';
import { entryFileOf } from './pure/buildGraph';
import { DependencyGraph } from './pure/graph';
import { GraphFilter, ResolvedFilter, resolveFilter } from './pure/graphQuery';
import { buildViewModel, clampFocusDepth, DEFAULT_MAX_DRAWN_NODES, clampGroupDepth, clearPlaces, describeNode, MAX_FOCUS_DEPTH, PlacedNodes, placesKey, readPlaces, suggestGroupDepth, ViewMode, ViewRequest, writePlace } from './pure/view';
import { PullEdge, pullWeights } from './pure/physics';

type WebviewRequest =
	| { type: 'ready' }
	| { type: 'refresh' }
	| { type: 'open'; id: string }
	| { type: 'describe'; id: string }
	| { type: 'clearErrors' }
	| { type: 'clearFilter' }
	| { type: 'moveNode'; id: string; x: number; y: number }
	| { type: 'moveNodes'; moved: { id: string; x: number; y: number }[] }
	| { type: 'pull'; id: string }
	| { type: 'rearrange' }
	| {
		type: 'view';
		mode: ViewMode;
		groupDepth: number;
		focusDepth: number;
		showDetached: boolean;
		follow: boolean;
		scope?: string;
		surfaceWidth?: number;
	};

interface ErrorPathFrame {
	readonly id: string;
	readonly line: number;
}

interface ViewState {
	mode: ViewMode;
	groupDepth: number;
	groupDepthAuto: boolean;
	focusDepth: number;
	showDetached: boolean;
	follow: boolean;
	scope?: string;
	surfaceWidth?: number;
}

const VIEW_STATE_KEY = 'nexusGraph.viewState';
const PLACES_KEY = 'nexusGraph.places';
const VIEW_RESOLVE_TIMEOUT_MS = 5000;
const REFRESH_DELAY_MS = 1000;

const DEFAULT_VIEW_STATE: ViewState = {
	mode: 'files',
	groupDepth: 1,
	groupDepthAuto: true,
	focusDepth: 2,
	showDetached: false,
	follow: false,
};

function delay(milliseconds: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, milliseconds));
}

export class GraphViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {

	static readonly viewType = 'nexusGraph.view';

	private view: vscode.WebviewView | undefined;
	private panel: vscode.WebviewPanel | undefined;
	private analysisCts: vscode.CancellationTokenSource | undefined;
	/** The newest analysis asked for, which an older, cancelled one waits on. */
	private latestAnalysis: Promise<DependencyGraph> | undefined;
	private refreshTimer: ReturnType<typeof setTimeout> | undefined;
	private knownNodeIds = new Set<string>();
	/** The workspace changed since `lastGraph` was made. */
	private stale = false;
	private lastGraph: DependencyGraph | undefined;
	private lastEdges: readonly PullEdge[] = [];
	/** Where moved positions of the drawing on screen are kept: its own view, which overflow may have changed. */
	private drawnPlacesKey: string | undefined;
	private activeFilter: GraphFilter | undefined;
	private visibilitySub: vscode.Disposable | undefined;
	private lastErrorPath: { message: string; frames: ErrorPathFrame[] } | undefined;
	private state: ViewState;
	private signalViewResolved: (() => void) | undefined;
	private readonly viewResolved = new Promise<void>(resolve => { this.signalViewResolved = resolve; });
	private readonly onDidChangeGraphEmitter = new vscode.EventEmitter<void>();
	readonly onDidChangeGraph = this.onDidChangeGraphEmitter.event;
	private readonly disposables: vscode.Disposable[] = [];

	constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly analyzer: DependencyAnalyzer,
		private readonly memento: vscode.Memento,
	) {
		this.state = { ...DEFAULT_VIEW_STATE, ...memento.get<Partial<ViewState>>(VIEW_STATE_KEY, {}) };
		// The panel opens on files every time: Modules is a step out from them, not where a remembered
		// switch from an earlier session should leave the reader.
		this.state.mode = DEFAULT_VIEW_STATE.mode;
		this.state.groupDepth = clampGroupDepth(this.state.groupDepth);
		this.state.focusDepth = Math.max(1, clampFocusDepth(this.state.focusDepth) || DEFAULT_VIEW_STATE.focusDepth);
		this.disposables.push(
			vscode.window.onDidChangeActiveTextEditor(() => this.onActiveEditorChanged()),
			analyzer.onDidInvalidate(() => this.onInvalidated()),
			vscode.workspace.onDidChangeConfiguration(event => {
				if (event.affectsConfiguration('nexusGraph.maxDrawnNodes') && this.lastGraph && this.hasLiveSurface()) {
					void this.postModel();
				}
			}),
		);
	}

	dispose(): void {
		this.analysisCts?.cancel();
		if (this.refreshTimer !== undefined) {
			clearTimeout(this.refreshTimer);
		}
		this.visibilitySub?.dispose();
		this.panel?.dispose();
		this.onDidChangeGraphEmitter.dispose();
		for (const disposable of this.disposables) {
			disposable.dispose();
		}
	}

	resolveWebviewView(webviewView: vscode.WebviewView): void {
		this.view = webviewView;
		this.signalViewResolved?.();
		this.attach(webviewView.webview);
		this.visibilitySub?.dispose();
		this.visibilitySub = webviewView.onDidChangeVisibility(() => {
			if (webviewView.visible) {
				if (this.stale) {
					this.scheduleRefresh();
				}
				this.focusActiveEditorNode();
			}
		});
	}

	async openInEditor(): Promise<void> {
		if (this.panel) {
			this.panel.reveal(this.panel.viewColumn ?? vscode.ViewColumn.Active);
			return;
		}
		const panel = vscode.window.createWebviewPanel(
			'nexusGraph.panel',
			'Architecture',
			vscode.ViewColumn.Active,
			{ enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')] },
		);
		panel.onDidDispose(() => { this.panel = undefined; });
		panel.onDidChangeViewState(() => {
			if (panel.visible && this.stale) {
				this.scheduleRefresh(); // changed on disk while another tab was in front of it
			}
		});
		this.panel = panel;
		this.attach(panel.webview);
	}

	private attach(webview: vscode.Webview): void {
		webview.options = {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')],
		};
		webview.html = this.renderHtml(webview);
		webview.onDidReceiveMessage((message: WebviewRequest) => this.onMessage(message));
	}

	/**
	 * The graph, analysed again when the workspace changed since the last one or when asked to.
	 * `full` finds every file again; otherwise only what the watcher reported is read.
	 */
	async ensureGraph(options?: { refresh?: boolean; full?: boolean }): Promise<DependencyGraph> {
		if (this.lastGraph && !this.stale && !options?.refresh && !options?.full) {
			return this.lastGraph;
		}
		this.analysisCts?.cancel();
		const cts = new vscode.CancellationTokenSource();
		this.analysisCts = cts;
		// Cleared before, not after: a change reported while this runs makes the result stale again.
		this.stale = false;
		const run = this.analyze(cts, options?.full === true);
		this.latestAnalysis = run;
		return run;
	}

	/**
	 * One analysis. One that a newer one cancelled stopped reading part way, so what it built is not
	 * the workspace: it hands back whatever the newest gives instead of drawing or publishing its own.
	 */
	private async analyze(cts: vscode.CancellationTokenSource, full: boolean): Promise<DependencyGraph> {
		let graph: DependencyGraph;
		try {
			graph = await this.analyzer.analyze(cts.token, { full });
		} catch (error) {
			this.stale = true; // nothing new was read, so whoever asks next tries again
			throw error;
		}
		if (cts.token.isCancellationRequested && this.latestAnalysis) {
			return this.latestAnalysis;
		}
		this.lastGraph = graph;
		this.knownNodeIds = new Set(graph.nodes.map(node => node.id));
		this.onDidChangeGraphEmitter.fire();
		return graph;
	}

	/** Analyses again and redraws. `full` is the Refresh button: every file is found and read again. */
	async refresh(options?: { full?: boolean }): Promise<void> {
		this.post({ type: 'busy' });
		try {
			await this.ensureGraph({ refresh: true, full: options?.full });
			this.postModel();
			if (this.activeFilter) {
				await this.applyFilter(this.activeFilter);
			}
		} catch (error) {
			this.post({ type: 'error', message: error instanceof Error ? error.message : String(error) });
		}
	}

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

	async reveal(): Promise<boolean> {
		if (this.panel) {
			this.panel.reveal(this.panel.viewColumn ?? vscode.ViewColumn.Active, true);
			return true;
		}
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

	private async postModel(): Promise<void> {
		const graph = await this.ensureGraph();
		if (this.state.groupDepthAuto) {
			this.state.groupDepth = suggestGroupDepth(graph);
		}
		const request: ViewRequest = {
			mode: this.state.mode,
			groupDepth: this.state.groupDepth,
			focusDepth: this.state.follow ? this.state.focusDepth : 0,
			focusId: this.state.follow ? this.activeEditorNodeId() : undefined,
			search: '',
			showDetached: this.state.showDetached,
			scope: this.state.scope,
			surfaceWidth: this.state.surfaceWidth,
			maxDrawn: vscode.workspace.getConfiguration('nexusGraph').get<number>('maxDrawnNodes', DEFAULT_MAX_DRAWN_NODES),
		};
		const model = buildViewModel(graph, request);
		// Keyed by what is drawn, not by what was asked for: a view of too many files is drawn as
		// folders, and folders' positions must not land among files'.
		this.drawnPlacesKey = placesKey(model);
		const places = readPlaces(this.memento.get<Record<string, PlacedNodes>>(PLACES_KEY), this.drawnPlacesKey);
		// Kept so a drag can be answered without laying the whole view out again for it.
		this.lastEdges = model.edges;
		this.post({ type: 'model', model, state: { ...this.state }, places });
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
				await this.refresh({ full: true });
				break;
			case 'view':
				this.state = {
					mode: message.mode === 'modules' ? 'modules' : 'files',
					groupDepth: clampGroupDepth(message.groupDepth),
					groupDepthAuto: this.state.groupDepthAuto && clampGroupDepth(message.groupDepth) === this.state.groupDepth,
					focusDepth: Math.max(1, Math.min(MAX_FOCUS_DEPTH, Math.floor(message.focusDepth) || DEFAULT_VIEW_STATE.focusDepth)),
					showDetached: Boolean(message.showDetached),
					follow: Boolean(message.follow),
					scope: message.scope,
					surfaceWidth: message.surfaceWidth,
				};
				void this.memento.update(VIEW_STATE_KEY, this.state);
				await this.postModel();
				break;
			case 'describe': {
				const graph = await this.ensureGraph();
				this.post({ type: 'details', description: describeNode(graph, message.id) });
				break;
			}
			case 'open': {
				const uri = this.uriOfNode(message.id);
				if (uri) {
					try {
						await vscode.window.showTextDocument(uri, { preserveFocus: false });
					} catch {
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
			case 'moveNode':
				await this.memento.update(PLACES_KEY, writePlace(this.memento.get<Record<string, PlacedNodes>>(PLACES_KEY), this.placesKey(), message.id, { x: message.x, y: message.y }));
				break;
			case 'moveNodes': {
				// One write, not one per node: a drag that pulls its neighbours settles a dozen of
				// them at once, and a write each would be a dozen round trips through storage.
				let stored = this.memento.get<Record<string, PlacedNodes>>(PLACES_KEY);
				for (const one of message.moved) {
					stored = writePlace(stored, this.placesKey(), one.id, { x: one.x, y: one.y });
				}
				await this.memento.update(PLACES_KEY, stored);
				break;
			}
			case 'pull':
				this.post({ type: 'pull', id: message.id, weights: pullWeights(this.lastEdges, message.id) });
				break;
			case 'rearrange':
				await this.memento.update(PLACES_KEY, clearPlaces(this.memento.get<Record<string, PlacedNodes>>(PLACES_KEY), this.placesKey()));
				await this.postModel();
				break;
		}
	}

	private placesKey(): string {
		return this.drawnPlacesKey ?? placesKey({ mode: this.state.mode, groupDepth: this.state.groupDepth, scope: this.state.scope });
	}

	async showErrorPath(error: ErrorPath): Promise<void> {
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
				continue;
			}
			const nodeId = this.toNodeId(vscode.Uri.file(frame.path));
			if (!nodeId || !this.knownNodeIds.has(nodeId) || nodeId === previousId) {
				continue;
			}
			frames.push({ id: nodeId, line: frame.line });
			previousId = nodeId;
		}

		if (frames.length === 0) {
			return;
		}
		this.lastErrorPath = { message: error.message, frames };
		this.post({ type: 'errorPath', ...this.lastErrorPath });
	}

	clearErrorPath(): void {
		this.lastErrorPath = undefined;
		this.post({ type: 'clearErrors' });
	}

	private onActiveEditorChanged(): void {
		if (!this.hasLiveSurface()) {
			return;
		}
		const nodeId = this.activeEditorNodeId();
		if (!nodeId) {
			return;
		}
		if (this.state.follow) {
			void this.postModel();
		} else {
			this.post({ type: 'focus', id: nodeId });
		}
	}

	private focusActiveEditorNode(): void {
		const nodeId = this.activeEditorNodeId();
		if (nodeId) {
			this.post({ type: 'focus', id: nodeId });
		}
	}

	/**
	 * Something on disk changed: a save, a file made or deleted, a checkout, an agent's write. The
	 * graph is marked stale for whoever asks next and redrawn now only if somebody is looking.
	 */
	private onInvalidated(): void {
		this.stale = true;
		if (this.hasLiveSurface()) {
			this.scheduleRefresh();
		}
	}

	private scheduleRefresh(): void {
		if (this.refreshTimer !== undefined) {
			clearTimeout(this.refreshTimer);
		}
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = undefined;
			void this.refresh();
		}, REFRESH_DELAY_MS);
	}

	private hasLiveSurface(): boolean {
		return Boolean(this.view?.visible || this.panel?.visible);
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
		return this.analyzer.nodeIdOf(uri);
	}

	/** The node a file is drawn as, when the graph has it. */
	nodeIdOf(uri: vscode.Uri): string | undefined {
		const nodeId = this.toNodeId(uri);
		return nodeId && this.knownNodeIds.has(nodeId) ? nodeId : undefined;
	}

	/** The file opening a node opens: the file itself, or the one that best stands for a package. */
	private uriOfNode(id: string): vscode.Uri | undefined {
		const node = this.lastGraph?.nodes.find(candidate => candidate.id === id);
		return this.analyzer.uriOf(node ? entryFileOf(node) : id);
	}

	private post(message: unknown): void {
		this.view?.webview.postMessage(message);
		this.panel?.webview.postMessage(message);
	}

	private renderHtml(webview: vscode.Webview): string {
		const cytoscapeUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'cytoscape.min.js'));
		const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'graph.js'));
		const chalkUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'chalk.js'));
		const physicsUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'graphPhysics.js'));
		const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'graph.css'));
		// Animate UI's values and helpers, the same files in every webview in the product.
		const motionStyleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'nexusMotion.css'));
		const motionScriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'nexusMotion.js'));
		const nonce = generateNonce();
		return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<link href="${motionStyleUri}" rel="stylesheet">
	<link href="${styleUri}" rel="stylesheet">
	<title>Architecture</title>
</head>
<body>
	<div id="app">
		<div id="chrome">
			<div class="search">
				<span class="glyph">${icon('M6.5 1a5.5 5.5 0 0 1 4.38 8.84l3.14 3.14-1.04 1.04-3.14-3.14A5.5 5.5 0 1 1 6.5 1Zm0 1.5a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z')}</span>
				<input id="search" type="search" placeholder="Search files…" aria-label="Search files in the graph" spellcheck="false">
				<span id="searchCount" aria-hidden="true"></span>
			</div>
			<div id="controls">
				<div class="segmented" role="tablist" aria-label="Level of detail">
					<button type="button" role="tab" data-mode="modules" aria-selected="false">Modules</button>
					<button type="button" role="tab" data-mode="files" aria-selected="true">Files</button>
				</div>
				<button type="button" id="scopeChip" class="chip hidden" title="Leave this folder">
					<span class="glyph">${icon('M10.5 2.5 6 7l4.5 4.5-1 1L4 7l5.5-5.5z')}</span>
					<span id="scopeName"></span>
				</button>
				<button type="button" id="focusChip" class="chip" aria-pressed="false" title="Follow the active editor and show only its neighbourhood">
					<span class="glyph">${icon('M8 1v2.06A5 5 0 0 0 3.06 8H1v1h2.06A5 5 0 0 0 8 13.94V16h1v-2.06A5 5 0 0 0 13.94 9H16V8h-2.06A5 5 0 0 0 9 3.06V1H8Zm.5 3.5a4 4 0 1 1 0 8 4 4 0 0 1 0-8Zm0 2.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z')}</span>
					<span class="wide-only">Focus</span>
				</button>
				<div id="depthStepper" class="chip stepper hidden">
					<button type="button" data-step="-1" aria-label="Show fewer hops">&#8722;</button>
					<span class="value" id="depthValue">2 hops</span>
					<button type="button" data-step="1" aria-label="Show more hops">+</button>
				</div>
				<div id="groupStepper" class="chip stepper hidden">
					<button type="button" data-group="-1" aria-label="Group by shallower folders">&#8722;</button>
					<span class="value" id="groupValue">depth 1</span>
					<button type="button" data-group="1" aria-label="Group by deeper folders">+</button>
				</div>
				<button type="button" id="cycleChip" class="chip warn hidden" title="Step through circular dependencies">
					<span class="glyph">${icon('M8 2a6 6 0 1 0 5.66 4H12.2A4.5 4.5 0 1 1 8 3.5V6l3.5-2.5L8 1v1Z')}</span>
					<span id="cycleCount"></span>
				</button>
				<button type="button" id="detachedChip" class="chip hidden" aria-pressed="false" title="Show files with no dependency either way">
					<span class="glyph">${icon('M8 1.5a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13Zm0 1.5a5 5 0 0 0-3.9 8.13l7.03-7.03A4.98 4.98 0 0 0 8 3Zm3.9 1.87-7.03 7.03A5 5 0 0 0 11.9 4.87Z')}</span>
					<span id="detachedCount"></span>
				</button>
			</div>
		</div>

		<div id="banner" class="hidden">
			<span id="bannerText"></span>
			<button type="button" id="bannerDismiss" class="icon-button" title="Dismiss">${icon('M4.4 3.3 8 6.9l3.6-3.6 1 1L9.1 8l3.6 3.6-1 1L8 9.1l-3.6 3.6-1-1L6.9 8 3.3 4.4l1-1Z')}</button>
		</div>

		<div id="stage">
			<div id="graph" tabindex="0" role="application" aria-label="Dependency graph"></div>
			<div id="overlay"></div>
			<div id="zoom" class="floating">
				<button type="button" id="zoomIn" title="Zoom in">${icon('M7.5 3h1v4.5H13v1H8.5V13h-1V8.5H3v-1h4.5V3Z')}</button>
				<button type="button" id="zoomOut" title="Zoom out">${icon('M3 7.5h10v1H3v-1Z')}</button>
				<button type="button" id="zoomFit" title="Fit the whole graph">${icon('M2 2h5v1.5H3.5V7H2V2Zm7 0h5v5h-1.5V3.5H9V2ZM2 9h1.5v3.5H7V14H2V9Zm10.5 0H14v5H9v-1.5h3.5V9Z')}</button>
			</div>
			<div id="legendPanel" class="floating hidden"></div>
		</div>

		<div id="sheet" class="hidden">
			<div id="sheetHeader">
				<div id="sheetTitle">
					<span id="sheetName"></span>
					<span id="sheetPath"></span>
				</div>
				<button type="button" id="sheetOpen" class="icon-button" title="Open this file">${icon('M9 2h5v5h-1.5V4.56l-5.47 5.47-1.06-1.06L11.44 3.5H9V2ZM2.5 4H7v1.5H4v6.5h6.5V9H12v4.5H2.5V4Z')}</button>
				<button type="button" id="sheetClose" class="icon-button" title="Close">${icon('M4.4 3.3 8 6.9l3.6-3.6 1 1L9.1 8l3.6 3.6-1 1L8 9.1l-3.6 3.6-1-1L6.9 8 3.3 4.4l1-1Z')}</button>
			</div>
			<div id="sheetMeasures"></div>
			<div id="sheetBody"></div>
		</div>

		<div id="status">
			<span id="statusText"></span>
			<button type="button" id="statusRearrange" class="hidden" title="Put the moved nodes back where the layout puts them">Rearrange</button>
			<button type="button" id="statusFit" title="Fit the whole graph">Fit</button>
		</div>

		<div id="announcer" class="visually-hidden" aria-live="polite" aria-atomic="true"></div>
	</div>
	<script nonce="${nonce}" src="${motionScriptUri}"></script>
	<script nonce="${nonce}" src="${cytoscapeUri}"></script>
	<script nonce="${nonce}" src="${chalkUri}"></script>
	<script nonce="${nonce}" src="${physicsUri}"></script>
	<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
	}
}

function icon(path: string): string {
	return `<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="${path}"/></svg>`;
}

function generateNonce(): string {
	const characters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
	let nonce = '';
	for (let i = 0; i < 32; i++) {
		nonce += characters.charAt(Math.floor(Math.random() * characters.length));
	}
	return nonce;
}
