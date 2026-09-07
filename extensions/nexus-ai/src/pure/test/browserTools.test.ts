/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { BROWSER_TOOLS, browserTool, browserToolNames, browserToolsFor, judgeBrowserCall, reservedBrowserNames, stillLocal } from '../browserTools';
import { PLAYWRIGHT_MCP_VERSION } from '../browserLaunch';
import { agentToolsFromMcp } from '../mcpAgentTools';
import { firstToolCall, namesOf, TOOLS, toolProtocol } from '../tools';

interface Fixture {
	readonly version: string;
	readonly tools: readonly { readonly name: string; readonly inputSchema: { readonly properties?: Record<string, { readonly enum?: string[] }>; readonly required?: string[] } }[];
}

suite('Nexus AI - browser tools', () => {

	const fixture = JSON.parse(readFileSync(join(__dirname, '../../../src/pure/test/fixtures', `playwright-mcp-${PLAYWRIGHT_MCP_VERSION}.json`), 'utf8')) as Fixture;

	test('every tool is verb_noun, shares no name with any parameter, and its example parses back whole', () => {
		const params = new Set([...TOOLS, ...BROWSER_TOOLS].flatMap(one => one.params.flatMap(param => [param.name, ...(param.aliases ?? [])])));
		for (const spec of BROWSER_TOOLS) {
			assert.ok(/^[a-z]+_[a-z_]+$/.test(spec.name), `${spec.name} is verb_noun`);
			for (const name of namesOf(spec)) {
				assert.ok(!params.has(name), `${name} is not a parameter name`);
			}
			const call = firstToolCall(spec.example, [...TOOLS, ...BROWSER_TOOLS]);
			assert.ok(call && call.name === spec.name && !call.missing, `${spec.name}'s example is a call to itself`);
			assert.ok(spec.summary.length + spec.example.length < 400, `${spec.name} stays short: a 16k window is the default`);
			assert.ok(!/localhost|https?:\/\/|e\d+\b/.test(spec.example), `${spec.name}'s example carries no URL, port or ref to copy`);
		}
	});

	test('no browser name is a built-in name, and the built-ins are untouched', () => {
		const builtIn = new Set(TOOLS.flatMap(namesOf));
		for (const name of browserToolNames()) {
			assert.ok(!builtIn.has(name), name);
		}
	});

	test('the server tool each one maps onto exists in the pinned version, and its required arguments are known', () => {
		assert.strictEqual(fixture.version, PLAYWRIGHT_MCP_VERSION, 'the fixture is a recording of the version this code is written against');
		const byName = new Map(fixture.tools.map(one => [one.name, one]));
		const required: Record<string, string[]> = {};
		for (const spec of BROWSER_TOOLS) {
			if (!spec.playwright) {
				continue;
			}
			const tool = byName.get(spec.playwright);
			assert.ok(tool, `${spec.playwright} is a tool of @playwright/mcp@${PLAYWRIGHT_MCP_VERSION}`);
			required[spec.playwright] = tool.inputSchema.required ?? [];
		}
		// What the translation in the runner has to supply. A change here on an upgrade is a change
		// to `toPlaywrightInput`, and this is the test that says so.
		assert.deepStrictEqual(required, {
			browser_navigate: ['url'],
			browser_snapshot: [],
			browser_console_messages: ['level'],
			browser_take_screenshot: ['scale'],
			browser_click: ['target'],
			browser_type: ['target', 'text'],
		});
		assert.deepStrictEqual(byName.get('browser_console_messages')!.inputSchema.properties!['level'].enum, ['error', 'warning', 'info', 'debug']);
		assert.deepStrictEqual(byName.get('browser_take_screenshot')!.inputSchema.properties!['scale'].enum, ['css', 'device']);
		assert.deepStrictEqual(byName.get('browser_take_screenshot')!.inputSchema.properties!['type'].enum, ['png', 'jpeg', 'webp']);
	});

	test('a tool is found by its name or any alias the model was trained on', () => {
		assert.strictEqual(browserTool('browser_navigate')?.name, 'open_page');
		assert.strictEqual(browserTool('Browser_Snapshot')?.name, 'read_page');
		assert.strictEqual(browserTool('click')?.name, 'click_element');
		assert.strictEqual(browserTool('run_server')?.name, 'start_server');
		assert.strictEqual(browserTool('read_file'), undefined);
	});

	test('a parameter written under the name Playwright used to give it is read', () => {
		const call = firstToolCall('<click_element>\n<ref>e3</ref>\n</click_element>', BROWSER_TOOLS);
		assert.deepStrictEqual([call?.name, call?.args, call?.missing], ['click_element', { target: 'e3' }, undefined]);
		const typed = firstToolCall('<tool_call>{"name": "type_text", "arguments": {"element": "Email", "text": "a@b"}}</tool_call>', BROWSER_TOOLS);
		assert.deepStrictEqual(typed?.args, { target: 'Email', text: 'a@b' });
	});

	test('nothing is taught where it cannot help', () => {
		const names = (offer: Parameters<typeof browserToolsFor>[0]) => browserToolsFor(offer).map(one => one.name);
		assert.deepStrictEqual(names({ browserReady: true, hasApp: true, startable: true, vision: true }), ['open_page', 'read_page', 'read_console', 'take_screenshot', 'click_element', 'type_text', 'start_server']);
		assert.deepStrictEqual(names({ browserReady: true, hasApp: true, startable: false, vision: false }), ['open_page', 'read_page', 'read_console', 'click_element', 'type_text']);
		assert.deepStrictEqual(names({ browserReady: false, hasApp: true, startable: true, vision: true }), ['start_server']);
		assert.deepStrictEqual(names({ browserReady: true, hasApp: false, startable: false, vision: true }), []);
	});

	test('the protocol teaches the browser in the same voice as the built-ins', () => {
		const taught = toolProtocol([...TOOLS, ...browserToolsFor({ browserReady: true, hasApp: true, startable: true, vision: false })]);
		assert.ok(taught.includes('open_page — Open a page of the running app'));
		assert.ok(taught.includes('<open_page>\n</open_page>'));
		assert.ok(!taught.includes('browser_navigate'), 'aliases are read, never taught');
	});

	test('opening asks off this machine and refuses what is not a page; reading never asks', () => {
		const known = ['http://192.168.1.20:3000'];
		const judge = (name: Parameters<typeof judgeBrowserCall>[0]['name'], args: Record<string, string>, currentUrl?: string) =>
			judgeBrowserCall({ name, args, knownOrigins: known, currentUrl }).verdict;
		assert.strictEqual(judge('open_page', {}), 'allow');
		assert.strictEqual(judge('open_page', { url: 'http://localhost:5173/' }), 'allow');
		assert.strictEqual(judge('open_page', { url: 'http://192.168.1.20:3000/admin' }), 'allow');
		assert.strictEqual(judge('open_page', { url: 'https://accounts.google.com/' }), 'ask');
		assert.strictEqual(judge('open_page', { url: 'file:///etc/passwd' }), 'refuse');
		assert.strictEqual(judge('read_page', {}, 'https://example.com/'), 'allow');
		assert.strictEqual(judge('read_console', {}, 'https://example.com/'), 'allow');
		assert.strictEqual(judge('take_screenshot', {}, 'https://example.com/'), 'allow');
		assert.strictEqual(judge('click_element', { target: 'Save' }, 'http://localhost:5173/'), 'allow');
		assert.strictEqual(judge('click_element', { target: 'Save' }, 'https://example.com/'), 'ask');
		assert.strictEqual(judge('type_text', { target: 'q', text: 'x' }, 'https://example.com/'), 'ask');
		assert.strictEqual(judge('start_server', { command: 'npm run dev' }), 'allow');
		assert.strictEqual(judgeBrowserCall({ name: 'open_page', args: { url: 'https://accounts.google.com/' }, knownOrigins: [], currentUrl: undefined }).because, 'https://accounts.google.com/ is not on this machine');
	});

	test('a page that left the app is noticed', () => {
		assert.strictEqual(stillLocal('http://localhost:5173/x', []), true);
		assert.strictEqual(stillLocal('https://accounts.google.com/', []), false);
		assert.strictEqual(stillLocal(undefined, []), true);
	});

	test('a reader\'s own Playwright server may not take the browser\'s names as bare aliases', () => {
		const offered = browserToolsFor({ browserReady: true, hasApp: true, startable: true, vision: true });
		const reserved = reservedBrowserNames(offered);
		assert.ok(reserved.includes('browser_navigate') && reserved.includes('open_page') && reserved.includes('target') && reserved.includes('ref'));
		const theirs = [{
			name: 'pw__browser_navigate', description: 'Navigate', inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
			server: 'pw', serverName: 'Playwright', tool: 'browser_navigate', annotations: { declared: true },
		}];
		const specs = agentToolsFromMcp(theirs, 24, reserved);
		assert.deepStrictEqual(specs.map(one => [one.name, one.aliases]), [['pw__browser_navigate', undefined]]);
		// And a server tool whose whole name is one of ours is dropped, as a built-in's would be.
		const shadow = [{ ...theirs[0], name: 'open_page', tool: 'open_page' }];
		assert.deepStrictEqual(agentToolsFromMcp(shadow, 24, reserved), []);
	});
});
