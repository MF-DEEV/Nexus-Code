/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync, statSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '../../..');

function read(...parts: string[]): string {
	return readFileSync(join(ROOT, ...parts), 'utf8');
}

suite('Nexus AI - the panel\'s own chrome', () => {

	// There is one row of chrome above the panel and it is the view's own title bar. A control drawn
	// in the webview as well lands a second button a few pixels below the one already there, which
	// is what shipped once: two plus signs, one above the other.
	test('the conversation controls are contributed to the view title, and drawn nowhere else', () => {
		const markup = read('media', 'panel.html');
		const manifest: { contributes?: { menus?: Record<string, { command?: string; group?: string }[]> } } = JSON.parse(read('package.json'));

		assert.deepStrictEqual({
			drawnInThePanel: ['id="bar"', 'id="chat-title"', 'id="history"', 'id="new-chat"'].filter(one => markup.includes(one)),
			contributed: (manifest.contributes?.menus?.['view/title'] ?? []).map(one => `${one.command} ${one.group}`),
		}, {
			drawnInThePanel: [],
			contributed: ['nexusAi.newChat navigation@1', 'nexusAi.showHistory navigation@2'],
		});
	});

	// That title is the one row: with nothing asked yet it is the container's own name, and the
	// workbench writes "<container>: <view>" the moment the two differ. Renaming either one alone
	// is how the panel comes to be called "Nexus AI: Chat".
	test('the view carries the container\'s name, and every contributed command exists', () => {
		type Manifest = {
			contributes: {
				viewsContainers: { secondarySidebar: { title: string }[] };
				views: Record<string, { name: string }[]>;
				commands: { command: string }[];
				menus: Record<string, { command: string }[]>;
			};
		};
		const { contributes } = JSON.parse(read('package.json')) as Manifest;
		const declared = new Set(contributes.commands.map(one => one.command));
		const entry = read('src', 'extension.ts');

		assert.deepStrictEqual({
			container: contributes.viewsContainers.secondarySidebar[0].title,
			view: contributes.views['nexus-ai'][0].name,
			undeclared: contributes.menus['view/title'].filter(one => !declared.has(one.command)).map(one => one.command),
			unregistered: contributes.menus['view/title'].filter(one => !entry.includes(`'${one.command}'`)).map(one => one.command),
		}, {
			container: 'Nexus AI',
			view: 'Nexus AI',
			undeclared: [],
			unregistered: [],
		});
	});

	// The mark on the empty screen and the one behind it are the product's own drawing, from the
	// same file - not a redrawing of it in code, which is what was there and looked like it.
	test('the product mark is the artwork, named where the CSP allows it', () => {
		const style = read('media', 'main.css');
		const named = ['#watermark {', '#empty-mark {'].filter(head => {
			const start = style.indexOf(head);
			return start >= 0 && style.slice(start, style.indexOf('}', start)).includes(`url('nexus-mark.png')`);
		});

		assert.deepStrictEqual({
			named,
			leftToTheStylesheet: read('media', 'panel.html').includes('<div id="empty-mark" aria-hidden="true"></div>'),
			artworkIsThere: statSync(join(ROOT, 'media', 'nexus-mark.png')).size > 1024,
		}, {
			named: ['#watermark {', '#empty-mark {'],
			leftToTheStylesheet: true,
			artworkIsThere: true,
		});
	});

	// media/main.js is read off disk every time a view is built, while the markup around it is a
	// template the extension fills in and caches. An element renamed on one side and not the other
	// is therefore not a compile error and not a missing file: it is drawPicker() throwing partway,
	// which reads as "the picker is broken" rather than as a typo. The same trap the Blueprint
	// panel's own chrome test was written for.
	test('every element the script reaches for is in the markup', () => {
		const markup = read('media', 'panel.html');
		const wanted = [...read('media', 'main.js').matchAll(/\$\('([a-z0-9-]+)'\)/g)].map(one => one[1]);
		const missing = [...new Set(wanted)].filter(id => !markup.includes(`id="${id}"`));

		assert.deepStrictEqual(missing, []);
	});

	// Choosing a model and installing one are two different jobs, and the popup used to draw two
	// identical-looking fields for them one above the other. The tabs are what separate them now:
	// installing belongs to the half where there is something to install, connecting to the other.
	test('the picker has its two halves, and a footer for each', () => {
		const markup = read('media', 'panel.html');
		const script = read('media', 'main.js');

		assert.deepStrictEqual({
			inTheMarkup: ['id="picker-tabs"', 'id="picker-columns"', 'id="connect-service"', 'role="tablist"'].filter(one => markup.includes(one)),
			bothFootersAreSwitched: script.includes(`installPanel.hidden = pickerTab !== 'local'`)
				&& script.includes(`connectPanel.hidden = pickerTab !== 'cloud'`),
			// Every decision about a model is made in src/pure/picker.ts and pushed over; the panel
			// draws what it is given. A tab worked out here would be a second answer to the question.
			drawnFromWhatWasSent: script.includes('pickerViews[pickerTab]'),
		}, {
			inTheMarkup: ['id="picker-tabs"', 'id="picker-columns"', 'id="connect-service"', 'role="tablist"'],
			bothFootersAreSwitched: true,
			drawnFromWhatWasSent: true,
		});
	});

	// The panel's CSP is style-src ${cspSource} with no 'unsafe-inline', so a style attribute is
	// dropped without a word. That is how the watermark shipped invisible once.
	test('nothing in the markup carries a style attribute', () => {
		const offending = (read('media', 'panel.html').match(/\sstyle="/g) ?? []).length;

		assert.strictEqual(offending, 0);
	});
});
