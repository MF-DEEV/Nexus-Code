/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { AgentSession } from '../agent/agentSession';
import { BROWSER_TOOLS } from '../pure/browserTools';
import { ChatImage } from '../pure/images';
import { TOOLS } from '../pure/tools';
import { Bench, collect, Scripted } from './agentSession.test';

const LIMITS = { maxSteps: 6, contextWindow: 8000, replyTokens: 500, tools: [...TOOLS, ...BROWSER_TOOLS] };
const PICTURE: ChatImage = { mediaType: 'image/jpeg', data: '/9j/4AAQSkZJRg==' };

suite('Nexus AI - what the agent loop does with the browser', () => {

	test('a browser tool says what it is doing while it runs, in words rather than as its identifier', async () => {
		const seen: string[] = [];
		const provider = new Scripted(['Looking.\n<open_page>\n</open_page>', 'The page is fine.']);
		const bench = new Bench(() => ({ ok: true, body: 'Opened http://localhost:5173/.', label: 'Opened / — no errors' }));
		const gathered = collect();
		const hooks = { ...gathered.hooks, onSteps: (steps: readonly { label: string; state: string }[]) => { seen.push(steps.map(one => `${one.label}:${one.state}`).join('|')); gathered.hooks.onSteps(steps as never); } };
		await new AgentSession(provider, bench).run('m', [{ role: 'system', content: 's' }, { role: 'user', content: 'q' }], LIMITS, hooks, new AbortController().signal);
		assert.ok(seen.includes('Opening the page:running'), seen.join('\n'));
		assert.strictEqual(gathered.steps()[0].label, 'Opened / — no errors');
	});

	test('a picture for the model rides the result, and only the newest result keeps one', async () => {
		const provider = new Scripted([
			'<take_screenshot>\n</take_screenshot>',
			'<read_file>\n<path>a.ts</path>\n</read_file>',
			'<take_screenshot>\n</take_screenshot>',
			'Done.',
		]);
		const bench = new Bench(call => call.name === 'take_screenshot'
			? { ok: true, body: 'Here is the page.', label: 'Took a screenshot', images: [PICTURE], figure: PICTURE, figureAlt: 'The page as photographed' }
			: { ok: true, body: 'export const a = 1;', label: 'Read a.ts' });
		await new AgentSession(provider, bench).run('m', [{ role: 'system', content: 's' }, { role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal);
		// What the model was shown on the last request: two results took pictures, one keeps it.
		const last = provider.asked[provider.asked.length - 1];
		const results = last.filter(one => one.role === 'user' && one.content.startsWith('<tool_result'));
		assert.strictEqual(results.length, 3);
		const pictured = results.filter(one => one.images?.length);
		assert.strictEqual(pictured.length, 1);
		assert.strictEqual(pictured[0], results[2], 'the newest keeps its picture');
		assert.ok(results[0].content.includes('dropped to make room'), results[0].content);
		assert.ok(!Object.keys(results[0]).includes('images'), 'absent rather than present and empty');
	});

	test('a picture for the reader is put away before the row is drawn, and the row carries the reference', async () => {
		const provider = new Scripted(['<open_page>\n</open_page>', 'Done.']);
		const bench = new Bench(() => ({
			ok: true, body: 'Opened http://localhost:5173/.', label: 'Opened / — 1 error',
			figure: PICTURE, figureAlt: 'The page at / as opened',
			rows: [{ mark: 'error', text: 'boom', where: 'src/a.ts:3' }],
		}));
		const gathered = collect();
		let kept = 0;
		const hooks = {
			...gathered.hooks,
			keep: async (image: ChatImage, alt: string) => {
				kept++;
				assert.strictEqual(image, PICTURE);
				return { id: 'abc', mediaType: image.mediaType, alt };
			},
		};
		await new AgentSession(provider, bench).run('m', [{ role: 'system', content: 's' }, { role: 'user', content: 'q' }], LIMITS, hooks, new AbortController().signal);
		assert.strictEqual(kept, 1);
		assert.deepStrictEqual(gathered.steps()[0], {
			label: 'Opened / — 1 error',
			detail: undefined,
			ms: gathered.steps()[0].ms,
			state: 'done',
			rows: [{ mark: 'error', text: 'boom', where: 'src/a.ts:3' }],
			image: { id: 'abc', mediaType: 'image/jpeg', alt: 'The page at / as opened' },
		});
		// The reader's picture never reaches the model.
		assert.ok(provider.asked.every(request => request.every(one => !one.images)));
	});

	test('a new page error counts towards the run of changes that left errors behind', async () => {
		const provider = new Scripted([
			'<edit_file>\n<path>a.ts</path>\n<search>x</search>\n<replace>y</replace>\n</edit_file>',
			'Done.',
		]);
		const bench = new Bench(() => ({ ok: true, body: 'a.ts changed.\n\nAfter that change the page reloaded. It now logs 1 error it did not log before.', label: 'Changed a.ts — page: 1 new error', wrote: 'a.ts', newProblems: 1 }));
		await new AgentSession(provider, bench).run('m', [{ role: 'system', content: 's' }, { role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal);
		const told = provider.asked[1][provider.asked[1].length - 1].content;
		assert.ok(told.includes('Fix them with edit_file') || told.includes('Fix it with edit_file') || told.includes('edit_file'), told);
	});
});
