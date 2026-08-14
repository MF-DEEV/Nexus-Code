/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '../../..');

function json(file: string): { contributes?: { menus?: Record<string, unknown[]> } } {
	return JSON.parse(readFileSync(join(ROOT, file), 'utf8'));
}

suite('Nexus AI - the one row of chrome', () => {

	// The view's title bar sits a few pixels above the panel's own bar, so anything contributed to
	// it lands next to the button already drawn there. Two plus signs is what shipped once.
	test('the panel draws its own bar, so it contributes nothing to the view title', () => {
		const markup = readFileSync(join(ROOT, 'media', 'panel.html'), 'utf8');

		assert.deepStrictEqual({
			drawsItsOwn: ['id="history"', 'id="new-chat"'].filter(one => markup.includes(one)),
			contributed: json('package.json').contributes?.menus?.['view/title'] ?? [],
		}, {
			drawsItsOwn: ['id="history"', 'id="new-chat"'],
			contributed: [],
		});
	});
});
