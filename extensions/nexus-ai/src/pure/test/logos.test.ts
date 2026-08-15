/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { faceOf, MAKERS } from '../models';

const MEDIA = join(__dirname, '../../../media');

/**
 * The mark set as the panel sees it: the file is a browser script that fills in one global. An
 * empty set is treated as a failure to load rather than as a set with nothing in it, or the tests
 * below would all pass on a file that never ran.
 */
function marks(): Record<string, string> {
	const source = readFileSync(join(MEDIA, 'logos.js'), 'utf8');
	const window: { NEXUS_MODEL_LOGOS?: Record<string, string> } = {};
	new Function('window', source)(window);
	const found = window.NEXUS_MODEL_LOGOS ?? {};
	assert.ok(Object.keys(found).length > 0, 'media/logos.js set no marks');
	return found;
}

/** No published mark was found for Nomic, whose models are embeddings: never something to talk to. */
const UNMARKED = ['nomic'];

suite('Nexus AI - the makers\' marks', () => {

	test('every maker the panel can name has a mark', () => {
		const set = marks();

		assert.deepStrictEqual({
			missing: MAKERS.filter(maker => !set[maker]),
			spare: Object.keys(set).filter(maker => !MAKERS.includes(maker)),
		}, {
			missing: UNMARKED,
			spare: [],
		});
	});

	// A mark carrying its own colours is the panel's one splash of brand paint, which reads as a
	// sticker rather than as whose model this is - and in a theme it was not drawn for it can come
	// out invisible. These are the single-colour marks their owners publish, so they take the
	// panel's foreground like every other glyph.
	test('a mark is drawn in the panel\'s colour, never the maker\'s', () => {
		const painted = Object.entries(marks()).filter(([, mark]) =>
			/#[0-9a-fA-F]{3,8}\b/.test(mark)
			|| mark.includes('url(#')
			|| mark.includes('style=')
			|| /\b(?:fill|stroke|stop-color|flood-color)="(?!currentColor"|none")/.test(mark));

		assert.deepStrictEqual(painted.map(([maker]) => maker), []);
	});

	// Taking the outer <svg> off a downloaded logo is the one edit made to these, and the way it
	// goes wrong is silent: a dropped closing tag nests the paths so only the first one draws.
	test('a mark is whole, and brings no wrapper of its own', () => {
		const wrong = Object.entries(marks()).filter(([, mark]) => {
			const opened = (mark.match(/<[a-zA-Z]/g) ?? []).length;
			const closed = (mark.match(/<\/[a-zA-Z]/g) ?? []).length;
			const selfClosed = (mark.match(/\/>/g) ?? []).length;
			return opened !== closed + selfClosed
				|| mark.includes('<svg')
				|| mark.includes('viewBox')
				|| mark.includes('<style');
		});

		assert.deepStrictEqual(wrong.map(([maker]) => maker), []);
	});

	// The panel gives a mark a 24-unit box and clips what will not fit, so one copied from a bigger
	// grid draws its top-left corner and nothing else. Judged on the middle number rather than the
	// largest, because an arc radius is honestly allowed to dwarf the drawing it curves through.
	test('a mark is drawn on the same grid the panel gives it', () => {
		const offGrid = Object.entries(marks()).filter(([, mark]) => {
			const drawn = (mark.match(/-?(?:\d*\.\d+|\d+)/g) ?? []).map(one => Math.abs(Number(one))).sort((a, b) => a - b);
			return drawn.length > 0 && drawn[Math.floor(drawn.length / 2)] > 24;
		});

		assert.deepStrictEqual(offGrid.map(([maker]) => maker), []);
	});

	// The chips name a maker by hand, because the webview cannot read this file. A typo there is
	// invisible: the mark simply does not appear, which is exactly what shipped once already.
	test('every model offered for install shows the mark of whoever made it', () => {
		const source = readFileSync(join(MEDIA, 'main.js'), 'utf8');
		const block = source.match(/const SUGGESTIONS = \[([\s\S]*?)\];/);
		assert.ok(block, 'the SUGGESTIONS list moved or changed shape; this test reads it out of media/main.js');
		const offered = [...block[1].matchAll(/model: '([^']+)'[^}]*family: '([^']+)'/g)];
		assert.ok(offered.length > 0, 'no suggestion could be read out of the SUGGESTIONS list');
		const set = marks();

		assert.deepStrictEqual(offered.map(([, model, family]) => ({
			model,
			chip: family,
			byName: faceOf({ name: model }).family,
			marked: Boolean(set[family]),
		})), [
			{ model: 'qwen2.5-coder:1.5b', chip: 'qwen', byName: 'qwen', marked: true },
			{ model: 'qwen2.5-coder:7b', chip: 'qwen', byName: 'qwen', marked: true },
			{ model: 'llama3.2:3b', chip: 'llama', byName: 'llama', marked: true },
			{ model: 'deepseek-r1:8b', chip: 'deepseek', byName: 'deepseek', marked: true },
		]);
	});
});
