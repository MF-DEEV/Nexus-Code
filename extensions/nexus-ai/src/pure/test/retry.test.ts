/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { nearestRegion, retryPrompt } from '../retry';

const FILE = [
	'import React from \'react\';',
	'',
	'export function GlobeControls() {',
	'\tlet zoom = 1;',
	'',
	'\tconst onZoomIn = () => {',
	'\t\tconsole.log("ZOOM IN");',
	'\t};',
	'',
	'\treturn onZoomIn;',
	'}',
].join('\n');

suite('Nexus AI - telling the model its block missed', () => {

	// The failure this exists for: the model drops a word it was shown and quotes the rest right.
	test('a half-remembered block finds the lines it was aiming at', () => {
		const region = nearestRegion(FILE, 'onZoomIn = () => {\n\tconsole.log("ZOOM IN");\n};');

		assert.deepStrictEqual({
			firstLine: region?.firstLine,
			hasTheRealLines: region?.text.includes('\tconst onZoomIn = () => {'),
			recognised: (region?.likeness ?? 0) > 0.5,
		}, {
			firstLine: 3,
			hasTheRealLines: true,
			recognised: true,
		});
	});

	test('a block about a file it has never seen finds nothing, rather than a place to guess at', () => {
		assert.strictEqual(nearestRegion(FILE, 'const stripe = new Stripe(key);\nawait stripe.charge();'), undefined);
	});

	test('nothing to search for finds nothing', () => {
		assert.deepStrictEqual([nearestRegion(FILE, ''), nearestRegion('', 'a')], [undefined, undefined]);
	});

	test('what the model is told: what it wrote, what is really there, and to copy it', () => {
		const said = retryPrompt('src/a.tsx', 'onZoomIn = () => {', nearestRegion(FILE, 'onZoomIn = () => {\n\tconsole.log("ZOOM IN");\n};'));

		assert.deepStrictEqual({
			saysItMissed: said.includes('refused'),
			showsWhatItWrote: said.includes('onZoomIn = () => {'),
			showsTheFile: said.includes('\tconst onZoomIn = () => {'),
			givesTheLine: said.includes('from line 3'),
			asksForACopy: said.includes('character for character'),
		}, {
			saysItMissed: true,
			showsWhatItWrote: true,
			showsTheFile: true,
			givesTheLine: true,
			asksForACopy: true,
		});
	});

	test('with nothing recognisable it is told that, and not handed a random part of the file', () => {
		const said = retryPrompt('src/a.tsx', 'whatever', undefined);

		assert.deepStrictEqual({
			saysSo: said.includes('Nothing in src/a.tsx looks like that'),
			showsNoFile: !said.includes('exactly as it is'),
		}, {
			saysSo: true,
			showsNoFile: true,
		});
	});
});
