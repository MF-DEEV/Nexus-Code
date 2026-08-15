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

	// The view's title bar sits a few pixels above the panel's own bar, so anything contributed to
	// it lands next to the button already drawn there. Two plus signs is what shipped once.
	test('the panel draws its own bar, so it contributes nothing to the view title', () => {
		const markup = read('media', 'panel.html');
		const manifest: { contributes?: { menus?: Record<string, unknown[]> } } = JSON.parse(read('package.json'));

		assert.deepStrictEqual({
			drawsItsOwn: ['id="history"', 'id="new-chat"'].filter(one => markup.includes(one)),
			contributed: manifest.contributes?.menus?.['view/title'] ?? [],
		}, {
			drawsItsOwn: ['id="history"', 'id="new-chat"'],
			contributed: [],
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
});
