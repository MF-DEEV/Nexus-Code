/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { extractSpecifiers, normalizePath, resolveRelative } from '../resolve';

suite('Nexus Graph - module resolution', () => {

	// Specifiers come out grouped by syntax — import, export-from, require, dynamic import —
	// not in source order, because the scanner runs one regex per syntax over the whole file.
	test('extracts relative specifiers from every supported syntax and ignores bare ones', () => {
		const source = [
			`import a from './a';`,
			`import './side-effect';`,
			`import { b as c } from "../b";`,
			`export { d } from './d';`,
			`const e = require('./e');`,
			`const f = await import('./f');`,
			`import express from 'express';`,
			`const g = require('node:fs');`,
		].join('\n');

		assert.deepStrictEqual(extractSpecifiers(source), [
			{ specifier: './a', kind: 'import' },
			{ specifier: './side-effect', kind: 'import' },
			{ specifier: '../b', kind: 'import' },
			{ specifier: './d', kind: 'export-from' },
			{ specifier: './e', kind: 'require' },
			{ specifier: './f', kind: 'dynamic' },
		]);
	});

	test('resolves by extension probing, index files and ESM .js pointing at .ts', () => {
		const known = new Set([
			'src/a.ts',
			'src/nested/index.tsx',
			'src/plain.js',
			'src/typed.ts',
		]);

		assert.deepStrictEqual({
			bareName: resolveRelative('src/entry.ts', './a', known),
			directory: resolveRelative('src/entry.ts', './nested', known),
			explicitExtension: resolveRelative('src/entry.ts', './plain.js', known),
			esmJsMeansTs: resolveRelative('src/entry.ts', './typed.js', known),
			unknown: resolveRelative('src/entry.ts', './missing', known),
		}, {
			bareName: 'src/a.ts',
			directory: 'src/nested/index.tsx',
			explicitExtension: 'src/plain.js',
			esmJsMeansTs: 'src/typed.ts',
			unknown: undefined,
		});
	});

	test('resolves upwards and refuses to escape the workspace root', () => {
		const known = new Set(['src/deep/here.ts', 'shared/util.ts']);

		assert.deepStrictEqual({
			upOneLevel: resolveRelative('src/deep/here.ts', '../../shared/util', known),
			escaping: resolveRelative('src/deep/here.ts', '../../../outside/util', known),
		}, {
			upOneLevel: 'shared/util.ts',
			escaping: undefined,
		});
	});

	test('resolves relative to the importing file, not to the workspace root', () => {
		const known = new Set(['a/util.ts', 'b/util.ts']);

		assert.deepStrictEqual({
			fromA: resolveRelative('a/main.ts', './util', known),
			fromB: resolveRelative('b/main.ts', './util', known),
		}, {
			fromA: 'a/util.ts',
			fromB: 'b/util.ts',
		});
	});

	test('normalizePath collapses segments and reports escapes', () => {
		assert.deepStrictEqual({
			dotSegments: normalizePath('src/./a/../b'),
			leadingDot: normalizePath('./src/a'),
			escape: normalizePath('../outside'),
			atRoot: normalizePath('a/../..'),
			empty: normalizePath(''),
		}, {
			dotSegments: 'src/b',
			leadingDot: 'src/a',
			escape: undefined,
			atRoot: undefined,
			empty: '',
		});
	});
});
