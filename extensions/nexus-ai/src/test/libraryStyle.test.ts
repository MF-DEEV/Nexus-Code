/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';

const STYLE = join(__dirname, '../../../..', 'src/vs/workbench/contrib/nexus/browser/media/modelLibrary.css');

function stylesheet(): string {
	return readFileSync(STYLE, 'utf8');
}

function rulesFor(selector: string): string[] {
	return [...stylesheet().matchAll(new RegExp(`^${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^{]*\\{([^}]*)\\}`, 'gm'))]
		.map(one => one[1].trim());
}

suite('Nexus AI - how the model library is painted', () => {

	// The list is the one thing in the modal that scrolls, and left alone it gets the platform's
	// own scrollbar - a grey track with arrow buttons at each end, which is not what anything else
	// in this window looks like.
	test('the list draws the same scrollbar the workbench draws, arrows and all', () => {
		const scrollbar = rulesFor('.nexus-library-list::-webkit-scrollbar').join(' ');
		const thumb = rulesFor('.nexus-library-list::-webkit-scrollbar-thumb').join(' ');
		const buttons = rulesFor('.nexus-library-list::-webkit-scrollbar-button').join(' ');
		const track = stylesheet().includes('.nexus-library-list::-webkit-scrollbar-track');

		assert.deepStrictEqual({
			sized: /width:\s*\d+px/.test(scrollbar),
			fromTheme: thumb.includes('var(--vscode-scrollbarSlider-background)'),
			respondsToHover: stylesheet().includes('var(--vscode-scrollbarSlider-hoverBackground)'),
			respondsToDrag: stylesheet().includes('var(--vscode-scrollbarSlider-activeBackground)'),
			noArrows: buttons.includes('display: none'),
			noTrack: track,
		}, {
			sized: true,
			fromTheme: true,
			respondsToHover: true,
			respondsToDrag: true,
			noArrows: true,
			noTrack: true,
		});
	});

	// A colour written out here is a colour that is right in one theme and wrong in the other three.
	// The one exception is the ground the modal dims the workbench with, which is what a dialog
	// does too and is deliberately not a theme colour.
	test('every colour comes from the theme, bar the dimming behind it', () => {
		const written = [...stylesheet().matchAll(/(#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\))/g)].map(one => one[1]);

		assert.deepStrictEqual(written, ['rgba(0, 0, 0, 0.5)']);
	});

	// Cards left to size themselves leave one with six size chips towering over the two beside it,
	// and a grid where every card stops wherever its text ran out reads as broken rather than dense.
	test('cards in a row are the same height, and rows still pack to the top', () => {
		const list = rulesFor('.nexus-library-list').join(' ');

		assert.deepStrictEqual({
			cardsMatch: /align-items:\s*stretch/.test(list),
			rowsToTheTop: /align-content:\s*start/.test(list),
			// Without this the extra height a card was given lands under the text as dead space.
			metaOnTheFloor: /margin-top:\s*auto/.test(rulesFor('.nexus-library-meta').join(' ')),
		}, { cardsMatch: true, rowsToTheTop: true, metaOnTheFloor: true });
	});

	// The modal carries tabindex="-1" so a click on its own background stays inside the focus trap.
	// The workbench draws a focus ring on anything with a tabindex, and that selector beats a plain
	// `outline: none` here - so a ring appeared around the whole window on every click into empty
	// space, and again on every redraw, since rebuilding the list drops focus back onto the box.
	test('the window itself draws no focus ring, however specific the workbench is about it', () => {
		const sheet = stylesheet();
		const suppression = /\.monaco-workbench\s+\.nexus-library-block\s+\.nexus-library:focus\s*\{([^}]*)\}/.exec(sheet);

		assert.deepStrictEqual({
			present: !!suppression,
			removesIt: /outline:\s*none/.test(suppression?.[1] ?? ''),
			// Beating `.monaco-workbench [tabindex="-1"]:focus` takes one more class than it has.
			outWeighsTheWorkbench: (suppression?.[0].match(/\.[\w-]+/g) ?? []).length >= 3,
		}, { present: true, removesIt: true, outWeighsTheWorkbench: true });
	});

	// Everything in the modal is either drawn on the editor's own background or on the widget's;
	// a card painted with neither is a card that vanishes into whatever is behind it.
	test('the modal and its cards name a background of their own', () => {
		const modal = rulesFor('.nexus-library').join(' ');
		const card = rulesFor('.nexus-library-card').join(' ');

		assert.deepStrictEqual({
			modal: /background-color:\s*var\(--vscode-[\w-]+\)/.test(modal),
			card: /background-color:\s*var\(--vscode-[\w-]+\)/.test(card),
		}, { modal: true, card: true });
	});
});
