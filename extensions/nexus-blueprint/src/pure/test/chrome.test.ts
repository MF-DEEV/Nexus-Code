/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Holding the canvas and the markup it is drawn into against each other.
//
// The bar and the surface are written in canvasPanel.ts; canvas.js is read off disk beside them and
// reaches into them by id. Neither side type-checks the other, so an element added to one and not
// the other is a mismatch nothing catches - and the way it fails is the worst kind: `draw()` throws
// partway, leaving the picker filled, the status line empty and no nodes at all, which reads as
// "the graph is broken" rather than "an element is missing".
//
// That happened. This is the test that would have said so.

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

const here = path.join(__dirname, '..', '..', '..');

function read(...parts: string[]): string {
	return fs.readFileSync(path.join(here, ...parts), 'utf8');
}

/** Every id `canvas.js` looks up, in the order it looks them up. */
function queried(script: string): string[] {
	return [...script.matchAll(/getElementById\('([^']+)'\)/g)].map(match => match[1]);
}

/** Every id the markup actually defines. */
function defined(source: string): string[] {
	return [...source.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]);
}

suite('Nexus Blueprint - the canvas and the markup it is drawn into', () => {

	test('every element the canvas reaches for is one the panel writes', () => {
		const script = read('media', 'canvas.js');
		const panel = read('src', 'canvasPanel.ts');
		const available = new Set(defined(panel));

		assert.deepStrictEqual(queried(script).filter(id => !available.has(id)), []);
	});

	// The other direction is not an error - markup may hold things only the stylesheet cares about -
	// but an id written and never reached for is usually one whose code was removed and forgotten.
	test('the ids are read from both sides at all, so this test cannot pass by finding nothing', () => {
		assert.deepStrictEqual({
			canvasReachesFor: queried(read('media', 'canvas.js')).length > 10,
			panelWrites: defined(read('src', 'canvasPanel.ts')).length > 10,
		}, {
			canvasReachesFor: true,
			panelWrites: true,
		});
	});
});
