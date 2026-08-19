/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// NEXUS PATCH: holding the editor's top edge fade against the correction nexus.css makes to it.
//
// scrollShadows.css paints a gradient over the top 24px of the editor viewport, starting at the
// full editor background. It is there so content reads as scrolling underneath the edge - but at
// the top of a file nothing is underneath, and 24px of editor background lands squarely on a 19px
// first line. nexus.css takes the fade away until the editor says it is scrolled, and it says so by
// the class the built-in scroll decoration carries.
//
// That correction is three assumptions about files it cannot see: the selector the fade is painted
// on, the class the decoration is given, and the part scopes both are written for. Any of them
// moving under an upstream rebase leaves the override matching nothing at all, which is silent -
// the fade simply covers the first line again. This is what says so instead.

import assert from 'assert';
import { readFileSync } from 'fs';
import { AppResourcePath, FileAccess } from '../../../../../base/common/network.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';

function read(path: AppResourcePath): string {
	return readFileSync(FileAccess.asFileUri(path).fsPath, 'utf8');
}

const PARTS = ['.part.editor', '.part.panel'];

suite('Nexus - the editor edge fade is only drawn over content there is content under', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	test('every part whose top fade upstream paints is a part nexus.css gates', () => {
		const upstream = read('vs/workbench/contrib/styleOverrides/browser/media/scrollShadows.css');
		const nexus = read('vs/workbench/contrib/styleOverrides/browser/media/nexus.css');

		assert.deepStrictEqual(PARTS.map(part => ({
			part,
			painted: upstream.includes(`${part} .monaco-editor .editor-scrollable::before`),
			gated: nexus.includes(`${part} .monaco-editor .overflow-guard:not(:has(> .scroll-decoration)) > .editor-scrollable::before`),
		})), PARTS.map(part => ({ part, painted: true, gated: true })));
	});

	// The gate reads a class the editor puts on a node of its own whenever it is scrolled past the
	// top, and takes off again when it is not. Renamed, the gate closes for good and the fade is
	// gone even where it belongs.
	test('the class the gate reads is the one the scroll decoration is given', () => {
		const decoration = read('vs/editor/browser/viewParts/scrollDecoration/scrollDecoration.js');

		assert.strictEqual(/setClassName\([^)]*scroll-decoration[^)]*\)/.test(decoration), true);
	});
});
