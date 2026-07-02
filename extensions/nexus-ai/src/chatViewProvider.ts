/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Nexus Code — chat webview: model picker, one-click model install, streaming chat.

import * as vscode from 'vscode';
import { ChatMessage, ModelProvider } from './providers/modelProvider';

/** Messages sent from the webview to the extension host. */
type WebviewRequest =
	| { type: 'ready' }
	| { type: 'refresh' }
	| { type: 'pull'; model: string }
	| { type: 'cancelPull' }
	| { type: 'chat'; model: string; text: string; includeContext: boolean }
	| { type: 'stopGeneration' };

const SYSTEM_PROMPT = [
	'You are Nexus AI, the local-first coding assistant built into the Nexus Code editor.',
	'You run entirely on the user\'s machine. Be concise and practical.',
	'When the user shares code context, ground your answers in it.',
].join(' ');

export class ChatViewProvider implements vscode.WebviewViewProvider {

	static readonly viewType = 'nexusAi.chat';

	private view: vscode.WebviewView | undefined;
	private chatAbort: AbortController | undefined;
	private pullAbort: AbortController | undefined;
	private history: ChatMessage[] = [];

	constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly provider: ModelProvider,
	) { }

	resolveWebviewView(webviewView: vscode.WebviewView): void {
		this.view = webviewView;
		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')],
		};
		webviewView.webview.html = this.renderHtml(webviewView.webview);
		webviewView.webview.onDidReceiveMessage((message: WebviewRequest) => this.onMessage(message));
	}

	async refreshModels(): Promise<void> {
		await this.sendStatusAndModels();
	}

	private async onMessage(message: WebviewRequest): Promise<void> {
		switch (message.type) {
			case 'ready':
			case 'refresh':
				await this.sendStatusAndModels();
				break;
			case 'pull':
				await this.pullModel(message.model);
				break;
			case 'cancelPull':
				this.pullAbort?.abort();
				break;
			case 'chat':
				await this.chat(message.model, message.text, message.includeContext);
				break;
			case 'stopGeneration':
				this.chatAbort?.abort();
				break;
		}
	}

	private post(message: unknown): void {
		this.view?.webview.postMessage(message);
	}

	private async sendStatusAndModels(): Promise<void> {
		const status = await this.provider.status();
		this.post({ type: 'status', providerName: this.provider.displayName, ...status });
		if (status.available) {
			try {
				const models = await this.provider.listModels();
				this.post({ type: 'models', models });
			} catch (error) {
				this.post({ type: 'models', models: [], error: error instanceof Error ? error.message : String(error) });
			}
		}
	}

	private async pullModel(model: string): Promise<void> {
		this.pullAbort?.abort();
		this.pullAbort = new AbortController();
		try {
			await this.provider.pullModel(model, progress => this.post({ type: 'pullProgress', model, ...progress }), this.pullAbort.signal);
			this.post({ type: 'pullDone', model });
			await this.sendStatusAndModels();
		} catch (error) {
			const cancelled = this.pullAbort.signal.aborted;
			this.post({ type: 'pullDone', model, error: cancelled ? undefined : (error instanceof Error ? error.message : String(error)), cancelled });
		}
	}

	private async chat(model: string, text: string, includeContext: boolean): Promise<void> {
		this.chatAbort?.abort();
		this.chatAbort = new AbortController();

		const messages: ChatMessage[] = [{ role: 'system', content: SYSTEM_PROMPT }];
		const context = includeContext ? this.collectEditorContext() : undefined;
		this.history.push({ role: 'user', content: context ? `${context}\n\n${text}` : text });
		messages.push(...this.history);

		let reply = '';
		try {
			await this.provider.chat(model, messages, token => {
				reply += token;
				this.post({ type: 'chatToken', token });
			}, this.chatAbort.signal);
			this.history.push({ role: 'assistant', content: reply });
			this.post({ type: 'chatDone' });
		} catch (error) {
			if (reply.length > 0) {
				this.history.push({ role: 'assistant', content: reply });
			}
			const cancelled = this.chatAbort.signal.aborted;
			this.post({ type: 'chatDone', error: cancelled ? undefined : (error instanceof Error ? error.message : String(error)), cancelled });
		}
	}

	/** Builds a code-context block from the current selection or active file. */
	private collectEditorContext(): string | undefined {
		const editor = vscode.window.activeTextEditor;
		if (!editor) {
			return undefined;
		}
		const maxChars = vscode.workspace.getConfiguration('nexusAi').get<number>('context.maxChars', 12000);
		const selection = editor.selection;
		const usingSelection = !selection.isEmpty;
		let content = usingSelection ? editor.document.getText(selection) : editor.document.getText();
		let truncated = false;
		if (content.length > maxChars) {
			content = content.slice(0, maxChars);
			truncated = true;
		}
		const fileName = vscode.workspace.asRelativePath(editor.document.uri, false);
		const kind = usingSelection ? `selection from ${fileName}` : `file ${fileName}`;
		const note = truncated ? ' (truncated)' : '';
		return `Context — ${kind}${note}:\n\`\`\`${editor.document.languageId}\n${content}\n\`\`\``;
	}

	private renderHtml(webview: vscode.Webview): string {
		const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'main.js'));
		const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'main.css'));
		const nonce = generateNonce();
		return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<link href="${styleUri}" rel="stylesheet">
	<title>Nexus AI</title>
</head>
<body>
	<div id="offline" class="hidden">
		<h3>Ollama is not running</h3>
		<p>Nexus AI uses local models served by <a href="https://ollama.com">Ollama</a>.</p>
		<p>Install it from <a href="https://ollama.com/download">ollama.com/download</a>, start it, then retry.</p>
		<p class="error-detail" id="offline-detail"></p>
		<button id="retry">Retry</button>
	</div>

	<div id="online" class="hidden">
		<div id="toolbar">
			<select id="model-select" title="Active model"></select>
			<button id="refresh" title="Refresh models">&#x21bb;</button>
			<button id="toggle-install" title="Install a model">+</button>
		</div>

		<div id="install" class="hidden">
			<div class="install-row">
				<input id="install-name" list="suggested-models" placeholder="model name, e.g. qwen2.5-coder:7b">
				<datalist id="suggested-models">
					<option value="qwen2.5-coder:1.5b">fast coding model, ~1 GB</option>
					<option value="qwen2.5-coder:7b">coding model, ~4.7 GB</option>
					<option value="llama3.2:3b">general model, ~2 GB</option>
					<option value="deepseek-r1:8b">reasoning model, ~5 GB</option>
					<option value="gemma3:4b">general model, ~3.3 GB</option>
				</datalist>
				<button id="install-start">Install</button>
				<button id="install-cancel" class="hidden">Cancel</button>
			</div>
			<div id="install-progress" class="hidden">
				<div id="install-bar"><div id="install-bar-fill"></div></div>
				<span id="install-status"></span>
			</div>
		</div>

		<div id="messages"></div>

		<div id="composer">
			<label id="context-label" title="Attach current selection or active file as context">
				<input type="checkbox" id="include-context" checked> editor context
			</label>
			<div id="input-row">
				<textarea id="prompt" rows="3" placeholder="Ask your local model..."></textarea>
				<button id="send">Send</button>
				<button id="stop" class="hidden">Stop</button>
			</div>
		</div>
	</div>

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
