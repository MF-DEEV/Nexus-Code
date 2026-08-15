/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { insideWorkspace, judge } from '../safety';

suite('Nexus AI - what may be applied without asking', () => {

	test('a path that leaves the workspace is refused, whichever way it is written', () => {
		const outside = [
			'../secrets.txt',
			'src/../../elsewhere.ts',
			'/etc/passwd',
			'C:\\Windows\\System32\\drivers\\etc\\hosts',
			'\\\\server\\share\\file.ts',
			'~/.ssh/config',
			'file:///etc/passwd',
			'https://example.com/x.ts',
			'',
			'..',
		];

		assert.deepStrictEqual(outside.filter(insideWorkspace), []);
	});

	test('an ordinary path inside the workspace is inside it', () => {
		const inside = ['src/a.ts', './src/a.ts', 'src/deep/../a.ts', 'a.ts', 'src/components/Button.tsx'];

		assert.deepStrictEqual(inside.filter(one => !insideWorkspace(one)), []);
	});

	test('a small change to an ordinary file is applied', () => {
		assert.deepStrictEqual(judge('src/total.ts', 3, false), { verdict: 'apply', because: '' });
	});

	test('the files where a wrong edit is expensive to notice are held for a look', () => {
		const held = [
			'.env',
			'apps/web/.env.local',
			'deploy/prod.pem',
			'.github/workflows/ci.yml',
			'package-lock.json',
			'node_modules/left-pad/index.js',
			'.vscode/settings.json',
			'.git/config',
		];

		assert.deepStrictEqual(held.filter(one => judge(one, 1, false).verdict !== 'ask'), []);
	});

	test('a new file and a large rewrite are held, and both say why', () => {
		assert.deepStrictEqual([judge('src/new.ts', 0, true), judge('src/big.ts', 120, false)], [
			{ verdict: 'ask', because: 'this would be a new file' },
			{ verdict: 'ask', because: 'this replaces 120 lines at once' },
		]);
	});

	test('a path outside the workspace is refused rather than asked about', () => {
		assert.deepStrictEqual(judge('../../.ssh/config', 1, false), {
			verdict: 'refuse',
			because: 'that path is outside the workspace',
		});
	});
});
