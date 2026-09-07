/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The MCP window, from this side.
//
// The same split the model library uses, and for the same reason: this decides what is connected,
// what is offered and what the budget is - all of which are answered once, in `pure/` - and the
// workbench draws it and answers with intents. Neither side type-checks the other, so a test in
// `src/test` pins the field names and the command ids in both directions.

import * as vscode from 'vscode';
import { McpBridge } from './mcpBridge';
import { McpServerView, stateOf } from './pure/mcpState';
import { ModeId } from './pure/modes';
import { qualifyTool } from './pure/toolNames';
import { whyNoTools } from './pure/toolPolicy';
import { DISABLED_SERVERS, DISABLED_TOOLS, RuntimeSettings, settingsOf, ToolRuntime } from './toolRuntime';
import { BrowserServer, browserSettingsOf } from './browserServer';
import { BrowserChannel, BROWSER_PROVIDER_ID, BROWSER_SERVER_LABEL, isNexusBrowserServer } from './pure/browserLaunch';
import { browserToolsFor } from './pure/browserTools';

const OPEN = 'nexus.mcpServers.open';
const UPDATE = 'nexus.mcpServers.update';
const CLOSE = 'nexus.mcpServers.close';


export interface McpWindowTool {
	readonly name: string;
	readonly title: string;
	readonly description: string;
	readonly readOnly: boolean;
	readonly destructive: boolean;
	readonly enabled: boolean;
	readonly always: boolean;
	readonly deferred: boolean;
}

export interface McpWindowServer {
	readonly id: string;
	readonly collectionId: string;
	readonly label: string;
	readonly state: string;
	readonly error: string;
	readonly origin: string;
	readonly enabled: boolean;
	readonly toolsAreLive: boolean;
	readonly tools: readonly McpWindowTool[];
	/** True for the server this extension provides itself, which has no configuration to open. */
	readonly builtin: boolean;
	/** A sentence under the name, where there is something to say that is not an error. */
	readonly note: string;
	/** What the reader has to do before the server can run, or empty. A setup step, not a failure. */
	readonly needs: string;
	/** The button beside `needs`, or empty where there is nothing to click. */
	readonly needsAction: string;
}

export interface McpWindowState {
	readonly servers: readonly McpWindowServer[];
	readonly tokens: number;
	readonly budget: number;
	readonly deferred: number;
	readonly note: string;
	readonly off: string;
}

export class McpWindow implements vscode.Disposable {

	private readonly disposables: vscode.Disposable[] = [];
	private open = false;

	constructor(
		private readonly bridge: McpBridge,
		private readonly tools: ToolRuntime,
		private readonly memory: vscode.Memento,
		private readonly modeOfWorkspace: () => ModeId,
		/** The browser server this extension provides, where the window has one: its card is drawn differently. */
		private readonly browser?: BrowserServer,
	) {
		this.disposables.push(
			vscode.commands.registerCommand('nexusAi.mcpWindow.opened', () => {
				this.open = true;
				return this.state();
			}),
			// The one setup step a card can carry: fetching a browser for the one this extension
			// provides. It runs in a terminal the reader can watch, and the card redraws as it goes.
			vscode.commands.registerCommand('nexusAi.mcpWindow.setup', () => this.after(async () => {
				await this.browser?.installChromium();
			})),
			vscode.commands.registerCommand('nexusAi.mcpWindow.add', () => this.after(() => this.bridge.addServer())),
			vscode.commands.registerCommand('nexusAi.mcpWindow.start', (server: string) => this.after(async () => {
				const outcome = await this.bridge.start(server);
				if (!outcome.started && outcome.error) {
					void vscode.window.showErrorMessage(outcome.error);
				}
			})),
			vscode.commands.registerCommand('nexusAi.mcpWindow.stop', (server: string) => this.after(() => this.bridge.stop(server))),
			vscode.commands.registerCommand('nexusAi.mcpWindow.restart', (server: string) => this.after(() => this.bridge.restart(server))),
			vscode.commands.registerCommand('nexusAi.mcpWindow.output', (server: string) => this.bridge.showOutput(server)),
			vscode.commands.registerCommand('nexusAi.mcpWindow.configure', (server: string) => this.configure(server)),
			vscode.commands.registerCommand('nexusAi.mcpWindow.toggleTool', (server: string, tool: string) => this.toggleTool(server, tool)),
			// The list changes under the window as servers start, stop and re-read their tools.
			this.bridge.onDidChange(() => void this.refresh()),
		);
		if (this.browser) {
			this.disposables.push(this.browser.onDidChange(() => void this.refresh()));
		}
	}

	dispose(): void {
		for (const one of this.disposables) {
			one.dispose();
		}
	}

	async show(): Promise<boolean> {
		await this.bridge.refreshState();
		const opened = await vscode.commands.executeCommand<boolean>(OPEN).then(one => one === true, () => false);
		this.open = opened;
		return opened;
	}

	close(): void {
		this.open = false;
		void vscode.commands.executeCommand(CLOSE).then(undefined, () => { });
	}

	/**
	 * A change lands in the window only while it is up.
	 *
	 * Not because the state is expensive, but because the command that carries it does not exist in
	 * a build without the core patch, and calling it on every server event would mean one rejected
	 * promise per event for the life of the window.
	 */
	private async refresh(): Promise<void> {
		if (!this.open) {
			return;
		}
		await vscode.commands.executeCommand(UPDATE, await this.state()).then(undefined, () => { });
	}

	private async after(run: () => Promise<void>): Promise<void> {
		await run();
		await this.refresh();
	}

	private async configure(server: string): Promise<void> {
		const known = this.bridge.state.servers.find(one => one.id === server);
		if (known) {
			await this.bridge.showConfiguration(known.collectionId, known.id);
		}
	}

