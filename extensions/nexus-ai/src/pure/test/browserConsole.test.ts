/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { countConsole, newSince, pageSummary, parseConsole } from '../browserConsole';

suite('Nexus AI - browser console', () => {

	// Copied from a real answer of @playwright/mcp 0.0.80, not typed from memory.
	const SAID = [
		'### Result',
		'Total messages: 6 (Errors: 3, Warnings: 1)',
		'',
		'[LOG] booted @ http://127.0.0.1:55487/:2',
		'[WARNING] a warning @ http://127.0.0.1:55487/:3',
		'[ERROR] an error message {code: 42} @ http://127.0.0.1:55487/:4',
		'[ERROR] Failed to load resource: the server responded with a status of 404 (Not Found) @ http://127.0.0.1:55487/missing:0',
		'[LOG] fetch status 404 @ http://127.0.0.1:55487/:5',
		'Error: uncaught boom',
		'    at http://127.0.0.1:55487/:7:26',
		'### Page',
		'- Page URL: http://127.0.0.1:55487/',
		'- Page Title: Probe App',
		'- Console: 3 errors, 1 warnings',
		'### Events',
		'- New console entries: .playwright-mcp/console-2026-09-07T06-40-15-983Z.log#L6-L7',
	].join('\n');

	test('reads every entry, tells an uncaught exception from a logged error, and stops at the page section', () => {
		assert.deepStrictEqual(parseConsole(SAID), {
			errors: 3,
			warnings: 1,
			entries: [
				{ level: 'log', text: 'booted', where: 'http://127.0.0.1:55487/:2' },
				{ level: 'warning', text: 'a warning', where: 'http://127.0.0.1:55487/:3' },
				{ level: 'error', text: 'an error message {code: 42}', where: 'http://127.0.0.1:55487/:4' },
				{ level: 'error', text: 'Failed to load resource: the server responded with a status of 404 (Not Found)', where: 'http://127.0.0.1:55487/missing:0' },
				{ level: 'log', text: 'fetch status 404', where: 'http://127.0.0.1:55487/:5' },
				{ level: 'pageerror', text: 'Error: uncaught boom\n    at http://127.0.0.1:55487/:7:26' },
			],
		});
	});

	test('a level filter\'s own header line is not an entry', () => {
		const said = '### Result\nTotal messages: 6 (Errors: 3, Warnings: 1)\nReturning 3 messages for level "error"\n\n[ERROR] boom @ http://localhost:3000/:4\n';
		assert.deepStrictEqual(parseConsole(said).entries, [{ level: 'error', text: 'boom', where: 'http://localhost:3000/:4' }]);
	});

	test('a message that contains " @ " itself keeps it', () => {
		const said = '### Result\n\n[LOG] user @ home is here @ http://localhost:3000/:9\n[LOG] meet me @ noon\n';
		assert.deepStrictEqual(parseConsole(said).entries, [
			{ level: 'log', text: 'user @ home is here', where: 'http://localhost:3000/:9' },
			{ level: 'log', text: 'meet me @ noon' },
		]);
	});

	test('an answer with no sections is read whole', () => {
		assert.deepStrictEqual(parseConsole('[ERROR] plain @ http://x/:1\n').entries, [{ level: 'error', text: 'plain', where: 'http://x/:1' }]);
		assert.deepStrictEqual(parseConsole(''), { entries: [] });
	});

	test('a message logged with newlines in it is one entry, ending where its location is, and a page error after it is still a page error', () => {
		const said = [
			'### Result',
			'[WARNING] Warning: Each child in a list should have a unique "key" prop.',
			'',
			'Check the render method of `App`. See https://reactjs.org/link/warning-keys for more information.',
			'    at App (http://localhost:5173/src/App.tsx:12:5) @ http://localhost:5173/node_modules/react-dom.js:86',
			'[LOG] a',
			'b @ http://localhost:5173/src/main.ts:2',
			'Error: uncaught boom',
			'    at http://localhost:5173/src/main.ts:7:26',
			'oops',
			'[LOG] from nowhere @ :0',
			'[ERROR] last @ http://localhost:5173/:9',
		].join('\n');
		assert.deepStrictEqual(parseConsole(said).entries, [
			{ level: 'warning', text: 'Warning: Each child in a list should have a unique "key" prop.\n\nCheck the render method of `App`. See https://reactjs.org/link/warning-keys for more information.\n    at App (http://localhost:5173/src/App.tsx:12:5)', where: 'http://localhost:5173/node_modules/react-dom.js:86' },
			{ level: 'log', text: 'a\nb', where: 'http://localhost:5173/src/main.ts:2' },
			{ level: 'pageerror', text: 'Error: uncaught boom\n    at http://localhost:5173/src/main.ts:7:26' },
			{ level: 'pageerror', text: 'oops' },
			{ level: 'log', text: 'from nowhere' },
			{ level: 'error', text: 'last', where: 'http://localhost:5173/:9' },
		]);
	});

	test('what is new is what lies past the old reading, unless the page moved and the console began again', () => {
		const a = parseConsole('[ERROR] one @ http://x/a:1\n[LOG] two @ http://x/a:2\n').entries;
		const grown = [...a, { level: 'error' as const, text: 'three', where: 'http://x/a:3' }];
		assert.deepStrictEqual(newSince(a, grown), [{ level: 'error', text: 'three', where: 'http://x/a:3' }]);
		assert.deepStrictEqual(newSince(a, a), []);
		assert.deepStrictEqual(newSince([], a), a);
		// A navigation: the server answers with the new page's messages only, which may be fewer -
		// or more, which is the case that dropped the first ones.
		const b = parseConsole('[ERROR] b1 @ http://x/b:1\n[ERROR] b2 @ http://x/b:2\n[ERROR] b3 @ http://x/b:3\n').entries;
		assert.deepStrictEqual(newSince(a, b), b);
		assert.deepStrictEqual(newSince(a, b.slice(0, 1)), b.slice(0, 1));
	});

	test('counts are said in one place', () => {
		const entries = parseConsole(SAID).entries;
		assert.strictEqual(countConsole(entries), '3 errors and 1 warning');
		assert.strictEqual(countConsole(entries.filter(one => one.level === 'error')), '2 errors');
		assert.strictEqual(countConsole(entries.filter(one => one.level === 'log')), '2 messages, no errors');
		assert.strictEqual(countConsole([]), 'nothing');
		assert.strictEqual(countConsole([{ level: 'pageerror', text: 'x' }, { level: 'warning', text: 'y' }]), '1 error and 1 warning');
	});

	test('the page summary is read off any answer that carries one', () => {
		assert.deepStrictEqual(pageSummary(SAID), { url: 'http://127.0.0.1:55487/', title: 'Probe App', errors: 3, warnings: 1 });
		assert.deepStrictEqual(pageSummary('nothing here'), {});
	});
});
