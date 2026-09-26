/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { BROWSER_PROVIDER_ID, BROWSER_SERVER_LABEL } from '../pure/browserLaunch';
import { BROWSER_TOOLS } from '../pure/browserTools';

const ROOT = path.join(__dirname, '..', '..');

function read(relative: string): string {
	return fs.readFileSync(path.join(ROOT, relative), 'utf8');
}

function body(source: string, name: string): string {
	const start = source.indexOf(`private async ${name}(`);
	assert.ok(start >= 0, `${name} is not declared where this test looks for it`);
	return source.slice(start, source.indexOf('\n\tprivate ', start + 1));
}

/**
 * The browser is wired through five files that never type-check each other: the manifest that
 * names the provider, the code that registers it, the runner that routes to it, the loop that
 * draws its pictures, and the panel that draws the chip. Each of these is a place the feature
 * silently stops working, so each is read here.
 */
suite('Nexus AI - the browser is wired where it is said to be', () => {

	const manifest = JSON.parse(read('package.json')) as {
		dependencies?: Record<string, string>;
		contributes: {
			mcpServerDefinitionProviders?: { id: string; label: string }[];
			commands: { command: string }[];
			configuration: { properties: Record<string, { default: unknown; type: string }> };
		};
	};

	test('the provider the manifest declares is the one the code registers, under the same label', () => {
		assert.deepStrictEqual(manifest.contributes.mcpServerDefinitionProviders, [{ id: BROWSER_PROVIDER_ID, label: BROWSER_SERVER_LABEL }]);
		const server = read('src/browserServer.ts');
		assert.ok(server.includes('vscode.lm.registerMcpServerDefinitionProvider(BROWSER_PROVIDER_ID,'), 'registered under the constant, not a second spelling');
		assert.ok(server.includes('new vscode.McpStdioServerDefinition(BROWSER_SERVER_LABEL,'), 'labelled with the constant');
	});

	test('the server is run from the vendored package by the editor\'s own Node, never fetched', () => {
		const launch = read('src/pure/browserLaunch.ts');
		assert.ok(!/npx/.test(launch.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '')), 'no npx outside the comments that say why not');
		assert.ok(launch.includes(`ELECTRON_RUN_AS_NODE: '1'`));
		const server = read('src/browserServer.ts');
		assert.ok(server.includes('execPath: process.execPath'));
	});

	test('every browser setting the code reads is declared, with the same default', () => {
		const reads = [...read('src/browserServer.ts').matchAll(/config\.get<[^>]+>\('(browser\.[\w.]+)',\s*([^)]+?)\)/g)].map(one => [one[1], one[2].trim()] as const);
		assert.ok(reads.length >= 6, 'the settings are read where this test looks for them');
		const declared = Object.keys(manifest.contributes.configuration.properties).filter(one => one.startsWith('nexusAi.browser.')).map(one => one.slice('nexusAi.'.length)).sort();
		assert.deepStrictEqual(reads.map(one => one[0]).sort(), declared);
		for (const [key, written] of reads) {
			const property = manifest.contributes.configuration.properties[`nexusAi.${key}`];
			const literal = written === 'true' ? true : written === 'false' ? false : /^\d+$/.test(written) ? Number(written) : /^'[^']*'$/.test(written) ? written.slice(1, -1) : undefined;
			assert.strictEqual(literal, property.default, `${key} is read with the default the manifest declares`);
		}
	});

	test('the commands the palette offers are registered', () => {
		const extension = read('src/extension.ts');
		for (const command of ['nexusAi.browser.installChromium', 'nexusAi.browser.openApp', 'nexusAi.browser.forget']) {
			assert.ok(manifest.contributes.commands.some(one => one.command === command), `${command} is declared`);
			assert.ok(extension.includes(`registerCommand('${command}'`), `${command} is registered`);
		}
	});

	test('a server command handed to run_command is started rather than waited for, before it is judged - and only a real one, only where it was taught', () => {
		const runner = read('src/agent/toolRunner.ts');
		const run = body(runner, 'runCommand');
		assert.ok(run.indexOf('startsAServer(command)') < run.indexOf('judgeCommand(command'), run);
		assert.ok(run.includes(`this.browser?.offers('start_server') && startsAServer(command)`), 'routed on the precise matcher, gated on the tool having been taught');
		assert.ok(!run.includes('looksLikeServerCommand'), 'the generous matcher orders terminals and routes nothing');
		assert.ok(run.includes(`name: 'start_server'`));
	});

	test('the page is asked after the editor is, in both of the places a change is made, and the buffers are saved first', () => {
		const runner = read('src/agent/toolRunner.ts');
		for (const name of ['editFile', 'writeFile']) {
			const change = body(runner, name);
			assert.ok(change.indexOf('this.caused(') < change.indexOf('this.pageCaused('), `${name} asks the editor before the page`);
		}
		const page = body(runner, 'pageCaused');
		assert.ok(page.indexOf('this.browser?.wouldCheck(path)') < page.indexOf('this.saveWhatWasWritten()'), 'nothing is saved unless a check is going to happen');
		assert.ok(page.indexOf('this.saveWhatWasWritten()') < page.indexOf('checkAfterChange('), 'the file is on disk before the page is reloaded');
		assert.ok(page.includes('Saved first so the page could see the change:'), 'and the model is told which files went to disk');
		const dispatch = runner.slice(runner.indexOf('async run(call: ToolCall'), runner.indexOf('private async readFile('));
		assert.ok(dispatch.indexOf('this.saveWhatWasWritten()') < dispatch.indexOf('this.browser.run('), 'the file is on disk before the page is opened');
	});

	test('the loop puts a picture away before it draws the row, and keeps pictures only on the newest result', () => {
		const session = read('src/agent/agentSession.ts');
		// The finished row is the one written over several lines; the single-line `steps[at] = {…}`
		// above it is the "waiting for you" label, which has nothing to do with a picture.
		assert.ok(session.indexOf('await hooks.keep(outcome.figure') < session.indexOf('steps[at] = {\n'));
		assert.ok(session.includes('withNewestPictures(transcript)'));
	});

	test('the panel draws the chip and the pictures from what it is sent, and sends back what it is clicked', () => {
		const panel = read('media/main.js');
		const provider = read('src/chatViewProvider.ts');
		assert.ok(panel.includes(`case 'browser':`) && provider.includes(`type: 'browser'`));
		for (const posted of ['openImage', 'openApp']) {
			assert.ok(panel.includes(`type: '${posted}'`), `${posted} is posted`);
			assert.ok(provider.includes(`case '${posted}':`), `${posted} is handled`);
		}
		assert.ok(panel.includes('function figureOf(image)') && panel.includes('function consoleRow(one)'));
		const row = /<button id="browser"[^>]*>/.exec(read('media/panel.html'))?.[0] ?? '';
		assert.ok(row.includes('role="menuitem"') && row.includes('hidden'), 'the app is a row under the plus, hidden until there is one');
		assert.ok(!row.includes('aria-haspopup'), 'the row opens no list and says so by having no popup');
	});

	test('the pictures on the trail are held against the sweep, and read back with the turns', () => {
		const provider = read('src/chatViewProvider.ts');
		const held = provider.slice(provider.indexOf('private heldPictures()'), provider.indexOf('private async readPictures('));
		assert.ok(held.includes('step.image'), 'a step\'s picture is held');
		const reading = body(provider, 'readPictures');
		assert.ok(reading.includes('step.image'), 'a step\'s picture is read back');
	});

	test('every browser tool the model may be taught says what it is doing while it runs', () => {
		for (const tool of BROWSER_TOOLS) {
			assert.ok(tool.running && tool.running !== tool.name, tool.name);
		}
		const session = read('src/agent/agentSession.ts');
		assert.ok(session.includes('known.find(one => one.name === name)?.running'), 'the loop reads it');
	});

	test('the vendored server is a production dependency, so the build ships it', () => {
		assert.ok(manifest.dependencies?.['@playwright/mcp'], 'declared under dependencies, not devDependencies');
		assert.ok(!read('.vscodeignore').split('\n').some(line => line.trim() === 'node_modules/**' || line.trim() === 'node_modules'), 'node_modules is not ignored on packaging');
	});
});
