/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What colour a pin and a node header are.
//
// A Blueprint reader knows a wire's type from across the screen without reading a word, and that
// only works if the colours are the ones they already know. These are the graph editor's own
// defaults, which are linear colours; screen values come from the same gamma the editor applies,
// so a boolean is the dark red it is in the engine rather than a red that looks about right.

/** The linear colour a pin type is drawn in. */
const PIN_LINEAR: Record<string, readonly [number, number, number]> = {
	exec: [1, 1, 1],
	boolean: [0.3, 0, 0],
	number: [0.357667, 1.0, 0.06],
	integer: [0.013702, 0.686, 0.482],
	string: [1.0, 0.0, 0.660537],
	object: [0.0, 0.4, 0.91],
	struct: [0.0, 0.1, 0.6],
	array: [1.0, 0.591255, 0.016512],
	unknown: [0.22, 0.1958, 0.1958],
};

/** The linear colour a kind of node wears on its title bar. */
const HEADER_LINEAR: Record<string, readonly [number, number, number]> = {
	entry: [1.0, 0.0, 0.0],
	call: [0.190525, 0.583898, 1.0],
	set: [0.4, 0.85, 0.35],
	branch: [0.35, 0.35, 0.4],
	switch: [0.35, 0.35, 0.4],
	loop: [0.35, 0.35, 0.4],
	try: [0.0, 0.35, 0.35],
	jump: [0.35, 0.35, 0.4],
	return: [1.0, 0.65, 0.4],
	throw: [1.0, 0.172585, 0.0],
	code: [0.22, 0.1958, 0.1958],
};

/**
 * A title bar is the node's colour turned well down: bright enough to name the kind at a glance,
 * dark enough that white text sits on it and that a screen full of nodes is not a screen of paint.
 */
const HEADER_INTENSITY = 0.3;

/** Linear to screen, through the gamma the editor renders with. */
function toHex(linear: readonly [number, number, number], intensity = 1): string {
	const channel = (value: number) => {
		const encoded = Math.round(255 * Math.pow(Math.min(1, Math.max(0, value * intensity)), 1 / 2.2));
		return encoded.toString(16).padStart(2, '0');
	};
	return `#${channel(linear[0])}${channel(linear[1])}${channel(linear[2])}`;
}

export const PIN_COLORS: Record<string, string> = Object.fromEntries(
	Object.entries(PIN_LINEAR).map(([name, linear]) => [name, toHex(linear)]));

export const HEADER_COLORS: Record<string, string> = Object.fromEntries(
	Object.entries(HEADER_LINEAR).map(([name, linear]) => [name, toHex(linear, HEADER_INTENSITY)]));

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
	if (/^-?\d+$/.test(source) || /^number$/i.test(source)) { return /^-?\d+$/.test(source) ? 'integer' : 'number'; }
	if (/^-?\d*\.\d+$/.test(source)) { return 'number'; }
	if (/^['"`]/.test(source) || /^string$/i.test(source)) { return 'string'; }
	if (/^\[/.test(source) || /\[\]$/.test(source) || /^(Array|ReadonlyArray)</.test(source)) { return 'array'; }
	if (/^\{/.test(source)) { return 'struct'; }
	if (source === '') { return 'unknown'; }
	return 'object';
}
