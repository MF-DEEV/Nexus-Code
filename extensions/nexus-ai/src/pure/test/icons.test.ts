/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { iconFor, IconThemeFile, LanguageRegistry, themeFrom } from '../icons';

const SETI = join(__dirname, '../../../../..', 'extensions/theme-seti/icons/vs-seti-icon-theme.json');

function seti(light = false) {
	return themeFrom(JSON.parse(readFileSync(SETI, 'utf8')) as IconThemeFile, light);
}

const LANGUAGES: LanguageRegistry = {
	byExtension: { '.ts': 'typescript', '.tsx': 'typescriptreact', '.js': 'javascript', '.json': 'json', '.md': 'markdown' },
	byFileName: { dockerfile: 'dockerfile' },
};

function mark(path: string, light = false) {
	const found = iconFor(path, seti(light), LANGUAGES);
	return found ? `${found.char.codePointAt(0)?.toString(16)} ${found.color}` : 'nothing';
}

suite('Nexus AI - the icon a file is drawn with', () => {

	test('the theme reads, and its font is where it says it is', () => {
		const theme = seti();
		assert.deepStrictEqual({
			font: theme.fontPath,
			definitions: theme.definitions['_typescript'],
			fallback: theme.fallback,
		}, {
			font: './seti.woff',
			definitions: { char: String.fromCodePoint(0xe099), color: '#519aba' },
			fallback: '_default',
		});
	});

	test('a file gets the glyph the file tree gives it, through its language', () => {
		assert.deepStrictEqual({
			ts: mark('src/vs/base/node/bootstrap-cli.ts'),
			tsx: mark('app/Button.tsx'),
			json: mark('package.json'),
			md: mark('README.md'),
		}, {
			ts: `${(0xe099).toString(16)} #519aba`,
			tsx: `${(0xe07d).toString(16)} #519aba`,
			json: `${(0xe055).toString(16)} #cbcb41`,
			md: `${(0xe04d).toString(16)} #519aba`,
		});
	});

	test('a name the theme knows outright beats anything its extension would say', () => {
		const theme = seti();
		const byName = iconFor('project/webpack.config.js', theme, LANGUAGES);
		const plainJs = iconFor('project/thing.js', theme, LANGUAGES);
		assert.notDeepStrictEqual(byName, plainJs);
	});

	test('a path is read by its last segment, in any separator, in any case', () => {
		assert.deepStrictEqual([
			mark('src/a/PACKAGE.JSON'),
			mark('src\\a\\package.json'),
			mark('package.json'),
		], [mark('package.json'), mark('package.json'), mark('package.json')]);
	});

	test('a light theme gets the theme\'s own light colours, not the dark ones dimmed', () => {
		const dark = iconFor('main.ts', seti(false), LANGUAGES);
		const light = iconFor('main.ts', seti(true), LANGUAGES);
		assert.deepStrictEqual({ same: dark?.color === light?.color, dark: dark?.color, light: light?.color },
			{ same: false, dark: '#519aba', light: '#498ba7' });
	});

	test('a file the theme has nothing for still gets the theme\'s own default', () => {
		assert.strictEqual(mark('notes.somethingnobodyhas'), `${(0xe023).toString(16)} #d4d7d6`);
	});

	test('nothing is invented where there is no theme', () => {
		const empty = themeFrom({});
		assert.deepStrictEqual({
			icon: iconFor('main.ts', empty, LANGUAGES),
			font: empty.fontPath,
		}, { icon: undefined, font: undefined });
	});
});
