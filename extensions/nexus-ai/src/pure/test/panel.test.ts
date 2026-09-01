/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync, statSync } from 'fs';
import { join } from 'path';
import { MODES } from '../modes';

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

	// The panel's CSP is style-src ${cspSource} with no 'unsafe-inline', so a style attribute is
	// dropped without a word. That is how the watermark shipped invisible once.
	test('nothing in the markup carries a style attribute', () => {
		const offending = (read('media', 'panel.html').match(/\sstyle="/g) ?? []).length;

		assert.strictEqual(offending, 0);
	});

	// `execCommand('insertText')` returns false and does nothing on a contenteditable that has never
	// held anything - not an error, nothing - so pasting into the empty composer lost the paste
	// entirely while typing and Shift+Enter both worked. Measured: click the empty field, Ctrl+V,
	// and the clipboard arrives in the event and goes nowhere.
	test('pasting does not depend on execCommand succeeding', () => {
		const drawn = read('media', 'main.js');
		const handler = /addEventListener\('paste'[\s\S]{0,400}?\n\t\}\);/.exec(drawn)?.[0] ?? '';

		assert.deepStrictEqual({
			interceptsPaste: handler.includes('preventDefault'),
			goesThroughTheHelper: handler.includes('insertAtCaret'),
			// The helper is what holds the fallback, and the fallback is the whole point.
			fallsBackToARange: /if \(document\.execCommand\('insertText'[\s\S]{0,600}?insertNode/.test(drawn),
			saysItChanged: handler.includes('new Event(\'input\''),
		}, {
			interceptsPaste: true,
			goesThroughTheHelper: true,
			fallsBackToARange: true,
			saysItChanged: true,
		});
	});

	// Left in the inline flow, the generated box is something the caret can sit *after*: type a
	// word, delete it, and the caret is drawn at the end of the placeholder rather than at the
	// start of an empty field.
	test('the placeholder is out of the inline flow, so nothing can sit after it', () => {
		const styles = read('media', 'main.css');
		const rule = /#prompt\.is-blank::before \{[^}]*\}/.exec(styles)?.[0] ?? '';

		assert.deepStrictEqual({
			outOfFlow: /position:\s*absolute/.test(rule),
			// Absolute positioning needs something to be absolute against, or it escapes to the page.
			anchored: /#prompt \{[^}]*position:\s*relative/.test(styles),
			notSelectable: /user-select:\s*none/.test(rule),
		}, {
			outOfFlow: true,
			anchored: true,
			notSelectable: true,
		});
	});

	// A mode names its glyph, the panel draws it, and a name the panel has never heard of falls
	// back to the general mark without a word - so a new mode arrives looking like a placeholder
	// and nothing says why. The two lists are held against each other here instead.
	test('every mode names a glyph the panel can actually draw', () => {
		const drawn = read('media', 'main.js');
		const known = new Set([...drawn.matchAll(/^\t\t(\w+): '[^']+',$/gm)].map(one => one[1]));

		assert.deepStrictEqual(MODES.filter(mode => !known.has(mode.glyph)).map(mode => mode.glyph), []);
	});

	test('no two modes share a glyph, which is the only thing telling them apart at 14px', () => {
		const used = MODES.map(mode => mode.glyph);

		assert.deepStrictEqual(used, [...new Set(used)]);
	});
});
