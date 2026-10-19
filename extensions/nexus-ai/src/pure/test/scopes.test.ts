/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { SCOPE_IDS, scopesOf } from '../scopes';

suite('Nexus AI - the things a question asks to have read that are not files', () => {

	// Read off the wire from a webview and off disk from a conversation written by an older build -
	// neither of which is type-checked against this side. Only `true` counts, and nothing that is
	// not a scope comes along with it.
	test('only the scopes asked for, and only when asked for with true', () => {
		assert.deepStrictEqual({
			all: scopesOf({ codebase: true, terminal: true, problems: true, docs: true, git: true }),
			some: scopesOf({ codebase: false, terminal: true, text: 'where is this?', named: ['a.ts'] } as { codebase: boolean; terminal: boolean }),
			truthy: scopesOf({ codebase: 'yes', problems: 1 }),
			// A conversation saved before `problems` existed carries two flags and has to load.
			old: scopesOf({ codebase: true, terminal: false }),
			nothing: scopesOf(undefined),
		}, {
			all: { codebase: true, terminal: true, problems: true, docs: true, git: true },
			some: { terminal: true },
			truthy: {},
			old: { codebase: true },
			nothing: {},
		});
	});

	// The list the composer offers is `SCOPES` in `media/main.js`; this is the list the extension
	// reads. Held against each other in `trail.test.ts`, which reads both.
	test('the order is the order the list offers them', () => {
		assert.deepStrictEqual([...SCOPE_IDS], ['codebase', 'terminal', 'problems', 'docs', 'git', 'web']);
	});
});
