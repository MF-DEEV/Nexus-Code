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
			parseFromCanvas({ type: 'edit', edit: { op: 'setTitle', node: 'v3', text: '+' } }),
			parseFromCanvas({ type: 'find', query: 'rows' }),
			parseFromCanvas({ type: 'arrange', mode: 'straighten', nodes: ['n1', 'n2'] }),
			parseFromCanvas({ type: 'drill', node: 'v7' }),
			parseFromCanvas({ type: 'climb', index: 0 }),
			parseFromCanvas({ type: 'insertTemplate', template: 'if', after: 'n2' }),
			parseFromCanvas({ type: 'wrapPin', template: 'multiply', node: 'n2', pin: 'a0' }),
			parseFromCanvas({ type: 'askPreviews', node: 'n2', pin: 'a0' }),
			parseFromCanvas({ type: 'edit', edit: { op: 'addArgument', node: 'n2' } }),
			parseFromCanvas({ type: 'edit', edit: { op: 'removeArgument', node: 'n2', pin: 'a1' } }),
			parseFromCanvas({ type: 'copy', nodes: ['n1', 'n2'] }),
			parseFromCanvas({ type: 'paste', after: 'n2' }),
			parseFromCanvas({ type: 'group', at: -1, title: 'reading', nodes: ['n1', 'n2'] }),
			parseFromCanvas({ type: 'edit', edit: { op: 'rename', node: 'n2', pin: 'total', text: 'sum' } }),
			parseFromCanvas({ type: 'edit', edit: { op: 'addElse', node: 'n1' } }),
			parseFromCanvas({ type: 'edit', edit: { op: 'wrap', nodes: ['n1', 'n2'], kind: 'try' } }),
			parseFromCanvas({ type: 'removeNodes', nodes: ['n1', 'n2'] }),
			parseFromCanvas({ type: 'diffSettle', accepted: true }),
			parseFromCanvas({ type: 'diffSettle', accepted: false }),
			parseFromCanvas({ type: 'reviewAsGraph', indexes: [0, 2] }),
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
			{ type: 'edit', edit: { op: 'setTitle', node: 'v3', text: '+' } },
			{ type: 'find', query: 'rows' },
			{ type: 'arrange', mode: 'straighten', nodes: ['n1', 'n2'] },
			{ type: 'drill', node: 'v7' },
			{ type: 'climb', index: 0 },
			{ type: 'insertTemplate', template: 'if', after: 'n2' },
			{ type: 'wrapPin', template: 'multiply', node: 'n2', pin: 'a0' },
			{ type: 'askPreviews', node: 'n2', pin: 'a0' },
			{ type: 'edit', edit: { op: 'addArgument', node: 'n2' } },
			{ type: 'edit', edit: { op: 'removeArgument', node: 'n2', pin: 'a1' } },
			{ type: 'copy', nodes: ['n1', 'n2'] },
			{ type: 'paste', after: 'n2' },
			{ type: 'group', at: -1, title: 'reading', nodes: ['n1', 'n2'] },
			{ type: 'edit', edit: { op: 'rename', node: 'n2', pin: 'total', text: 'sum' } },
			{ type: 'edit', edit: { op: 'addElse', node: 'n1' } },
			{ type: 'edit', edit: { op: 'wrap', nodes: ['n1', 'n2'], kind: 'try' } },
			{ type: 'removeNodes', nodes: ['n1', 'n2'] },
			{ type: 'diffSettle', accepted: true },
			{ type: 'diffSettle', accepted: false },
			{ type: 'reviewAsGraph', indexes: [0, 2] },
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
			parseFromCanvas({ type: 'drill' }),
			parseFromCanvas({ type: 'drill', node: 7 }),
			parseFromCanvas({ type: 'climb' }),
			parseFromCanvas({ type: 'climb', index: '0' }),
			parseFromCanvas({ type: 'insertTemplate', template: 'if' }),
			parseFromCanvas({ type: 'wrapPin', template: 'multiply', node: 'n2' }),
			parseFromCanvas({ type: 'askPreviews', node: 'n2' }),
			parseFromCanvas({ type: 'edit', edit: { op: 'removeArgument', node: 'n2' } }),
			parseFromCanvas({ type: 'copy', nodes: ['n1', 7] }),
			parseFromCanvas({ type: 'paste' }),
			parseFromCanvas({ type: 'group', at: 0, title: 'x' }),
			parseFromCanvas({ type: 'edit', edit: { op: 'rename', node: 'n2', pin: 'total' } }),
			parseFromCanvas({ type: 'edit', edit: { op: 'addElse' } }),
			// A kind the templates do not have would otherwise reach planEdit and be refused there, with
			// a sentence about the file rather than about the thing that was never a way to wrap anything.
			parseFromCanvas({ type: 'edit', edit: { op: 'wrap', nodes: ['n1'], kind: 'sideways' } }),
			parseFromCanvas({ type: 'edit', edit: { op: 'wrap', kind: 'if' } }),
			parseFromCanvas({ type: 'edit', edit: { op: 'wrap', nodes: ['n1', 7], kind: 'if' } }),
			parseFromCanvas({ type: 'removeNodes' }),
			parseFromCanvas({ type: 'removeNodes', nodes: ['n1', 7] }),
			parseFromCanvas({ type: 'edit' }),
			parseFromCanvas({ type: 'edit', edit: { op: 'setPin', node: 'n1', pin: 'a0' } }),
			parseFromCanvas({ type: 'edit', edit: { op: 'remove' } }),
			parseFromCanvas({ type: 'edit', edit: { op: 'rename', node: 'n1', text: 'x' } }),
			parseFromCanvas({ type: 'edit', edit: { op: 'move', node: 'n1' } }),
			parseFromCanvas({ type: 'edit', edit: { op: 'setTitle', node: 'n1' } }),
			parseFromCanvas({ type: 'place', node: 'n1' }),
			parseFromCanvas({ type: 'place', node: 'n1', x: 'left', y: 0 }),
			parseFromCanvas({ type: 'find' }),
			parseFromCanvas({ type: 'arrange', mode: 'sideways', nodes: ['n1'] }),
			parseFromCanvas({ type: 'arrange', mode: 'top', nodes: 'n1' }),
			parseFromCanvas({ type: 'arrange', mode: 'top', nodes: [1, 2] }),
			// An answer to a comparison that does not say yes or no is not an answer, and defaulting it
			// either way would settle somebody's change for them.
			parseFromCanvas({ type: 'diffSettle' }),
			parseFromCanvas({ type: 'diffSettle', accepted: 'yes' }),
			parseFromCanvas({ type: 'reviewAsGraph' }),
			parseFromCanvas({ type: 'reviewAsGraph', indexes: ['0'] }),
		], new Array(43).fill(undefined));
	});

	test('reads what a wire, a key or the review says, and refuses what is malformed', () => {
		assert.deepStrictEqual([
			parseFromCanvas({ type: 'edit', edit: { op: 'move', node: 'n1', after: 'n2', pin: 'then' } }),
			parseFromCanvas({ type: 'edit', edit: { op: 'insertAfter', node: 'n2', text: 'f();', pin: 'body' } }),
			parseFromCanvas({ type: 'insertTemplate', template: 'call', after: 'n2', pin: 'else' }),
			parseFromCanvas({ type: 'paste', after: 'n2', pin: 'c0' }),
			parseFromCanvas({ type: 'cut', nodes: ['n1'] }),
			parseFromCanvas({ type: 'duplicate', nodes: ['n1', 'n2'] }),
			parseFromCanvas({ type: 'undo', redo: false }),
			parseFromCanvas({ type: 'toggleBreakpoint', nodes: ['n3'] }),
			parseFromCanvas({ type: 'reviewDismissed' }),
			parseFromCanvas({ type: 'edit', edit: { op: 'move', node: 'n1', after: 'n2', pin: 3 } }),
			parseFromCanvas({ type: 'paste', after: 'n2', pin: null }),
			parseFromCanvas({ type: 'cut', nodes: 'n1' }),
			parseFromCanvas({ type: 'undo' }),
			parseFromCanvas({ type: 'toggleBreakpoint', nodes: [1] }),
		], [
			{ type: 'edit', edit: { op: 'move', node: 'n1', after: 'n2', pin: 'then' } },
			{ type: 'edit', edit: { op: 'insertAfter', node: 'n2', text: 'f();', pin: 'body' } },
			{ type: 'insertTemplate', template: 'call', after: 'n2', pin: 'else' },
			{ type: 'paste', after: 'n2', pin: 'c0' },
			{ type: 'cut', nodes: ['n1'] },
			{ type: 'duplicate', nodes: ['n1', 'n2'] },
			{ type: 'undo', redo: false },
			{ type: 'toggleBreakpoint', nodes: ['n3'] },
			{ type: 'reviewDismissed' },
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
		]);
	});
});
