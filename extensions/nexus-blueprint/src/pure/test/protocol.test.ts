/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { parseFromCanvas } from '../protocol';

suite('Nexus Blueprint - what the canvas is allowed to say', () => {

	test('reads the messages the canvas actually sends', () => {
		assert.deepStrictEqual([
			parseFromCanvas({ type: 'ready' }),
			parseFromCanvas({ type: 'pick', index: 2 }),
			parseFromCanvas({ type: 'reveal', node: 'n4' }),
			parseFromCanvas({ type: 'place', node: 'n4', x: 120, y: -40 }),
			parseFromCanvas({ type: 'rearrange' }),
			parseFromCanvas({ type: 'tourDone' }),
			parseFromCanvas({ type: 'edit', edit: { op: 'setPin', node: 'n1', pin: 'a0', text: 'x' } }),
			parseFromCanvas({ type: 'edit', edit: { op: 'remove', node: 'n1' } }),
			parseFromCanvas({ type: 'edit', edit: { op: 'insertAfter', node: 'n1', text: 'f();' } }),
			parseFromCanvas({ type: 'edit', edit: { op: 'move', node: 'n1', after: 'n2' } }),
			parseFromCanvas({ type: 'find', query: 'rows' }),
			parseFromCanvas({ type: 'arrange', mode: 'straighten', nodes: ['n1', 'n2'] }),
		], [
			{ type: 'ready' },
			{ type: 'pick', index: 2 },
			{ type: 'reveal', node: 'n4' },
			{ type: 'place', node: 'n4', x: 120, y: -40 },
			{ type: 'rearrange' },
			{ type: 'tourDone' },
			{ type: 'edit', edit: { op: 'setPin', node: 'n1', pin: 'a0', text: 'x' } },
			{ type: 'edit', edit: { op: 'remove', node: 'n1' } },
			{ type: 'edit', edit: { op: 'insertAfter', node: 'n1', text: 'f();' } },
			{ type: 'edit', edit: { op: 'move', node: 'n1', after: 'n2' } },
			{ type: 'find', query: 'rows' },
			{ type: 'arrange', mode: 'straighten', nodes: ['n1', 'n2'] },
		]);
	});

	// A webview is the one place a message can arrive shaped however it likes, so nothing that is not
	// recognised is passed on: an unknown message does nothing rather than something unintended.
	test('anything else is dropped rather than half-understood', () => {
		assert.deepStrictEqual([
			parseFromCanvas(undefined),
			parseFromCanvas(null),
			parseFromCanvas('ready'),
			parseFromCanvas({}),
			parseFromCanvas({ type: 'quit' }),
			parseFromCanvas({ type: 'pick' }),
			parseFromCanvas({ type: 'pick', index: '2' }),
			parseFromCanvas({ type: 'pick', index: 1.5 }),
			parseFromCanvas({ type: 'reveal', node: 7 }),
			parseFromCanvas({ type: 'edit' }),
			parseFromCanvas({ type: 'edit', edit: { op: 'setPin', node: 'n1', pin: 'a0' } }),
			parseFromCanvas({ type: 'edit', edit: { op: 'remove' } }),
			parseFromCanvas({ type: 'edit', edit: { op: 'rename', node: 'n1', text: 'x' } }),
			parseFromCanvas({ type: 'edit', edit: { op: 'move', node: 'n1' } }),
			parseFromCanvas({ type: 'place', node: 'n1' }),
			parseFromCanvas({ type: 'place', node: 'n1', x: 'left', y: 0 }),
			parseFromCanvas({ type: 'find' }),
			parseFromCanvas({ type: 'arrange', mode: 'sideways', nodes: ['n1'] }),
			parseFromCanvas({ type: 'arrange', mode: 'top', nodes: 'n1' }),
			parseFromCanvas({ type: 'arrange', mode: 'top', nodes: [1, 2] }),
		], new Array(20).fill(undefined));
	});
});
