/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Holding the walkthrough's motion together across the two files that make it.
//
// The card and the ring are moved from canvas.js, which writes a transform, and the movement itself
// is canvas.css, which transitions that transform. Either half alone is silent: written without the
// transition the card teleports between steps, which is what it used to do and what it read as - a
// second card appearing somewhere else rather than the same one walking over. Neither file can see
// the other, so this is what says so.

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

const media = path.join(__dirname, '..', '..', '..', 'media');

function read(name: string): string {
	return fs.readFileSync(path.join(media, name), 'utf8');
}

/** The declarations of one rule, by the selector that carries them. */
function ruleFor(css: string, selector: string): string | undefined {
	const at = css.indexOf(`${selector} {`);
	return at === -1 ? undefined : css.slice(at, css.indexOf('}', at));
}

suite('Nexus Blueprint - the walkthrough travels between steps', () => {

	test('the card and the ring are placed with a transform, and both transition it', () => {
		const script = read('canvas.js');
		const css = read('canvas.css');

		assert.deepStrictEqual({
			placedByTransform: /element\.style\.transform = `translate\(/.test(script),
			cardTransitionsTransform: /transition:[^;]*\btransform\b/.test(ruleFor(css, '#tour-card') ?? ''),
			ringTransitionsTransform: /transition:[^;]*\btransform\b/.test(ruleFor(css, '#tour-spot') ?? ''),
		}, {
			placedByTransform: true,
			cardTransitionsTransform: true,
			ringTransitionsTransform: true,
		});
	});

	// A ring taken away with `display` cannot travel back: the box it had is gone, so the step that
	// brings it back starts it from the corner of the window. It is faded instead, and the classes
	// that do it have to be the ones the script sets.
	test('the ring is shown and hidden by the class the script toggles, not by display', () => {
		const script = read('canvas.js');
		const css = read('canvas.css');

		assert.deepStrictEqual({
			scriptToggles: /tour\.spot\.classList\.(add|remove)\('is-on'\)/.test(script),
			styleAnswers: css.includes('#tour-spot.is-on'),
			ringNeverDisplayNone: !/tour\.spot\.style\.display/.test(script),
		}, {
			scriptToggles: true,
			styleAnswers: true,
			ringNeverDisplayNone: true,
		});
	});

	// Opening the walkthrough is not a move, and a card that flies in from wherever it was left is
	// a card the reader watches instead of reads.
	test('the first step is placed with the motion switched off', () => {
		const script = read('canvas.js');
		const css = read('canvas.css');

		assert.deepStrictEqual({
			scriptSuppresses: /classList\.add\('is-placing'\)/.test(script) && /classList\.remove\('is-placing'\)/.test(script),
			styleAnswers: css.includes('#tour.is-placing'),
		}, {
			scriptSuppresses: true,
			styleAnswers: true,
		});
	});

	// The panel cannot see the workbench's own reduce-motion setting from inside its iframe, and the
	// iframe's media query cannot see the operating system's for the host. Both have to be read.
	test('motion is given up when either switch asks for it', () => {
		const css = read('canvas.css');

		assert.deepStrictEqual({
			system: css.includes('@media (prefers-reduced-motion: reduce)'),
			workbench: css.includes('body.vscode-reduce-motion'),
		}, {
			system: true,
			workbench: true,
		});
	});

	// The chrome moves as Animate UI's does, from the files every webview shares. The menu and the
	// palette are still shown by an inline display, so the class the stylesheet animates on has to
	// travel with it both ways, or a menu would open invisible or close without leaving.
	test('the chrome takes Animate UI\'s motion, and the menus carry the class it moves on', () => {
		const script = read('canvas.js');
		const css = read('canvas.css');
		const panel = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'src', 'canvasPanel.ts'), 'utf8');
		const count = (text: string, needle: string) => text.split(needle).length - 1;

		assert.deepStrictEqual({
			loadsShared: panel.includes('<link href="${motionStyle}" rel="stylesheet">') && panel.includes('<script nonce="${nonce}" src="${motionScript}"></script>'),
			pillFollows: script.includes('diffIndicator?.moveTo(diffChrome.buttons[diffSide]);'),
			pillOnlyWhileDrawn: css.includes('#diff-states:has(> .diff-state-indicator:not([hidden])) .diff-state.is-on'),
			menuOpens: count(script, `menu.classList.add('is-open')`) === 1 && count(script, `menu.classList.remove('is-open')`) === 1,
			paletteOpens: count(script, `palette.classList.add('is-open')`) === 2 && script.includes(`palette.classList.remove('is-naming', 'is-open')`),
			checkWaitsForTheBox: css.includes('mask-position var(--nexus-motion-duration-check) var(--nexus-motion-ease-in-out) var(--nexus-motion-delay-check)'),
		}, {
			loadsShared: true,
			pillFollows: true,
			pillOnlyWhileDrawn: true,
			menuOpens: true,
			paletteOpens: true,
			checkWaitsForTheBox: true,
		});
	});
});
