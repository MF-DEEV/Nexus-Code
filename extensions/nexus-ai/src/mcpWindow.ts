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
import { stateOf } from './pure/mcpState';
import { ModeId } from './pure/modes';
import { qualifyTool } from './pure/toolNames';
import { whyNoTools } from './pure/toolPolicy';
import { RuntimeSettings, settingsOf, ToolRuntime } from './toolRuntime';

const OPEN = 'nexus.mcpServers.open';
const UPDATE = 'nexus.mcpServers.update';
const CLOSE = 'nexus.mcpServers.close';

const DISABLED_SERVERS = 'nexusAi.mcp.disabledServers';
const DISABLED_TOOLS = 'nexusAi.mcp.disabledTools';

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
	) {
		this.disposables.push(
			vscode.commands.registerCommand('nexusAi.mcpWindow.opened', () => {
				this.open = true;
				return this.state();
			}),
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

		const servers: McpWindowServer[] = this.bridge.state.servers.map(server => ({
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
		}));

		return {
			servers,
			tokens: offer.selection.tokens,
			budget: offer.selection.budget,
			deferred: offer.selection.deferred.length,
			note: offer.selection.note,
			off: this.reasonOff(settings),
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
