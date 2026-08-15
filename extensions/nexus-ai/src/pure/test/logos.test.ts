/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { BUNDLED_CATALOG, popularModels } from '../catalog';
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
		const set = marks();
		const offered = popularModels(BUNDLED_CATALOG, 4);

		assert.deepStrictEqual(offered.map(one => ({
			model: one.model,
			chip: one.family,
			byName: faceOf({ name: one.model }).family,
			marked: Boolean(set[one.family]),
		})), [
			{ model: 'qwen2.5-coder:7b', chip: 'qwen', byName: 'qwen', marked: true },
			{ model: 'codellama:7b', chip: 'llama', byName: 'llama', marked: true },
			{ model: 'llama3.2:3b', chip: 'llama', byName: 'llama', marked: true },
			{ model: 'deepseek-r1:8b', chip: 'deepseek', byName: 'deepseek', marked: true },
		]);
	});

	// The model library is drawn in the workbench, which cannot read a file out of an extension, so
	// the marks are there as well. A mark changed in one place and not the other is a maker whose
	// logo is right in the panel and wrong in the library, and nothing says so.
	test('the marks the model library draws are the marks the panel draws', () => {
		const core = readFileSync(join(__dirname, '../../../../..', 'src/vs/workbench/contrib/nexus/browser/makerMarks.ts'), 'utf8');
		const copied = new Map<string, string[]>();
		for (const line of core.matchAll(/^\t(\w+): \[(.*)\],$/gm)) {
			copied.set(line[1], [...line[2].matchAll(/'([^']*)'/g)].map(one => one[1]));
		}
		const drawn = new Map(Object.entries(marks()).map(([family, mark]) =>
			[family, [...mark.matchAll(/<path\b[^>]*\bd="([^"]+)"/g)].map(one => one[1])]));

		assert.deepStrictEqual({
			families: [...copied.keys()],
			differing: [...drawn.keys()].filter(family =>
				JSON.stringify(copied.get(family)) !== JSON.stringify(drawn.get(family))),
			empty: [...copied.entries()].filter(([, paths]) => paths.length === 0).map(([family]) => family),
		}, {
			families: [...drawn.keys()],
			differing: [],
			empty: [],
		});
	});
});
