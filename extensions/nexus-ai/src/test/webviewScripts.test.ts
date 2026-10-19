/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Script } from 'vm';

const ROOT = join(__dirname, '../../../..');

/** The scripts the Nexus webviews run, written by hand. The vendored Cytoscape is not ours to check. */
const SCRIPTS = [
	'extensions/nexus-ai/media/main.js',
	'extensions/nexus-ai/media/nexusMotion.js',
	'extensions/nexus-ai/media/logos.js',
	'extensions/nexus-graph/media/graph.js',
	'extensions/nexus-graph/media/chalk.js',
	'extensions/nexus-graph/media/graphPhysics.js',
	'extensions/nexus-blueprint/media/canvas.js',
];

suite('Nexus AI - the webviews\' own scripts', () => {

	// A webview's script that does not parse does not run at all: the panel draws its skeleton and
	// nothing in it answers. eslint passes such a file without a word - measured, with a `const`
	// declared twice in main.js - so it is compiled here, which is what the webview will do.
	test('every script a webview runs parses', () => {
		const broken: string[] = [];
		for (const file of SCRIPTS) {
			try {
				new Script(readFileSync(join(ROOT, file), 'utf8'), { filename: file });
			} catch (error) {
				broken.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		assert.deepStrictEqual(broken, []);
	});
});
