/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { catalogEntry, closedApp, installableOf, installedServer, launchOf, markOfServer, MCP_CATALOG, onPath, PROTOCOL_MARK } from '../mcpCatalog';
import { McpServerView } from '../mcpState';

/** The marks the window draws, read out of the core file one line per brand. */
function marks(): Map<string, string[]> {
	const core = readFileSync(join(__dirname, '../../../../..', 'src/vs/workbench/contrib/nexus/browser/mcpMarks.ts'), 'utf8');
	const found = new Map<string, string[]>();
	for (const line of core.matchAll(/^\t([\w-]+): \[(.*)\],$/gm)) {
		found.set(line[1], [...line[2].matchAll(/'([^']*)'/g)].map(one => one[1]));
	}
	assert.ok(found.size > 0, 'mcpMarks.ts holds no marks this test can read');
	return found;
}

function server(label: string): McpServerView {
	return { id: `profile.${label}`, label, collectionId: 'profile', collectionLabel: 'User', origin: '', state: 'stopped', error: '', enabled: true, toolsAreLive: false, instructions: '', tools: [], removable: true };
}

function entry(id: string) {
	const found = catalogEntry(id);
	assert.ok(found, `${id} is not in the catalogue`);
	return found;
}

suite('Nexus AI - the MCP catalogue', () => {

	test('every server has a name of its own and a logo to draw', () => {
		const set = marks();
		const ids = MCP_CATALOG.map(one => one.id);

		assert.deepStrictEqual({
			duplicates: ids.filter((one, index) => ids.indexOf(one) !== index),
			unmarked: MCP_CATALOG.filter(one => !set.has(one.mark)).map(one => one.id),
			unused: [...set.keys()].filter(mark => !MCP_CATALOG.some(one => one.mark === mark)),
			// The id is the key in mcp.json and the label the editor lists the server by.
			unusable: ids.filter(one => !/^[a-z][a-z0-9-]*$/.test(one)),
		}, { duplicates: [], unmarked: [], unused: [], unusable: [] });
	});

	// The mark is filled with the theme's foreground, so it reads on both themes and never in a
	// colour of its own. Measured against the median coordinate: the 24 grid, not a 1024 one.
	test('the logos are single-colour paths on the 24 grid', () => {
		const offGrid: string[] = [];
		const notAPath: string[] = [];
		for (const [mark, paths] of marks()) {
			for (const d of paths) {
				if (!/^[MmLlHhVvCcSsQqTtAaZz0-9.,\s-]+$/.test(d) || !/^[Mm]/.test(d)) {
					notAPath.push(mark);
				}
				const numbers = [...d.matchAll(/-?\d*\.?\d+/g)].map(one => Math.abs(Number(one[0]))).sort((a, b) => a - b);
				if (numbers[Math.floor(numbers.length / 2)] > 24) {
					offGrid.push(mark);
				}
			}
		}
		assert.deepStrictEqual({ offGrid, notAPath }, { offGrid: [], notAPath: [] });
	});

	test('no secret is ever written into the config, only a reference to one', () => {
		const leaks: string[] = [];
		for (const one of MCP_CATALOG) {
			const written = JSON.stringify(installableOf(one, new Set(one.inputs.map(input => input.id))));
			for (const input of one.inputs) {
				if (!written.includes(`\${input:${input.id}}`)) {
					leaks.push(`${one.id}: ${input.id} is not referred to`);
				}
			}
			const declared = JSON.stringify(one.config);
			for (const [, id] of declared.matchAll(/\$\{input:([\w.-]+)\}/g)) {
				if (!one.inputs.some(input => input.id === id)) {
					leaks.push(`${one.id}: refers to ${id}, which it never asks for`);
				}
			}
		}
		assert.deepStrictEqual(leaks, []);
	});

	// Over plain HTTP a token or a page of somebody's issues goes past everyone on the network. The
	// one exception answers on this machine's loopback, inside the Figma app.
	test('a remote server is reached over https, and only the Figma app on loopback', () => {
		const plain = MCP_CATALOG
			.filter(one => one.config.type === 'http' && !one.config.url.startsWith('https://'))
			.map(one => one.config.type === 'http' ? one.config.url : '');
		assert.deepStrictEqual(plain, ['http://127.0.0.1:3845/mcp']);
	});

	test('an optional value left empty takes what refers to it out of the config', () => {
		const github = entry('github');
		const postgres = entry('postgres');

		assert.deepStrictEqual({
			signedIn: installableOf(github, new Set()),
			withToken: installableOf(github, new Set(['github-token'])),
			context7: installableOf(entry('context7'), new Set()),
			// A required value stays even when it was not typed: the editor asks for it on start.
			postgres: installableOf(postgres, new Set()).config,
		}, {
			signedIn: {
				name: 'github',
				config: { type: 'http', url: 'https://api.githubcopilot.com/mcp/', headers: { 'X-MCP-Toolsets': 'repos,issues,pull_requests,actions' } },
				inputs: [],
			},
			withToken: {
				name: 'github',
				config: { type: 'http', url: 'https://api.githubcopilot.com/mcp/', headers: { 'X-MCP-Toolsets': 'repos,issues,pull_requests,actions', 'Authorization': 'Bearer ${input:github-token}' } },
				inputs: [{ id: 'github-token', type: 'promptString', description: github.inputs[0].label, password: true }],
			},
			context7: { name: 'context7', config: { type: 'http', url: 'https://mcp.context7.com/mcp' }, inputs: [] },
			postgres: { type: 'stdio', command: 'uvx', args: ['postgres-mcp', '--access-mode=restricted'], env: { 'DATABASE_URI': '${input:postgres-database-uri}' } },
		});
	});

	test('the config written is a copy, not the catalogue itself', () => {
		const memory = entry('memory');
		const written = installableOf(memory, new Set()).config;
		assert.ok(written.type === 'stdio');
		(written.args as string[]).push('--changed');
		assert.deepStrictEqual(memory.config.type === 'stdio' && memory.config.args, ['-y', '@modelcontextprotocol/server-memory']);
	});

	test('a server is found among the listed ones by its name, whatever its case', () => {
		const context7 = entry('context7');
		assert.deepStrictEqual({
			found: installedServer(context7, [server('memory'), server('Context7')])?.label,
			none: installedServer(context7, [server('context')]),
		}, { found: 'Context7', none: undefined });
	});

	test('the card says what will run', () => {
		assert.deepStrictEqual(
			[launchOf(entry('memory')), launchOf(entry('linear'))],
			['npx -y @modelcontextprotocol/server-memory', 'https://mcp.linear.app/mcp']);
	});

	test('a command is found on the PATH the way a spawn finds it', () => {
		const files = new Set(['/usr/local/bin/npx', 'C:\\Program Files\\nodejs\\npx.cmd']);
		const exists = (file: string) => files.has(file);
		assert.deepStrictEqual({
			mac: onPath('npx', { PATH: '/usr/bin:/usr/local/bin/' }, 'darwin', exists),
			macMissing: onPath('uvx', { PATH: '/usr/bin:/usr/local/bin' }, 'darwin', exists),
			// Windows spells it Path as often as PATH, and finds npx as npx.cmd.
			windows: onPath('npx', { Path: 'C:\\Windows;C:\\Program Files\\nodejs\\', PATHEXT: '.COM;.EXE;.BAT;.CMD' }, 'win32', exists),
			noPath: onPath('npx', {}, 'linux', exists),
		}, { mac: true, macMissing: false, windows: true, noPath: false });
	});

	test('a server inside an app that is not answering is told apart from one that failed', () => {
		const refused = (label: string, address: string) => ({ ...server(label), state: 'error', error: `Error sending message to http://${address}/mcp: TypeError: fetch failed: connect ECONNREFUSED ${address}` });
		assert.deepStrictEqual({
			closed: closedApp(refused('figma', '127.0.0.1:3845'))?.id,
			anyCase: closedApp(refused('Figma', '127.0.0.1:3845'))?.id,
			// Pointed somewhere else by hand, it is the reader's server and keeps its own error.
			elsewhere: closedApp(refused('figma', '127.0.0.1:9999')),
			otherFailure: closedApp({ ...server('figma'), state: 'error', error: 'Error sending message to http://127.0.0.1:3845/mcp: 500 Internal Server Error' }),
			notFailed: closedApp({ ...refused('figma', '127.0.0.1:3845'), state: 'stopped' }),
			notAnApp: closedApp(refused('linear', '127.0.0.1:3845')),
		}, { closed: 'figma', anyCase: 'figma', elsewhere: undefined, otherFailure: undefined, notFailed: undefined, notAnApp: undefined });
	});

	test('a listed server wears its catalogue logo, and the protocol\'s where it has none', () => {
		assert.deepStrictEqual(
			[markOfServer(server('Linear')), markOfServer(server('memory')), markOfServer(server('my-own')), markOfServer(server('Nexus Browser'))],
			['linear', 'modelcontextprotocol', PROTOCOL_MARK, PROTOCOL_MARK]);
	});
});
