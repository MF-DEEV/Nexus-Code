/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Managing the connected servers, from the panel.
//
// The full-window surface is drawn in core, the way the model library is; this is what the command
// does when that window cannot be reached - a build without the core patch, or one where it failed
// to open. It is a real fallback rather than a stub: everything the window offers is here, in the
// editor's own quick pick.

import * as vscode from 'vscode';
import { McpBridge } from './mcpBridge';
import { McpServerView, stateOf } from './pure/mcpState';

const OPEN_WINDOW = 'nexus.mcpServers.open';

export async function showMcpServers(bridge: McpBridge): Promise<void> {
	await bridge.refreshState();
	try {
		const opened = await vscode.commands.executeCommand<boolean>(OPEN_WINDOW);
		if (opened) {
			return;
		}
	} catch {
		// No window in this build. The quick pick below is the whole feature, not a placeholder.
	}
	await pickServer(bridge);
}

function describe(server: McpServerView): string {
	const state = stateOf(server);
	const count = server.tools.length;
	const tools = count === 0 ? 'no tools' : `${count} ${count === 1 ? 'tool' : 'tools'}`;
	const freshness = server.toolsAreLive ? '' : ', last seen';
	switch (state) {
		case 'running':
			return `Running - ${tools}`;
		case 'starting':
			return 'Starting';
		case 'error':
			return `Failed - ${server.error}`;
		default:
			return `Stopped - ${tools}${freshness}`;
	}
}

async function pickServer(bridge: McpBridge): Promise<void> {
	const servers = bridge.state.servers;
	if (!bridge.available) {
		void vscode.window.showWarningMessage(vscode.l10n.t('This build of the editor has no MCP bridge, so no server can be reached.'));
		return;
	}
	if (servers.length === 0) {
		const add = vscode.l10n.t('Add a Server');
		const chosen = await vscode.window.showInformationMessage(
			vscode.l10n.t('No MCP servers are configured. A server is a program on this machine, or an address, that the assistant can call.'),
			add);
		if (chosen === add) {
			await bridge.addServer();
		}
		return;
	}

	const items: (vscode.QuickPickItem & { server?: McpServerView; action?: 'add' })[] = servers.map(server => ({
		label: server.label,
		description: describe(server),
		detail: server.origin ? vscode.Uri.parse(server.origin).fsPath : undefined,
		server,
	}));
	items.push({ label: '', kind: vscode.QuickPickItemKind.Separator }, { label: vscode.l10n.t('$(add) Add a Server...'), action: 'add' });

	const chosen = await vscode.window.showQuickPick(items, { title: vscode.l10n.t('MCP Servers'), placeHolder: vscode.l10n.t('Pick a server to manage') });
	if (!chosen) {
		return;
	}
	if (chosen.action === 'add') {
		await bridge.addServer();
		return;
	}
	if (chosen.server) {
		await pickAction(bridge, chosen.server);
	}
}

async function pickAction(bridge: McpBridge, server: McpServerView): Promise<void> {
	const running = stateOf(server) === 'running';
	const actions: (vscode.QuickPickItem & { run: () => Promise<void> })[] = [
		{
			label: running ? vscode.l10n.t('$(debug-stop) Stop') : vscode.l10n.t('$(play) Start'),
			description: running ? undefined : vscode.l10n.t('Runs the server so its tools can be called'),
			run: async () => {
				if (running) {
					await bridge.stop(server.id);
					return;
				}
				const outcome = await bridge.start(server.id);
				if (!outcome.started && outcome.error) {
					void vscode.window.showErrorMessage(outcome.error);
				}
			},
		},
		{ label: vscode.l10n.t('$(refresh) Restart'), run: () => bridge.restart(server.id) },
		{ label: vscode.l10n.t('$(output) Show Output'), run: () => bridge.showOutput(server.id) },
		{ label: vscode.l10n.t('$(json) Show Configuration'), run: () => bridge.showConfiguration(server.collectionId, server.id) },
	];
	if (server.tools.length > 0) {
		actions.push({
			label: vscode.l10n.t('$(tools) Tools...'),
			description: vscode.l10n.t('{0} tools', server.tools.length),
			run: async () => { await listTools(server); },
		});
	}

	const chosen = await vscode.window.showQuickPick(actions, { title: server.label, placeHolder: describe(server) });
	await chosen?.run();
}

/**
 * What a server can do, shown as the model sees it.
 *
 * The description is what goes into the prompt and is what tells the model when to reach for the
 * tool, so it is shown in full: a tool whose description carries an instruction is a real attack,
 * and it is only visible if somebody can read the description.
 */
async function listTools(server: McpServerView): Promise<void> {
	const items = server.tools.map(tool => ({
		label: tool.title || tool.name,
		description: tool.annotations.readOnlyHint ? vscode.l10n.t('reads only') : tool.annotations.destructiveHint ? vscode.l10n.t('destroys things') : '',
		detail: tool.description,
	}));
	await vscode.window.showQuickPick(items, {
		title: vscode.l10n.t('{0} - tools', server.label),
		placeHolder: vscode.l10n.t('What the model is told this server can do'),
	});
}
