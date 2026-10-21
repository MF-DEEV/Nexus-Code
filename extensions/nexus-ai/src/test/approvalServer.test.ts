/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import * as http from 'http';
import { ApprovalServer } from '../agent/approvalServer';

/** One request to the server, as Claude Code's MCP client makes it. */
function post(port: number, token: string | undefined, body: unknown): Promise<{ status: number; body: unknown }> {
	return new Promise((resolve, reject) => {
		const request = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) } }, response => {
			let text = '';
			response.on('data', chunk => text += chunk);
			response.on('end', () => resolve({ status: response.statusCode ?? 0, body: text ? JSON.parse(text) : undefined }));
		});
		request.on('error', reject);
		request.end(JSON.stringify(body));
	});
}

// Spoken to over real HTTP, as Claude Code speaks to it: the protocol, the one tool, and a request
// answered by the run whose token it carries and by nothing else.
suite('Nexus AI - the approval server Claude Code asks for leave through', () => {

	test('it answers the run that asked, and refuses anything without that run\'s token', async () => {
		const server = new ApprovalServer();
		try {
			const port = await server.port();
			const asked: string[] = [];
			const one = server.register(async request => { asked.push(`one ${request.tool_name} ${JSON.stringify(request.input)}`); return 'yes from one'; });
			const two = server.register(async request => { asked.push(`two ${request.tool_name}`); return 'yes from two'; });
			const init = await post(port, one.token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
			const note = await post(port, one.token, { jsonrpc: '2.0', method: 'notifications/initialized' });
			const list = await post(port, one.token, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
			const call = await post(port, one.token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'approve', arguments: { tool_name: 'Bash', input: { command: 'ls' }, tool_use_id: 't1' } } });
			const other = await post(port, two.token, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'approve', arguments: { tool_name: 'Write', input: {} } } });
			const nothing = await post(port, one.token, null);
			const stranger = await post(port, 'nope', { jsonrpc: '2.0', id: 5, method: 'tools/list' });
			const bare = await post(port, undefined, { jsonrpc: '2.0', id: 6, method: 'tools/list' });
			one.dispose();
			const gone = await post(port, one.token, { jsonrpc: '2.0', id: 7, method: 'tools/list' });
			assert.deepStrictEqual({
				init: [init.status, (init.body as { result: { protocolVersion: string } }).result.protocolVersion],
				note: note.status,
				tools: (list.body as { result: { tools: { name: string }[] } }).result.tools.map(tool => tool.name),
				call: (call.body as { result: unknown }).result,
				other: (other.body as { result: unknown }).result,
				asked,
				refused: [stranger.status, bare.status, gone.status],
				nothing: nothing.status,
			}, {
				init: [200, '2025-06-18'],
				note: 202,
				tools: ['approve'],
				call: { content: [{ type: 'text', text: 'yes from one' }] },
				other: { content: [{ type: 'text', text: 'yes from two' }] },
				asked: ['one Bash {"command":"ls"}', 'two Write'],
				refused: [401, 401, 401],
				nothing: 400,
			});
		} finally {
			server.dispose();
		}
	});
});