	private async toggleTool(_server: string, tool: string): Promise<void> {
		const off = this.memory.get<string[]>(DISABLED_TOOLS, []);
		const next = off.includes(tool) ? off.filter(one => one !== tool) : [...off, tool];
		await this.memory.update(DISABLED_TOOLS, next);
		await this.refresh();
	}

	private async state(): Promise<McpWindowState> {
		const settings: RuntimeSettings = settingsOf();
		const offer = await this.tools.offer(this.modeOfWorkspace(), settings);
		const deferred = new Set(offer.selection.deferred.map(one => one.name));
		const always = new Set(this.tools.always().map(one => one.name));
		const offServers = this.memory.get<string[]>(DISABLED_SERVERS, []);
		const offTools = this.memory.get<string[]>(DISABLED_TOOLS, []);

		const servers: McpWindowServer[] = this.bridge.state.servers.map(server => isNexusBrowserServer(server) ? this.browserCard(server, offTools) : ({
			id: server.id,
			collectionId: server.collectionId,
			label: server.label,
			state: stateOf(server),
			error: server.error,
			origin: server.origin ? vscode.Uri.parse(server.origin).fsPath : '',
			enabled: server.enabled && !offServers.includes(server.id),
			toolsAreLive: server.toolsAreLive,
			tools: server.tools.map(tool => {
				const name = qualifyTool(server.id, tool.name);
				return {
					name,
					title: tool.title || tool.name,
					description: tool.description,
					readOnly: tool.annotations?.readOnlyHint === true,
					destructive: tool.annotations?.destructiveHint === true,
					enabled: !offTools.includes(name),
					always: always.has(name),
					deferred: deferred.has(name),
				};
			}),
			builtin: false,
			note: '',
			needs: '',
			needsAction: '',
		}));
		// A browser with nothing to drive is not listed by the editor at all, since nothing is
		// provided for it; the card is still drawn, because the card is where the way out is.
		if (this.browser && !servers.some(one => one.builtin)) {
			servers.unshift(this.browserCard(undefined, offTools));
		}

		return {
			servers,
			tokens: offer.selection.tokens,
			budget: offer.selection.budget,
			deferred: offer.selection.deferred.length,
			note: offer.selection.note,
			off: this.reasonOff(settings),
		};
	}

	/**
	 * The card for the browser this extension provides.
	 *
	 * Drawn from what the agent is taught rather than from the twenty-four tools the server
	 * reports: those are not what any model here is offered, and a card listing them would be a
	 * card describing a different feature. What the reader can do about it is a setup step and
	 * not a failure - a browser to fetch where the machine has none - and the card says so in
	 * that register.
	 */
	private browserCard(server: McpServerView | undefined, offTools: readonly string[]): McpWindowServer {
		const readiness = this.browser?.readiness();
		const settings = browserSettingsOf();
		const taught = browserToolsFor({ browserReady: readiness?.ready === true, hasApp: true, startable: true, vision: true });
		return {
			id: server?.id ?? `nexus-code.nexus-ai/${BROWSER_SERVER_LABEL}`,
			collectionId: server?.collectionId ?? `nexus-code.nexus-ai/${BROWSER_PROVIDER_ID}`,
			label: BROWSER_SERVER_LABEL,
			state: server ? stateOf(server) : 'stopped',
			error: server?.error ?? '',
			origin: '',
			enabled: settings.enabled,
			toolsAreLive: server?.toolsAreLive ?? false,
			tools: taught.filter(one => one.playwright).map(one => ({
				name: one.name,
				title: `${one.name} · ${one.playwright}`,
				description: one.summary,
				readOnly: one.reads,
				destructive: false,
				// The same switch as any server's tool, and it works the same way: a tool switched
				// off here is one the agent is not taught, by its bare name.
				enabled: !offTools.includes(one.name),
				always: one.reads,
				deferred: false,
			})),
			builtin: true,
			note: readiness?.ready
				? `Shipped with Nexus AI: Playwright's browser server driving ${channelName(readiness.channel)}${settings.headless ? ', headless' : ''}, in a profile of its own. The agent is taught it as the tools below, in Agent mode; it starts on the agent's first look and stops after ${settings.idleMinutes} idle ${settings.idleMinutes === 1 ? 'minute' : 'minutes'}.`
				: 'Shipped with Nexus AI: Playwright\'s browser server, which the agent is taught as the tools below once there is a browser to drive.',
			needs: readiness && !readiness.ready ? readiness.why : '',
			needsAction: readiness && !readiness.ready && readiness.canInstall
				? (this.browser?.isInstalling ? 'Downloading…' : 'Download Chromium (about 150 MB)')
				: '',
		};
	}

	/** Why nothing here would reach a model, where that is the case. Said rather than left blank. */
	private reasonOff(settings: RuntimeSettings): string {
		if (!this.bridge.available) {
			return 'This build of the editor has no MCP bridge, so no server can be reached.';
		}
		if (!settings.enabled) {
			return 'Tools are switched off in settings (nexusAi.mcp.enabled), so nothing here is offered to a model.';
		}
		const withheld = whyNoTools(this.modeOfWorkspace());
		if (withheld) {
			return `${withheld} Nothing here is offered to a model while it is the mode you are in.`;
		}
		if (this.bridge.state.access === 'none') {
			return 'MCP is switched off for this editor by policy (chat.mcp.access).';
		}
		return '';
	}
}

/** The browser as the reader knows it, not as Playwright names the channel. */
function channelName(channel: BrowserChannel): string {
	switch (channel) {
		case 'chrome': return 'Chrome';
		case 'msedge': return 'Edge';
		case 'chromium': return 'Chromium';
	}
}
