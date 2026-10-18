/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Reaching the editor's own MCP client.
//
// MCP ships in the workbench and is running in this build already; what this file talks to is the
// small bridge in `contrib/nexus/browser/mcpBridge.ts` that hands it over. The protocol is
// deliberately the same shape the model library uses: core pushes state at us, we answer with
// intents, and neither side can see the other's compilation - so a test in `src/test` pins the
// field names and the command ids in both directions.
//
// It is written to survive not being there. A build without the core patch, or one where the
// commands were renamed, leaves the panel with no tools rather than with an exception in the
// middle of an answer - the same posture `graphBridge.ts` takes towards an extension that may be
// disabled, and for the same reason: the failure has to be legible, not fatal.

import * as vscode from 'vscode';
import { EMPTY_STATE, McpCall, McpInstall, McpInstallOutcome, McpProgress, McpRemoveOutcome, McpResult, McpStartOutcome, McpState } from './pure/mcpState';

const STATE = 'nexus.mcp.state';
const CALL = 'nexus.mcp.call';
const CANCEL = 'nexus.mcp.cancel';
const START = 'nexus.mcp.start';
const STOP = 'nexus.mcp.stop';
const RESTART = 'nexus.mcp.restart';
const SHOW_OUTPUT = 'nexus.mcp.showOutput';
const SHOW_CONFIGURATION = 'nexus.mcp.showConfiguration';
const ADD_SERVER = 'nexus.mcp.addServer';
const INSTALL = 'nexus.mcp.install';
const REMOVE = 'nexus.mcp.remove';
const REFRESH = 'nexus.mcp.refresh';

export class McpBridge implements vscode.Disposable {

	private readonly disposables: vscode.Disposable[] = [];
	private readonly changed = new vscode.EventEmitter<McpState>();
	private readonly progressed = new vscode.EventEmitter<McpProgress>();
	private current: McpState = EMPTY_STATE;
	private reachable = true;

	/** Fires whenever the editor's view of the servers changes. */
	readonly onDidChange = this.changed.event;
	/** Fires while a call is running, where the server reports anything. */
	readonly onDidProgress = this.progressed.event;

	constructor() {
		this.disposables.push(
			vscode.commands.registerCommand('nexusAi.mcp.update', (state: McpState) => {
				this.current = state ?? EMPTY_STATE;
				this.changed.fire(this.current);
			}),
			vscode.commands.registerCommand('nexusAi.mcp.progress', (progress: McpProgress) => {
				this.progressed.fire(progress);
			}),
			this.changed,
			this.progressed,
		);
	}

	dispose(): void {
		for (const one of this.disposables) {
			one.dispose();
		}
	}

	/** Whether the editor answered at all. False on a build without the core patch. */
	get available(): boolean {
		return this.reachable;
	}

	get state(): McpState {
		return this.current;
	}

	/**
	 * Asks for the state outright.
	 *
	 * Needed because the push and this extension's activation race: core pushes on every change,
	 * and the change that mattered may have happened before there was anybody listening.
	 */
	async refreshState(): Promise<McpState> {
		const state = await this.ask<McpState>(STATE);
		if (state) {
			this.current = state;
			this.changed.fire(state);
		}
		return this.current;
	}

	async call(call: McpCall, token?: vscode.CancellationToken): Promise<McpResult> {
		const cancelled = token?.onCancellationRequested(() => {
			void vscode.commands.executeCommand(CANCEL, call.callId);
		});
		try {
			const result = await this.ask<McpResult>(CALL, call);
			return result ?? {
				callId: call.callId,
				isError: true,
				needs: '',
				content: [{ type: 'text', text: 'This editor has no MCP bridge, so the tool could not be called.', data: '', mimeType: '', uri: '', name: '', description: '' }],
				structuredContent: undefined,
			};
		} finally {
			cancelled?.dispose();
		}
	}

	async start(serverId: string): Promise<McpStartOutcome> {
		return await this.ask<McpStartOutcome>(START, serverId)
			?? { started: false, needs: '', error: 'This editor has no MCP bridge.' };
	}

	async stop(serverId: string): Promise<void> {
		await this.ask(STOP, serverId);
	}

	async restart(serverId: string): Promise<void> {
		await this.ask(RESTART, serverId);
	}

	async showOutput(serverId: string): Promise<void> {
		await this.ask(SHOW_OUTPUT, serverId);
	}

	async showConfiguration(collectionId: string, serverId: string): Promise<void> {
		await this.ask(SHOW_CONFIGURATION, collectionId, serverId);
	}

	async addServer(): Promise<void> {
		await this.ask(ADD_SERVER);
	}

	/** Adds a server to the profile's `mcp.json`, saves what was typed for it and starts it. */
	async install(request: McpInstall): Promise<McpInstallOutcome> {
		return await this.ask<McpInstallOutcome>(INSTALL, request)
			?? { installed: false, serverId: '', error: 'This editor has no MCP bridge, so nothing can be added from here.' };
	}

	/** Takes a server out of the mcp.json it is written in, with the values saved for it. */
	async remove(serverId: string): Promise<McpRemoveOutcome> {
		return await this.ask<McpRemoveOutcome>(REMOVE, serverId)
			?? { removed: false, error: 'This editor has no MCP bridge, so nothing can be removed from here.' };
	}

	async refresh(): Promise<void> {
		await this.ask(REFRESH);
	}

	/**
	 * One place where a missing command becomes a `undefined` rather than a throw.
	 *
	 * `executeCommand` of an id nobody registered rejects, and it rejects the same way whether the
	 * bridge is absent or the call itself failed - so the first failure is remembered as "there is
	 * no bridge here" and everything downstream reads `available` instead of catching.
	 */
	private async ask<T>(command: string, ...args: unknown[]): Promise<T | undefined> {
		try {
			const answer = await vscode.commands.executeCommand<T>(command, ...args);
			this.reachable = true;
			return answer;
		} catch {
			this.reachable = false;
			return undefined;
		}
	}
}
