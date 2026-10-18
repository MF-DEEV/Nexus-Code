/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What the editor knows about the MCP servers, as this side sees it.
//
// A mirror of the interfaces in `src/vs/workbench/contrib/nexus/browser/mcpBridge.ts`, kept here
// rather than imported because they are separate compilations. A field renamed on one side is not
// a type error, it is a tool that silently stops being offered, so a test in `src/test` compares
// the two field by field - the same arrangement, for the same reason, as the model library.

import { ToolDefinition } from './toolWire';
import { distinctToolName, qualifyTool, usableServerId } from './toolNames';
import { isNexusBrowserServer } from './browserLaunch';

export interface McpToolHints {
	readonly title: string;
	readonly readOnlyHint: boolean;
	readonly destructiveHint: boolean;
	readonly idempotentHint: boolean;
	readonly openWorldHint: boolean;
	/** Whether the server declared any hints at all. An absent hint is not a safe hint. */
	readonly declared: boolean;
}

export interface McpToolView {
	readonly id: string;
	readonly name: string;
	readonly referenceName: string;
	readonly title: string;
	readonly description: string;
	readonly inputSchema: object;
	readonly annotations: McpToolHints;
}

export interface McpServerView {
	readonly id: string;
	readonly label: string;
	readonly collectionId: string;
	readonly collectionLabel: string;
	readonly origin: string;
	readonly state: string;
	readonly error: string;
	readonly enabled: boolean;
	readonly toolsAreLive: boolean;
	readonly instructions: string;
	readonly tools: readonly McpToolView[];
	/** Whether it is written in an mcp.json the editor manages, and so can be taken out of it. */
	readonly removable: boolean;
}

export interface McpState {
	readonly access: string;
	readonly servers: readonly McpServerView[];
}

export interface McpCall {
	readonly callId: string;
	readonly serverId: string;
	readonly toolName: string;
	readonly input: object;
}

export interface McpContent {
	readonly type: string;
	readonly text: string;
	readonly data: string;
	readonly mimeType: string;
	readonly uri: string;
	readonly name: string;
	readonly description: string;
}

export interface McpResult {
	readonly callId: string;
	readonly isError: boolean;
	/** Why the server could not answer without the reader: `serverTrust`, `auth`, `variables`, ... */
	readonly needs: string;
	readonly content: readonly McpContent[];
	readonly structuredContent: object | undefined;
}

export interface McpProgress {
	readonly callId: string;
	readonly message: string;
	readonly percent: number;
}

export interface McpStartOutcome {
	readonly started: boolean;
	readonly needs: string;
	readonly error: string;
}

/** A server for the editor to add to the profile's `mcp.json`, and the values typed for its inputs. */
export interface McpInstall {
	readonly name: string;
	readonly config: object;
	readonly inputs: readonly McpInstallInput[];
	readonly values: Readonly<Record<string, string>>;
}

export interface McpInstallInput {
	readonly id: string;
	readonly type: string;
	readonly description: string;
	readonly password: boolean;
}

export interface McpRemoveOutcome {
	readonly removed: boolean;
	readonly error: string;
}

export interface McpInstallOutcome {
	readonly installed: boolean;
	readonly serverId: string;
	readonly error: string;
}

export const EMPTY_STATE: McpState = { access: 'all', servers: [] };

/** The four words core has for a connection. A fifth added upstream lands in `unknown`. */
export type ServerState = 'stopped' | 'starting' | 'running' | 'error' | 'unknown';

export function stateOf(server: McpServerView): ServerState {
	switch (server.state) {
		case 'stopped':
		case 'starting':
		case 'running':
		case 'error':
			return server.state;
		default:
			return 'unknown';
	}
}

/** Whether the reader has switched a server off, or the editor has. */
export function offeredServers(state: McpState, disabled: readonly string[]): McpServerView[] {
	if (state.access === 'none') {
		return [];
	}
	// The browser this extension provides is not offered as a server. Its twenty-four tools are
	// exactly the agent's cap, their qualified names are unreadable, and their own hints would put
	// an approval in front of every step; the agent is taught it as seven tools of Nexus's own
	// instead (`pure/browserTools.ts`), and the other modes are not taught it at all.
	return state.servers.filter(server => server.enabled && !disabled.includes(server.id) && usableServerId(server.id) && !isNexusBrowserServer(server));
}

/**
 * Every tool the connected servers offer, named so a model can tell two servers apart.
 *
 * Ordered by server then tool, deliberately and not by anything cleverer: an order that moves
 * between turns changes the prompt for a question that did not change, which costs a prompt-cache
 * hit on every backend that has one and makes the same question cost differently twice.
 */
export function toolsOf(state: McpState, disabled: readonly string[], disabledTools: readonly string[]): ToolDefinition[] {
	const tools: ToolDefinition[] = [];
	// Which server a qualified name belongs to, so a second one claiming it is caught here rather
	// than by whichever sorts first. A server id is `${collection}.${name}` and the dot is folded to
	// an underscore, so `github mcp` and `github.mcp` in one mcp.json qualify identically - and a
	// call on that name would run on whichever came first, which is the one thing `toolNames.ts`
	// says must never be guessed at.
	const claimed = new Map<string, string>();
	for (const server of offeredServers(state, disabled)) {
		for (const tool of server.tools) {
			const plain = qualifyTool(server.id, tool.name);
			const taken = claimed.get(plain);
			const name = taken === undefined || taken === server.id ? plain : distinctToolName(server.id, tool.name);
			claimed.set(name, server.id);
			claimed.set(plain, taken ?? server.id);
			if (disabledTools.includes(name)) {
				continue;
			}
			tools.push({
				name,
				description: tool.description || tool.title || tool.name,
				inputSchema: (tool.inputSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>,
				server: server.id,
				serverName: server.label,
				tool: tool.name,
				annotations: {
					readOnlyHint: tool.annotations?.readOnlyHint === true,
					destructiveHint: tool.annotations?.destructiveHint === true,
					openWorldHint: tool.annotations?.openWorldHint === true,
					declared: tool.annotations?.declared === true,
				},
			});
		}
	}
	return tools.sort((a, b) => a.server.localeCompare(b.server) || a.tool.localeCompare(b.tool));
}

/**
 * What a server told the client about itself at startup.
 *
 * Worth passing to the model - it is how a server says "paths here are relative to the repo root"
 * - and untrusted, because it is text a server wrote that lands in a system prompt. So it is
 * attributed rather than merged: the model is told which server said it, and can weigh it as one
 * source among several instead of reading it as the editor's own instruction.
 */
export function instructionsOf(state: McpState, disabled: readonly string[]): string {
	const said = offeredServers(state, disabled)
		.filter(server => server.instructions.trim() && server.state === 'running')
		.map(server => `The ${server.label} server says: ${server.instructions.trim()}`);
	return said.join('\n');
}
