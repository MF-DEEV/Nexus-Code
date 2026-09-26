/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// How the graph's chrome moves is Animate UI's, shared with every other webview through
// nexusMotion.css and nexusMotion.js. The pieces live in three files that cannot see each other -
// the markup that loads them, the script that drives the pill, the stylesheet that moves the rest -
// so this is what holds them together.

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

const root = path.join(__dirname, '..', '..', '..');

function read(...parts: string[]): string {
	return fs.readFileSync(path.join(root, ...parts), 'utf8');
}

suite('Nexus Graph - how the chrome moves', () => {

	test('the shared motion files load before the graph\'s own, under the nonce the rest has', () => {
		const provider = read('src', 'graphViewProvider.ts');
		const at = (needle: string) => provider.indexOf(needle);

		assert.deepStrictEqual({
			stylesheet: at('href="${motionStyleUri}"') !== -1 && at('href="${motionStyleUri}"') < at('href="${styleUri}"'),
			script: at('<script nonce="${nonce}" src="${motionScriptUri}"></script>') !== -1
				&& at('src="${motionScriptUri}"') < at('src="${scriptUri}"'),
			shipped: ['nexusMotion.css', 'nexusMotion.js'].every(name => fs.existsSync(path.join(root, 'media', name))),
		}, { stylesheet: true, script: true, shipped: true });
	});

	// The level of detail is one pill that slides between Modules and Files. The button under it gives
	// up its own ground only while the pill is drawn, so with no script, or before the controls have
	// a size to measure, the choice is still marked.
	test('the pill follows the chosen level, and the buttons give up their ground only to it', () => {
		const script = read('media', 'graph.js');
		const css = read('media', 'graph.css');

		assert.deepStrictEqual({
			moved: script.includes(`modeIndicator?.moveTo(controlsEl.querySelector('[data-mode][aria-selected="true"]'))`),
			onlyWhileDrawn: css.includes(`.segmented:has(> .segmented-indicator:not([hidden])) button[aria-selected='true']`),
		}, { moved: true, onlyWhileDrawn: true });
	});

	// Cytoscape moves the camera from script, where neither the system's switch nor the workbench's
	// class reaches it; every one of its animations is asked how long it may take.
	test('the camera moves take no time where the reader asked for less motion', () => {
		const script = read('media', 'graph.js');
		const animations = script.match(/cy\.animate\(\{[^}]*\}[^)]*\)/g) ?? [];

		assert.deepStrictEqual({
			count: animations.length > 0,
			allAsk: animations.every(one => /duration: moving\(\d+\)/.test(one)),
			asksBothSwitches: read('media', 'nexusMotion.js').includes(`document.body.classList.contains('vscode-reduce-motion')`)
				&& read('media', 'nexusMotion.js').includes(`matchMedia('(prefers-reduced-motion: reduce)')`),
		}, { count: true, allAsk: true, asksBothSwitches: true });
	});
});
