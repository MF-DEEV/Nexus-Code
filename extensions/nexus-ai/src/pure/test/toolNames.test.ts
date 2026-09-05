/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { NAME_LIMIT, qualifyTool, splitToolName, usableServerId, distinctToolName } from '../toolNames';

suite('Nexus AI - which server a tool belongs to, carried in its name', () => {

	test('a name says its server, and splits back into the two halves', () => {
		assert.strictEqual(qualifyTool('filesystem', 'read_file'), 'filesystem__read_file');
		assert.deepStrictEqual(splitToolName('filesystem__read_file'), { server: 'filesystem', tool: 'read_file' });
	});

	test('a tool name may hold the separator; the split takes the first one, which is the server', () => {
		assert.deepStrictEqual(splitToolName('github__list__issues'), { server: 'github', tool: 'list__issues' });
	});

	test('a server id that could not be split back out is refused rather than mangled', () => {
		assert.deepStrictEqual(['github', 'my__server', ''].map(usableServerId), [true, false, false]);
	});

	test('characters the wires reject never reach a name', () => {
		assert.strictEqual(qualifyTool('hf.co/acme', 'read file'), 'hf_co_acme__read_file');
	});

	test('a name too long for the wire is shortened, and 200 near-collisions stay 200 names', () => {
		const names = new Set<string>();
		for (let at = 0; at < 100; at++) {
			for (const tool of ['read_file_from_the_workspace_root', 'write_file_to_the_workspace_root']) {
				const server = `an-extremely-long-server-identifier-number-${at}-that-will-not-fit`;
				const name = qualifyTool(server, tool);
				assert.ok(name.length <= NAME_LIMIT, `${name} is ${name.length} characters`);
				assert.ok(/^[a-zA-Z0-9_-]+$/.test(name), name);
				names.add(name);
			}
		}
		assert.strictEqual(names.size, 200);
	});

	test('shortening is stable: the same pair always gives the same name', () => {
		const server = 'an-extremely-long-server-identifier-that-will-certainly-not-fit';
		assert.strictEqual(qualifyTool(server, 'read_file'), qualifyTool(server, 'read_file'));
	});

	test('an unqualified name has no server, which the caller resolves rather than guesses', () => {
		assert.deepStrictEqual(splitToolName('read_file'), { server: '', tool: 'read_file' });
	});
});

suite('Nexus AI - two servers never answer to one name', () => {

	// A server id is `${collection}.${name}` and `tidy` folds the dot, so these two in one mcp.json
	// qualify identically - and `fitToolName` marks the *tidied* name, so it collides too. A call on
	// a shared name runs on whichever server sorted first, which is the one thing this file exists
	// to prevent.
	test('server ids that tidy to the same thing still get different tool names', () => {
		const left = 'ws.github mcp';
		const right = 'ws.github.mcp';

		assert.strictEqual(qualifyTool(left, 'search'), qualifyTool(right, 'search'));
		assert.notStrictEqual(distinctToolName(left, 'search'), distinctToolName(right, 'search'));
	});

	test('a name made distinct is still a name the wires accept, and still splits back', () => {
		const name = distinctToolName('ws.a very long collection name.the server itself', 'read_some_file_or_other');

		assert.deepStrictEqual({
			fits: name.length <= NAME_LIMIT,
			safe: /^[a-zA-Z0-9_-]+$/.test(name),
			hasServer: splitToolName(name).server.length > 0,
		}, { fits: true, safe: true, hasServer: true });
	});
});
