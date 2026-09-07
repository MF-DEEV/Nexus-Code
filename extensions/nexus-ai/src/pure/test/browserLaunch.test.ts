/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { browserPaths, chooseChannel, chromiumRevisionIn, holdsChromium, installChromiumLaunch, isNexusBrowserServer, launchFor, PLAYWRIGHT_CLI, PLAYWRIGHT_MCP_CLI, PLAYWRIGHT_MCP_VERSION, playwrightCacheDirs, viewportOrDefault } from '../browserLaunch';

suite('Nexus AI - browser launch', () => {

	const extension = join(__dirname, '../../..');

	test('the server is the vendored one, run by the editor\'s own Node, isolated, headless by default, writing outside the workspace', () => {
		assert.deepStrictEqual(launchFor({ execPath: '/Applications/Nexus Code.app/Contents/MacOS/Nexus Code', cli: '/ext/node_modules/@playwright/mcp/cli.js', headless: true, channel: 'chrome', outputDir: '/tmp/nexus/browser', viewport: '1280x800', navigationTimeoutMs: 30000 }), {
			command: '/Applications/Nexus Code.app/Contents/MacOS/Nexus Code',
			args: ['/ext/node_modules/@playwright/mcp/cli.js', '--isolated', '--headless', '--browser', 'chrome', '--output-dir', '/tmp/nexus/browser', '--viewport-size', '1280x800', '--timeout-navigation', '30000', '--snapshot-mode', 'none', '--codegen', 'none', '--ignore-https-errors'],
			env: { ELECTRON_RUN_AS_NODE: '1' },
		});
		assert.ok(!launchFor({ execPath: 'x', cli: 'y', headless: false, channel: 'msedge', outputDir: 'x', viewport: '1280x800', navigationTimeoutMs: 1 }).args.includes('--headless'));
		assert.ok(/^\d+\.\d+\.\d+$/.test(PLAYWRIGHT_MCP_VERSION), 'an exact version, never a range or a tag');
	});

	test('the pinned version is the one the extension depends on, exactly, and it is on disk', () => {
		const manifest = JSON.parse(readFileSync(join(extension, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
		assert.strictEqual(manifest.dependencies?.['@playwright/mcp'], PLAYWRIGHT_MCP_VERSION, 'package.json pins the same version the code is written against');
		assert.ok(existsSync(join(extension, PLAYWRIGHT_MCP_CLI)), `${PLAYWRIGHT_MCP_CLI} is installed`);
		assert.ok(existsSync(join(extension, PLAYWRIGHT_CLI)), `${PLAYWRIGHT_CLI} is installed`);
		const installed = JSON.parse(readFileSync(join(extension, 'node_modules/@playwright/mcp/package.json'), 'utf8')) as { version: string };
		assert.strictEqual(installed.version, PLAYWRIGHT_MCP_VERSION);
	});

	test('a viewport that is not a size is not passed on', () => {
		assert.strictEqual(viewportOrDefault('1440x900'), '1440x900');
		assert.strictEqual(viewportOrDefault(' 1280x800 '), '1280x800');
		assert.strictEqual(viewportOrDefault('wide'), '1280x800');
		assert.strictEqual(viewportOrDefault('1280x800; rm -rf /'), '1280x800');
	});

	test('auto takes the first browser that is there, and a named one is taken as said', () => {
		assert.strictEqual(chooseChannel('auto', new Set(['msedge', 'chrome'])), 'chrome');
		assert.strictEqual(chooseChannel('auto', new Set(['msedge'])), 'msedge');
		assert.strictEqual(chooseChannel('auto', new Set(['chromium'])), 'chromium');
		assert.strictEqual(chooseChannel('auto', new Set()), undefined);
		assert.strictEqual(chooseChannel('chromium', new Set()), 'chromium');
	});

	test('the Chromium that counts as installed is the one revision the vendored Playwright will launch', () => {
		const pinned = JSON.stringify({ browsers: [{ name: 'chromium', revision: '1243', installByDefault: true }, { name: 'chromium-headless-shell', revision: '1243' }, { name: 'firefox', revision: '1542' }] });
		assert.strictEqual(chromiumRevisionIn(pinned), '1243');
		assert.strictEqual(chromiumRevisionIn('{ not json'), undefined);
		assert.strictEqual(chromiumRevisionIn('{}'), undefined);
		const cache = ['chromium-1194', 'chromium-1234', 'chromium_headless_shell-1234', 'ffmpeg-1011', 'webkit-2215'];
		assert.strictEqual(holdsChromium(cache, '1243'), false, 'older revisions on disk are not the one that launches');
		assert.strictEqual(holdsChromium([...cache, 'chromium-1243'], '1243'), true);
		assert.strictEqual(holdsChromium(cache, undefined), true, 'with no pin known, any full Chromium counts');
		assert.strictEqual(holdsChromium(['chromium_headless_shell-1243'], '1243'), false, 'the headless shell alone cannot run headed');
	});

	test('the paths looked at are the ones the browsers install to, per platform', () => {
		const mac = browserPaths({ platform: 'darwin', env: {}, home: '/Users/me' });
		assert.ok(mac.chrome.includes('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'));
		assert.ok(mac.msedge.includes('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'));
		const win = browserPaths({ platform: 'win32', env: { 'ProgramFiles': 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', 'LOCALAPPDATA': 'C:\\Users\\me\\AppData\\Local' }, home: 'C:\\Users\\me' });
		assert.deepStrictEqual(win.chrome, [
			'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
			'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
			'C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe',
		]);
		assert.deepStrictEqual(browserPaths({ platform: 'win32', env: {}, home: 'C:\\Users\\me' }).msedge, []);
		const linux = browserPaths({ platform: 'linux', env: {}, home: '/home/me' });
		assert.ok(linux.chrome.includes('/usr/bin/google-chrome'));
	});

	test('Playwright\'s own cache is looked in, and the environment may move it', () => {
		assert.deepStrictEqual(playwrightCacheDirs({ platform: 'darwin', env: {}, home: '/Users/me' }), ['/Users/me/Library/Caches/ms-playwright']);
		assert.deepStrictEqual(playwrightCacheDirs({ platform: 'linux', env: {}, home: '/home/me' }), ['/home/me/.cache/ms-playwright']);
		assert.deepStrictEqual(playwrightCacheDirs({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }, home: 'C:\\Users\\me' }), ['C:\\Users\\me\\AppData\\Local\\ms-playwright']);
		assert.deepStrictEqual(playwrightCacheDirs({ platform: 'linux', env: { PLAYWRIGHT_BROWSERS_PATH: '/opt/pw' }, home: '/home/me' }), ['/opt/pw']);
		assert.deepStrictEqual(playwrightCacheDirs({ platform: 'linux', env: { PLAYWRIGHT_BROWSERS_PATH: '0' }, home: '/home/me' }), ['/home/me/.cache/ms-playwright']);
	});

	test('the download runs the server\'s own copy of Playwright under the editor\'s Node, so the Chromium it fetches is the one it can drive', () => {
		assert.deepStrictEqual(installChromiumLaunch('/app/Nexus Code', '/ext/node_modules/playwright/cli.js'), { command: '/app/Nexus Code', args: ['/ext/node_modules/playwright/cli.js', 'install', 'chromium'], env: { ELECTRON_RUN_AS_NODE: '1' } });
	});

	test('the provided server is recognised by both halves of its id, so a lookalike in mcp.json is not', () => {
		assert.strictEqual(isNexusBrowserServer({ id: 'nexus-code.nexus-ai/Nexus Browser', collectionId: 'nexus-code.nexus-ai/nexusAi.browser' }), true);
		assert.strictEqual(isNexusBrowserServer({ id: 'mcp.config.usrlocalmcp.Nexus Browser', collectionId: 'mcp.config.usrlocalmcp' }), false);
		assert.strictEqual(isNexusBrowserServer({ id: 'nexus-code.nexus-ai/Other', collectionId: 'nexus-code.nexus-ai/nexusAi.browser' }), false);
	});
});
