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
	| { type: 'stopGeneration' }
	| { type: 'clearHistory' };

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
			case 'clearHistory':
				this.chatAbort?.abort();
				this.history = [];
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
		const logoUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'nexus.svg'));
		const nonce = generateNonce();
		const iconRefresh = '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M13.45 2.61 12.02 4.03A5.99 5.99 0 0 0 2 8.5a6 6 0 0 0 11.93.87l-1.24-.33A4.75 4.75 0 1 1 11.13 4.9l-1.55 1.55h3.9V2.61h-.03z"/></svg>';
		const iconPlus = '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8.5 3h-1v4.5H3v1h4.5V13h1V8.5H13v-1H8.5V3z"/></svg>';
		const iconNewChat = '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M13.23 1h-1.46L3.52 9.25l-.16.22L1 13.59 2.41 15l4.12-2.36.22-.16L15 4.23V2.77L13.23 1zM2.41 13.59l1.51-3 1.45 1.45-2.96 1.55zm3.83-2.06L4.47 9.76l8-8 1.77 1.77-8 8z"/></svg>';
		const iconSend = '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M1.72 1.05 15.29 7.4a.66.66 0 0 1 0 1.2L1.72 14.95a.66.66 0 0 1-.92-.77L2.42 8.6 1 8l1.42-.6L.8 1.82a.66.66 0 0 1 .92-.77zM3.6 8.66l-1.05 3.9L13.1 8 2.55 3.44 3.6 7.34 9 8l-5.4.66z"/></svg>';
		const iconStop = '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="3.5" y="3.5" width="9" height="9" rx="1"/></svg>';
		return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource}; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<link href="${styleUri}" rel="stylesheet">
	<title>Nexus AI</title>
</head>
<body>
	<div id="offline" class="hidden">
		<div class="offline-card">
			<img class="offline-logo" src="${logoUri}" alt="" width="36" height="36">
			<h3>Ollama is not running</h3>
			<p>Nexus AI runs on local models served by <a href="https://ollama.com">Ollama</a> — nothing leaves your machine.</p>
			<p>Install it from <a href="https://ollama.com/download">ollama.com/download</a>, start it, then retry.</p>
			<p class="error-detail" id="offline-detail"></p>
			<button id="retry" class="primary">Retry</button>
		</div>
	</div>

	<div id="online" class="hidden">
		<div id="toolbar">
			<select id="model-select" title="Active model"></select>
			<button id="refresh" class="icon-button" title="Refresh models">${iconRefresh}</button>
			<button id="toggle-install" class="icon-button" title="Install a model">${iconPlus}</button>
			<button id="new-chat" class="icon-button" title="New chat">${iconNewChat}</button>
		</div>

		<div id="install" class="hidden">
			<div class="install-row">
				<input id="install-name" placeholder="Model name, e.g. qwen2.5-coder:7b" spellcheck="false">
				<button id="install-start" class="primary">Install</button>
				<button id="install-cancel" class="hidden">Cancel</button>
			</div>
			<div id="install-suggestions">
				<button class="suggestion" data-model="qwen2.5-coder:1.5b">qwen2.5-coder:1.5b<span>fast coding · ~1 GB</span></button>
				<button class="suggestion" data-model="qwen2.5-coder:7b">qwen2.5-coder:7b<span>coding · ~4.7 GB</span></button>
				<button class="suggestion" data-model="llama3.2:3b">llama3.2:3b<span>general · ~2 GB</span></button>
				<button class="suggestion" data-model="deepseek-r1:8b">deepseek-r1:8b<span>reasoning · ~5 GB</span></button>
				<button class="suggestion" data-model="gemma3:4b">gemma3:4b<span>general · ~3.3 GB</span></button>
			</div>
			<div id="install-progress" class="hidden">
				<div id="install-bar"><div id="install-bar-fill"></div></div>
				<span id="install-status"></span>
			</div>
		</div>

		<div id="messages">
			<div id="hero">
				<img class="hero-logo" src="${logoUri}" alt="" width="40" height="40">
				<div class="hero-title">Nexus AI</div>
				<div class="hero-subtitle">Local-first assistant. Your code never leaves this machine.</div>
				<div class="hero-chips">
					<button class="chip" data-prompt="Explain what the selected code does.">Explain the selected code</button>
					<button class="chip" data-prompt="Review the current file and point out bugs or risky patterns.">Find bugs in this file</button>
					<button class="chip" data-prompt="Suggest a refactor for the selected code and explain why.">Suggest a refactor</button>
				</div>
			</div>
		</div>

		<div id="composer-area">
			<button id="stop" class="hidden">${iconStop}<span>Stop generating</span></button>
			<div id="composer">
				<textarea id="prompt" rows="1" placeholder="Ask your local model…"></textarea>
				<div id="composer-row">
					<label id="context-label" title="Attach current selection or active file as context">
						<input type="checkbox" id="include-context" checked>
						<span class="context-pill">Editor context</span>
					</label>
					<button id="send" title="Send (Enter)">${iconSend}</button>
				</div>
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
