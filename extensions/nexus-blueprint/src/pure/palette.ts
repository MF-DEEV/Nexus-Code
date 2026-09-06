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

import { Blueprint } from './model';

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

/**
 * The colour family every pin's value belongs to, by `nodeId:pinId`.
 *
 * An output pin has no expression of its own to read a colour from, so it takes the colour of
 * whatever the node hands out: the value a name was given, or the call's result. Without that every
 * wire on the canvas would leave its node the same grey. A parameter has no expression at all
 * unless it was annotated, so it takes the colour of a value that came from somewhere else, which
 * is what a parameter is.
 */
export function pinTypesOf(blueprint: Blueprint): Record<string, string> {
	const types: Record<string, string> = {};
	for (const node of blueprint.nodes) {
		for (const pin of [...node.inputs, ...node.outputs]) {
			types[`${node.id}:${pin.id}`] = pinType(pin);
		}
		const value = node.inputs.find(pin => pin.id === 'value');
		for (const pin of node.outputs) {
			if (pin.kind !== 'data') {
				continue;
			}
			const key = `${node.id}:${pin.id}`;
			if (types[key] === 'unknown') {
				types[key] = value ? types[`${node.id}:${value.id}`] : 'object';
			}
		}
	}
	return types;
}

/** Every pin a wire actually reaches, by `nodeId:pinId`. Those are drawn filled rather than hollow. */
export function connectedIn(blueprint: Blueprint): Record<string, true> {
	const connected: Record<string, true> = {};
	for (const wire of blueprint.wires) {
		connected[`${wire.from.node}:${wire.from.pin}`] = true;
		connected[`${wire.to.node}:${wire.to.pin}`] = true;
	}
	return connected;
}
