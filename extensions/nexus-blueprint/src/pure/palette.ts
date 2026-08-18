/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What a pin carries and what a node does, as names rather than colours.
//
// The colours themselves live in the stylesheet, bound to the editor's own chart tokens, so the
// canvas follows the theme the reader chose instead of insisting on a dark one. What belongs here
// is the part that is about code: deciding that this expression is a number and that one is a
// string, which is a judgement the stylesheet cannot make.

/** The families a pin can belong to. Each has a colour in the stylesheet. */
export const PIN_FAMILIES = ['exec', 'boolean', 'number', 'integer', 'string', 'object', 'struct', 'array', 'unknown'] as const;

/** The family each kind of node wears. Kinds that mean the same thing share one. */
export const HEADER_FAMILIES: Record<string, string> = {
	entry: 'entry',
	call: 'call',
	set: 'set',
	branch: 'choice',
	switch: 'choice',
	loop: 'repeat',
	try: 'guard',
	throw: 'guard',
	jump: 'plain',
	return: 'plain',
	yield: 'plain',
	declare: 'set',
	code: 'plain',
	op: 'pure',
	get: 'pure',
	make: 'pure',
	format: 'pure',
	select: 'pure',
	lambda: 'pure',
	element: 'pure',
};

/**
 * What a pin is carrying, as far as a colour is concerned. There is no type checker behind this
 * canvas, so the type is read off the shape of the expression: a guess that is right often enough
 * to help and never load-bearing, since nothing but the colour depends on it.
 */
export function pinType(pin: { readonly kind: string; readonly type?: string; readonly text?: string }): string {
	if (pin.kind === 'exec') {
		return 'exec';
	}
	const source = (pin.type ?? pin.text ?? '').trim();
	if (/^(true|false)$/.test(source) || /^!/.test(source) || /(===|!==|>=|<=|&&|\|\|)/.test(source)) { return 'boolean'; }
	if (/^boolean$/i.test(source)) { return 'boolean'; }
	if (/^-?\d+$/.test(source)) { return 'integer'; }
	if (/^-?\d*\.\d+$/.test(source) || /^number$/i.test(source)) { return 'number'; }
	if (/^['"`]/.test(source) || /^string$/i.test(source)) { return 'string'; }
	if (/^\[/.test(source) || /\[\]$/.test(source) || /^(Array|ReadonlyArray)</.test(source)) { return 'array'; }
	if (/^\{/.test(source)) { return 'struct'; }
	if (source === '') { return 'unknown'; }
	return 'object';
}
