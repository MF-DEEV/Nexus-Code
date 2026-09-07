/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { browserChipOf } from '../browserChip';

suite('Nexus AI - browser chip', () => {

	const base = { enabled: true, ready: true, installing: false, servers: [], model: { name: 'qwen2.5-coder:7b', vision: false } };

	test('says nothing where there is no app and no way to start one, and nothing at all when switched off', () => {
		assert.strictEqual(browserChipOf({ ...base, ready: false }).hidden, true);
		assert.strictEqual(browserChipOf({ ...base }).hidden, true);
		assert.strictEqual(browserChipOf({ ...base, enabled: false, servers: [{ url: 'http://localhost:5173/', source: 'terminal' }] }).hidden, true);
	});

	test('names the port, where it came from, and that the click is the reader\'s own view', () => {
		const chip = browserChipOf({ ...base, servers: [{ url: 'http://localhost:5173/', source: 'terminal', command: 'npm run dev', terminal: 'zsh' }] });
		assert.deepStrictEqual({ text: chip.text, short: chip.short, dot: chip.dot, mute: chip.mute, action: chip.action, suggest: chip.suggest }, { text: ':5173', short: ':5173', dot: 'hollow', mute: false, action: 'open', suggest: 'Ask the agent why the page is blank' });
		assert.strictEqual(chip.title, 'Dev server at http://localhost:5173/ (from `npm run dev` in the terminal "zsh"). qwen2.5-coder:7b reads the page as text; a model with vision would also see the pictures. Click to open the app beside the code - your own view of it, not the agent\'s.');
	});

	test('the dot fills while the agent holds a page, and the title says where', () => {
		const chip = browserChipOf({ ...base, servers: [{ url: 'http://localhost:3000/', source: 'agent', command: 'npm run dev' }, { url: 'http://localhost:8000/', source: 'port' }], pageUrl: 'http://localhost:3000/checkout', model: { name: 'gemma3:4b', vision: true } });
		assert.strictEqual(chip.dot, 'filled');
		assert.ok(chip.title.startsWith('Dev server at http://localhost:3000/ (started by the agent with `npm run dev`). 1 more server is up as well. The agent\'s browser is on /checkout; the trail shows what it sees. gemma3:4b can see the pictures the agent takes of it.'));
	});

	test('with no server it says so and what would start one, dimmed', () => {
		const chip = browserChipOf({ ...base, startable: { command: 'pnpm run dev', from: 'package.json (the "dev" script)' } });
		assert.deepStrictEqual({ text: chip.text, short: chip.short, dot: chip.dot, mute: chip.mute, action: chip.action }, { text: 'no server', short: '', dot: 'none', mute: true, action: 'none' });
		assert.ok(chip.title.startsWith('No dev server is running. This project starts one with `pnpm run dev`; the agent can do that itself'));
	});

	test('with no browser it names the way out, and says so while it is being fetched', () => {
		const needs = browserChipOf({ ...base, ready: false, why: 'Nexus needs a browser and found none.', startable: { command: 'npm run dev', from: 'package.json' } });
		assert.deepStrictEqual({ text: needs.text, mute: needs.mute, action: needs.action }, { text: 'needs a browser', mute: true, action: 'none' });
		assert.ok(needs.title.includes('Download a Browser for the Agent'));
		const fetching = browserChipOf({ ...base, ready: false, installing: true, startable: { command: 'npm run dev', from: 'package.json' } });
		assert.strictEqual(fetching.text, 'downloading…');
	});
});
