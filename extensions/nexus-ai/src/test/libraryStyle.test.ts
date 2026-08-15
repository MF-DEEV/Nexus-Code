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
