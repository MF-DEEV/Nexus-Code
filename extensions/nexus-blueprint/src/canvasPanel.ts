/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The canvas beside the code.
//
// A webview panel rather than a custom editor, deliberately: a custom editor replaces the text editor
// for that tab, and the whole point here is that both views are open and live at once. Edits from the
// canvas go through applyEdit, so they land in the same undo stack as typing does.

import * as vscode from 'vscode';
import { blueprintsFromSource } from './pure/fromSource';
import { layoutBlueprint } from './pure/layout';
import { Blueprint } from './pure/model';
import { FunctionEntry, parseFromCanvas, ToCanvas } from './pure/protocol';
import { applyEdits, planEdit } from './pure/toEdits';

export class CanvasPanel {
	private static open = new Map<string, CanvasPanel>();

	static show(context: vscode.ExtensionContext, document: vscode.TextDocument, selection: vscode.Position): void {
		const key = document.uri.toString();
		const existing = CanvasPanel.open.get(key);
		if (existing) {
			existing.panel.reveal(vscode.ViewColumn.Beside, true);
			existing.focusFunctionAt(selection);
			return;
		}

		const panel = vscode.window.createWebviewPanel(
			'nexusBlueprint.canvas',
			vscode.l10n.t('Blueprint: {0}', document.uri.path.split('/').pop() ?? ''),
			{ viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
			{
				enableScripts: true,
				retainContextWhenHidden: true,
				localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
			},
		);
		CanvasPanel.open.set(key, new CanvasPanel(context, panel, document, selection));
	}

	private readonly disposables: vscode.Disposable[] = [];
	private active = 0;
	private blueprints: Blueprint[] = [];

	private constructor(
		context: vscode.ExtensionContext,
		private readonly panel: vscode.WebviewPanel,
		private readonly document: vscode.TextDocument,
		selection: vscode.Position,
	) {
		this.panel.webview.html = this.html(context.extensionUri);

		this.disposables.push(this.panel.webview.onDidReceiveMessage(raw => this.receive(raw)));

		// The file is the only source of truth, so any change to it redraws the canvas - including
		// changes the canvas itself asked for, which is how it learns whether they landed.
		this.disposables.push(vscode.workspace.onDidChangeTextDocument(event => {
			if (event.document.uri.toString() === this.document.uri.toString()) {
				this.render();
			}
		}));

		this.disposables.push(vscode.window.onDidChangeTextEditorSelection(event => {
			if (event.textEditor.document.uri.toString() === this.document.uri.toString()) {
				this.followCursor(event.selections[0].active);
			}
		}));

		this.disposables.push(this.panel.onDidDispose(() => this.dispose()));

		this.read();
		this.focusFunctionAt(selection);
	}

	private dispose(): void {
		CanvasPanel.open.delete(this.document.uri.toString());
		for (const disposable of this.disposables.splice(0)) {
			disposable.dispose();
		}
	}

	private read(): void {
		this.blueprints = blueprintsFromSource(this.document.fileName, this.document.getText());
		this.active = Math.min(this.active, Math.max(0, this.blueprints.length - 1));
	}

	private post(message: ToCanvas): void {
		void this.panel.webview.postMessage(message);
	}

	private render(): void {
		this.read();
		const blueprint = this.blueprints[this.active];
		if (!blueprint) {
			this.post({ type: 'empty', reason: vscode.l10n.t('No function in this file can be drawn yet.') });
			return;
		}
		const functions: FunctionEntry[] = this.blueprints.map(entry => ({
			name: entry.name,
			startLine: entry.span.startLine,
			coverage: entry.coverage,
		}));
		this.post({ type: 'render', blueprint, layout: layoutBlueprint(blueprint), functions, active: this.active });
	}

	/** Draws whichever function the cursor is inside, preferring the innermost. */
	private focusFunctionAt(position: vscode.Position): void {
		const offset = this.document.offsetAt(position);
		const index = this.innermostAt(offset);
		if (index >= 0) {
			this.active = index;
		}
		this.render();
	}

	private innermostAt(offset: number): number {
		let best = -1;
		for (let index = 0; index < this.blueprints.length; index++) {
			const span = this.blueprints[index].span;
			if (span.start <= offset && offset <= span.end) {
				if (best < 0 || span.end - span.start < this.blueprints[best].span.end - this.blueprints[best].span.start) {
					best = index;
				}
			}
		}
		return best;
	}

	private followCursor(position: vscode.Position): void {
		const offset = this.document.offsetAt(position);
		const index = this.innermostAt(offset);
		if (index >= 0 && index !== this.active) {
			this.active = index;
			this.render();
			return;
		}
		const blueprint = this.blueprints[this.active];
		const inside = blueprint?.nodes
			.filter(node => node.kind !== 'entry' && node.span.start <= offset && offset <= node.span.end)
			.sort((a, b) => (a.span.end - a.span.start) - (b.span.end - b.span.start))[0];
		this.post({ type: 'highlight', node: inside?.id });
	}

	private async receive(raw: unknown): Promise<void> {
		const message = parseFromCanvas(raw);
		if (!message) {
			return;
		}
		switch (message.type) {
			case 'ready':
				this.render();
				return;
			case 'pick':
				if (message.index >= 0 && message.index < this.blueprints.length) {
					this.active = message.index;
					this.render();
				}
				return;
			case 'reveal':
				this.reveal(message.node);
				return;
			case 'edit':
				await this.apply(message.edit);
				return;
		}
	}

	private reveal(nodeId: string): void {
		const node = this.blueprints[this.active]?.nodes.find(candidate => candidate.id === nodeId);
		if (!node) {
			return;
		}
		const range = new vscode.Range(this.document.positionAt(node.span.start), this.document.positionAt(node.span.end));
		void vscode.window.showTextDocument(this.document, { viewColumn: vscode.ViewColumn.One, preserveFocus: false, selection: range });
	}

	private async apply(edit: Parameters<typeof planEdit>[2]): Promise<void> {
		const blueprint = this.blueprints[this.active];
		if (!blueprint) {
			return;
		}
		const text = this.document.getText();
		const plan = planEdit(blueprint, text, edit);
		if (!plan.ok) {
			this.post({ type: 'refused', reason: plan.reason });
			return;
		}

		// Applied as one workspace edit so the whole gesture is a single undo step, and so it goes
		// through the same path as typing rather than around it.
		const workspaceEdit = new vscode.WorkspaceEdit();
		for (const change of plan.edits) {
			workspaceEdit.replace(
				this.document.uri,
				new vscode.Range(this.document.positionAt(change.start), this.document.positionAt(change.end)),
				change.newText,
			);
		}
		const applied = await vscode.workspace.applyEdit(workspaceEdit);
		if (!applied) {
			this.post({ type: 'refused', reason: vscode.l10n.t('The editor would not accept that change.') });
			return;
		}
		// applyEdits is what the plan was checked against; if the document now disagrees with it the
		// file moved under us, and the redraw on the change event is what puts the canvas right.
		void applyEdits;
	}

	private html(extensionUri: vscode.Uri): string {
		const webview = this.panel.webview;
		const script = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'canvas.js'));
		const style = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'canvas.css'));
		const nonce = nonceOf(this.document.uri.toString(), this.document.version);
		return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${style}" rel="stylesheet">
<title>Blueprint</title>
</head>
<body>
<header id="bar"><select id="functions" aria-label="Function"></select><span id="status"></span></header>
<div id="surface"><svg id="wires" xmlns="http://www.w3.org/2000/svg"></svg><div id="nodes"></div></div>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
	}
}

/** A per-panel nonce. Not a secret: it only has to differ from anything else the page might load. */
function nonceOf(uri: string, version: number): string {
	let hash = 5381;
	for (let index = 0; index < uri.length; index++) {
		hash = ((hash << 5) + hash + uri.charCodeAt(index)) >>> 0;
	}
	return `${hash.toString(36)}${version.toString(36)}`;
}
