/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { randomBytes } from 'crypto';
import * as http from 'http';
import { APPROVAL_TOOL } from '../pure/claudeAgent';

/** What Claude Code asks before an action that needs the reader's leave. */
export interface ApprovalRequest {
	readonly tool_name: string;
	readonly input: Record<string, unknown>;
	readonly tool_use_id?: string;
}

/** Answers one request with the text the approval tool returns. */
export type ApprovalHandler = (request: ApprovalRequest) => Promise<string>;

/**
 * Tools one run serves beside the approval tool, which Claude Code is then taught as its own: how a
 * background task on it hands work to another agent (`pure/tasks/delegation.ts`).
 */
export interface RunTools {
	readonly tools: readonly { readonly name: string; readonly description: string; readonly inputSchema: Record<string, unknown> }[];
	call(name: string, args: Record<string, unknown>): Promise<{ readonly text: string; readonly isError?: boolean }>;
}

/** A message is a few kilobytes of tool input; anything near this is not one. */
const MOST_BODY_BYTES = 4 * 1024 * 1024;

/**
 * The MCP server Claude Code asks for leave through (`--permission-prompt-tool`).
 *
 * Streamable HTTP rather than stdio, because the answer is the reader's and the reader is in this
 * process: a stdio server would be a second process with no way to the panel but back through here.
 * Only what the tool needs of the protocol is spoken - `initialize`, `tools/list`, `tools/call`, and
 * a 202 for notifications - on 127.0.0.1 and nowhere else. Each run registers with a token of its
 * own, which goes in that run's MCP config and nowhere else, so the answer reaches the run that asked
 * and a request with any other token, or none, is refused.
 */
export class ApprovalServer {
	private server: http.Server | undefined;
	private listening: Promise<number> | undefined;
	private readonly handlers = new Map<string, ApprovalHandler>();
	private readonly extras = new Map<string, RunTools>();

	/** Starts the server if it is not running, and says which port it is on. */
	port(): Promise<number> {
		this.listening ??= new Promise<number>((resolve, reject) => {
			const server = http.createServer((request, response) => this.answer(request, response));
			this.server = server;
			server.once('error', reject);
			server.listen(0, '127.0.0.1', () => {
				const address = server.address();
				resolve(typeof address === 'object' && address ? address.port : 0);
			});
		});
		return this.listening;
	}

	/** Takes the requests made with a new token until the returned disposable is called. */
	register(handler: ApprovalHandler, extra?: RunTools): { readonly token: string; dispose(): void } {
		const token = randomBytes(24).toString('hex');
		this.handlers.set(token, handler);
		if (extra) {
			this.extras.set(token, extra);
		}
		return {
			token, dispose: () => {
				this.handlers.delete(token);
				this.extras.delete(token);
			}
		};
	}

	dispose(): void {
		this.handlers.clear();
		this.extras.clear();
		this.server?.close();
		this.server = undefined;
		this.listening = undefined;
	}

	private answer(request: http.IncomingMessage, response: http.ServerResponse): void {
		const token = /^Bearer (?<token>\S+)$/.exec(request.headers['authorization'] ?? '')?.groups?.token;
		const handler = token ? this.handlers.get(token) : undefined;
		const extra = token ? this.extras.get(token) : undefined;
		if (!handler) {
			response.writeHead(401).end();
			return;
		}
		if (request.method !== 'POST') {
			response.writeHead(405, { allow: 'POST' }).end();
			return;
		}
		const chunks: Buffer[] = [];
		let size = 0;
		request.on('data', (chunk: Buffer) => {
			size += chunk.length;
			if (size > MOST_BODY_BYTES) {
				response.writeHead(413).end();
				request.destroy();
				return;
			}
			chunks.push(chunk);
		});
		request.on('end', () => {
			if (response.writableEnded) {
				return;
			}
			let message: { readonly id?: number | string; readonly method?: string; readonly params?: { readonly protocolVersion?: string; readonly name?: string; readonly arguments?: ApprovalRequest & Record<string, unknown> } };
			try {
				message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
			} catch {
				response.writeHead(400).end();
				return;
			}
			if (typeof message !== 'object' || message === null) {
				response.writeHead(400).end();
				return;
			}
			// A notification is acknowledged and nothing more.
			if (message.id === undefined) {
				response.writeHead(202).end();
				return;
			}
			const reply = (result: unknown) => {
				if (!response.writableEnded) {
					response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
				}
			};
			switch (message.method) {
				case 'initialize':
					reply({ protocolVersion: message.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'nexus', version: '1' } });
					return;
				case 'tools/list':
					reply({
						tools: [{
							name: APPROVAL_TOOL,
							description: 'Asks the reader in the Nexus panel whether an action may run.',
							inputSchema: { type: 'object', properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } }, required: ['tool_name', 'input'] },
						}, ...(extra?.tools ?? [])],
					});
					return;
				case 'tools/call': {
					const asked = message.params?.arguments;
					const named = message.params?.name;
					if (extra && named && named !== APPROVAL_TOOL && extra.tools.some(one => one.name === named)) {
						void extra.call(named, asked ?? {}).then(
							done => reply({ content: [{ type: 'text', text: done.text }], ...(done.isError ? { isError: true } : {}) }),
							error => reply({ content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true }));
						return;
					}
					if (message.params?.name !== APPROVAL_TOOL || !asked || typeof asked.tool_name !== 'string') {
						reply({ content: [{ type: 'text', text: 'Unknown tool.' }], isError: true });
						return;
					}
					void handler({ tool_name: asked.tool_name, input: asked.input ?? {}, tool_use_id: asked.tool_use_id }).then(
						text => reply({ content: [{ type: 'text', text }] }),
						error => reply({ content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true }));
					return;
				}
				default:
					reply({});
			}
		});
	}
}
