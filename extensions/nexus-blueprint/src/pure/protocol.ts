/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What the canvas and the extension say to each other.
//
// The file is the only thing that is true. The canvas holds no state that the file does not already
// contain: it is sent a drawing, it sends back an intent, and the answer comes as a fresh drawing.
// That is what keeps the two views from disagreeing about what the code is.

import { BlueprintEdit } from './toEdits';
import { Layout } from './layout';
import { Blueprint } from './model';

/** One entry in the function picker. */
export interface FunctionEntry {
	readonly name: string;
	readonly startLine: number;
	readonly coverage: number;
}

export type ToCanvas =
	/** Draw this function. Sent on open, on every text change, and after any accepted edit. */
	| { readonly type: 'render'; readonly blueprint: Blueprint; readonly layout: Layout; readonly functions: readonly FunctionEntry[]; readonly active: number }
	/** The file holds nothing this canvas can draw. */
	| { readonly type: 'empty'; readonly reason: string }
	/** Mark the node the text cursor is inside, so the two views point at the same statement. */
	| { readonly type: 'highlight'; readonly node: string | undefined }
	/** An edit was refused; say so where the user asked for it rather than in a corner. */
	| { readonly type: 'refused'; readonly reason: string };

export type FromCanvas =
	/** The canvas is ready to be drawn into. */
	| { readonly type: 'ready' }
	/** Show a different function. */
	| { readonly type: 'pick'; readonly index: number }
	/** Put the text cursor on this node's statement. */
	| { readonly type: 'reveal'; readonly node: string }
	/** Change the file. */
	| { readonly type: 'edit'; readonly edit: BlueprintEdit };

/** Reads a message that arrived from the canvas, or nothing when it is not one we know. */
export function parseFromCanvas(raw: unknown): FromCanvas | undefined {
	if (typeof raw !== 'object' || raw === null) {
		return undefined;
	}
	const message = raw as Record<string, unknown>;
	switch (message.type) {
		case 'ready':
			return { type: 'ready' };
		case 'pick':
			return Number.isInteger(message.index) ? { type: 'pick', index: message.index as number } : undefined;
		case 'reveal':
			return typeof message.node === 'string' ? { type: 'reveal', node: message.node } : undefined;
		case 'edit': {
			const edit = parseEdit(message.edit);
			return edit ? { type: 'edit', edit } : undefined;
		}
		default:
			return undefined;
	}
}

function parseEdit(raw: unknown): BlueprintEdit | undefined {
	if (typeof raw !== 'object' || raw === null) {
		return undefined;
	}
	const edit = raw as Record<string, unknown>;
	const node = edit.node;
	if (typeof node !== 'string') {
		return undefined;
	}
	switch (edit.op) {
		case 'setPin':
			return typeof edit.pin === 'string' && typeof edit.text === 'string'
				? { op: 'setPin', node, pin: edit.pin, text: edit.text }
				: undefined;
		case 'remove':
			return { op: 'remove', node };
		case 'insertAfter':
			return typeof edit.text === 'string' ? { op: 'insertAfter', node, text: edit.text } : undefined;
		case 'move':
			return typeof edit.after === 'string' ? { op: 'move', node, after: edit.after } : undefined;
		default:
			return undefined;
	}
}
