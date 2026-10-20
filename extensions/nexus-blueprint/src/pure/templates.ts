/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What a node palette can put on the canvas.
//
// This is the one place in the product where new code is written rather than read, so it is also
// the one place that has to be paranoid. Two things make that safe. Every template is a fixed
// string here rather than something assembled at the point of use, so the whole set can be - and
// is - put through the edit planner by a test; and everything they produce still goes through
// planEdit, which re-parses the result and refuses anything that would leave the file broken.
//
// A statement template stands alone. An expression template is built around what a pin already
// reads, because that is the gesture it belongs to: pulling a wire off a pin and asking for
// something to go between it and where it came from.

import { NodeKind } from './model';

/** What the reader sees before they choose, and what they get after. */
export interface Template {
	readonly id: string;
	/** Shown in the palette. Not the code: `if` reads better than `if (condition) {}`. */
	readonly label: string;
	/** The kind of node it will become once the file has been read again, which picks its icon. */
	readonly kind: NodeKind;
	/**
	 * The code, with `{0}` standing for what the pin reads now. Both sides use this one string -
	 * the canvas to show what the choice would produce, this module to produce it - so a palette
	 * that says one thing and writes another is not a state the two can get into.
	 */
	readonly pattern: string;
	/**
	 * The one word in the pattern that stands for something the reader has to put there. Naming it
	 * here is what lets the editor open on it the moment it lands: a template that writes a word
	 * nobody declared and then leaves it sitting there has written code that only looks like code.
	 */
	readonly placeholder?: string;
	/**
	 * It gives the name a new value. Offered only for one that can take one: written over a `const`
	 * it compiles and throws the first time it runs.
	 */
	readonly assigns?: boolean;
	/**
	 * A name the template declares around the one it reads. Written over a name spelled the same -
	 * `for (const item of item)` - it compiles and throws, so another is chosen for it then.
	 */
	readonly declares?: string;
}

/** A statement stands on its own, so its pattern has nothing to build around. */
export const STATEMENT_TEMPLATES: readonly Template[] = [
	{ id: 'call', label: 'call', kind: 'call', pattern: 'doSomething();', placeholder: 'doSomething' },
	{ id: 'const', label: 'const', kind: 'set', pattern: 'const value = 0;' },
	{ id: 'if', label: 'if', kind: 'branch', pattern: 'if (condition) {\n}', placeholder: 'condition' },
	{ id: 'ifElse', label: 'if else', kind: 'branch', pattern: 'if (condition) {\n} else {\n}', placeholder: 'condition' },
	{ id: 'forEach', label: 'for each', kind: 'loop', pattern: 'for (const item of items) {\n}', placeholder: 'items' },
	{ id: 'while', label: 'while', kind: 'loop', pattern: 'while (condition) {\n}', placeholder: 'condition' },
	{ id: 'return', label: 'return', kind: 'return', pattern: 'return value;', placeholder: 'value' },
	{ id: 'try', label: 'try catch', kind: 'try', pattern: 'try {\n} catch (error) {\n}' },
	{ id: 'switch', label: 'switch', kind: 'switch', pattern: 'switch (value) {\n\tcase 0:\n\t\tbreak;\n}', placeholder: 'value' },
	{ id: 'throw', label: 'throw', kind: 'throw', pattern: 'throw new Error(\'went wrong\');' },
];

/**
 * Built around what the pin reads now. Every one of these keeps `{0}` exactly once, so choosing
 * one never loses what was already there - the gesture is "put something between this pin and what
 * it reads", and a template that dropped it would be a delete wearing the wrong name.
 */
export const EXPRESSION_TEMPLATES: readonly Template[] = [
	{ id: 'add', label: 'add', kind: 'op', pattern: '{0} + 0' },
	{ id: 'subtract', label: 'subtract', kind: 'op', pattern: '{0} - 0' },
	{ id: 'multiply', label: 'multiply', kind: 'op', pattern: '{0} * 1' },
	{ id: 'divide', label: 'divide', kind: 'op', pattern: '{0} / 1' },
	{ id: 'equals', label: 'is equal to', kind: 'op', pattern: '{0} === undefined' },
	{ id: 'notEquals', label: 'is not equal to', kind: 'op', pattern: '{0} !== undefined' },
	{ id: 'greater', label: 'is greater than', kind: 'op', pattern: '{0} > 0' },
	{ id: 'less', label: 'is less than', kind: 'op', pattern: '{0} < 0' },
	{ id: 'and', label: 'and', kind: 'op', pattern: '{0} && true' },
	{ id: 'or', label: 'or', kind: 'op', pattern: '{0} || false' },
	{ id: 'not', label: 'not', kind: 'op', pattern: '!{0}' },
	{ id: 'select', label: 'choose between two', kind: 'select', pattern: 'condition ? {0} : undefined', placeholder: 'condition' },
	{ id: 'field', label: 'read a field', kind: 'get', pattern: '{0}.field', placeholder: 'field' },
	{ id: 'index', label: 'read an item', kind: 'get', pattern: '{0}[0]' },
	{ id: 'pass', label: 'pass to a call', kind: 'call', pattern: 'doSomething({0})', placeholder: 'doSomething' },
	{ id: 'method', label: 'call a method on it', kind: 'call', pattern: '{0}.doSomething()', placeholder: 'doSomething' },
	{ id: 'array', label: 'put in an array', kind: 'make', pattern: '[{0}]' },
	{ id: 'object', label: 'put in an object', kind: 'make', pattern: '{ value: {0} }' },
];

/**
 * What can be done with a name, offered when a wire is pulled off the pin that hands it out and
 * let go over nothing: Unreal's list of what could read that value. `{0}` is the name, which is
 * always a bare identifier and so never needs brackets. Each is written after the statement that
 * introduces the name, which is the first place it can be read.
 */
export const READING_TEMPLATES: readonly Template[] = [
	{ id: 'readPass', label: 'pass it to a call', kind: 'call', pattern: 'doSomething({0});', placeholder: 'doSomething' },
	{ id: 'readMethod', label: 'call a method on it', kind: 'call', pattern: '{0}.doSomething();', placeholder: 'doSomething' },
	{ id: 'readField', label: 'read a field of it', kind: 'set', pattern: 'const value = {0}.field;', placeholder: 'field', declares: 'value' },
	{ id: 'readIf', label: 'branch on it', kind: 'branch', pattern: 'if ({0}) {\n}' },
	{ id: 'readForEach', label: 'for each item in it', kind: 'loop', pattern: 'for (const item of {0}) {\n}', declares: 'item' },
	{ id: 'readLog', label: 'log it', kind: 'call', pattern: 'console.log({0});' },
	{ id: 'readReturn', label: 'return it', kind: 'return', pattern: 'return {0};' },
	{ id: 'readSet', label: 'set it', kind: 'set', pattern: '{0} = value;', placeholder: 'value', assigns: true },
];

/** The kinds of block a set of statements can be put inside. */
export type WrapKind = 'if' | 'try' | 'forEach' | 'while';

/**
 * A block written around statements that are already there. Split into a header and a footer
 * because the statements go between them and are never reprinted - the file keeps its own bytes,
 * and the only thing that changes about them is one tab of indentation.
 */
export interface WrapTemplate {
	readonly id: WrapKind;
	readonly label: string;
	/** The line written above, ending in the brace the statements are now inside. */
	readonly header: string;
	/** What closes it, which for `try` is a whole catch clause rather than a brace. */
	readonly footer: string;
	/** The one word the reader has to replace, so the editor can open on it. */
	readonly placeholder?: string;
	/**
	 * A name the header itself introduces. Wrapping statements that already read that name would
	 * silently rebind it to the header's one - which parses, and is a different program.
	 */
	readonly declares?: string;
}

export const WRAP_TEMPLATES: readonly WrapTemplate[] = [
	{ id: 'if', label: 'if', header: 'if (condition) {', footer: '}', placeholder: 'condition' },
	{ id: 'while', label: 'while', header: 'while (condition) {', footer: '}', placeholder: 'condition' },
	{ id: 'forEach', label: 'for each', header: 'for (const item of items) {', footer: '}', placeholder: 'items', declares: 'item' },
	// No `declares`: `catch (error)` names its error inside the catch block alone, which this writes
	// empty, so the wrapped lines - in the try block - go on reading whatever `error` was before.
	{ id: 'try', label: 'try catch', header: 'try {', footer: '} catch (error) {\n}' },
];

export function wrapById(id: string): WrapTemplate | undefined {
	return WRAP_TEMPLATES.find(one => one.id === id);
}

export function templateById(id: string): Template | undefined {
	return STATEMENT_TEMPLATES.find(one => one.id === id) ?? EXPRESSION_TEMPLATES.find(one => one.id === id)
		?? READING_TEMPLATES.find(one => one.id === id);
}

/**
 * The code a template produces. `current` is what the pin reads now and is wrapped in brackets
 * where it is anything but a single name or number: `a + b` chosen for `multiply` has to become
 * `(a + b) * value` and not `a + b * value`, which is a different sum that still parses.
 */
export function expand(template: Template, current = ''): string {
	return template.pattern.replace('{0}', bracketed(current));
}

/**
 * A reading template written for this name. Where the name is the one the template declares, the
 * declared one becomes another - `for (const item2 of item)` - rather than a loop over itself.
 */
export function expandReading(template: Template, name: string, taken: ReadonlySet<string> = new Set()): string {
	let written = template.pattern;
	const declared = template.declares;
	if (declared && (declared === name || taken.has(declared))) {
		let fresh = 2;
		while (`${declared}${fresh}` === name || taken.has(`${declared}${fresh}`)) {
			fresh++;
		}
		written = written.replace(new RegExp(`\\b${declared}\\b`, 'g'), `${declared}${fresh}`);
	}
	return written.replace('{0}', name);
}

/** Whether an expression can sit inside another one without brackets changing what it means. */
function bracketed(current: string): string {
	const trimmed = current.trim();
	if (trimmed === '' || /^[\w$.]+$/.test(trimmed) || /^[\w$.]+\(.*\)$/.test(trimmed)) {
		return trimmed;
	}
	return `(${trimmed})`;
}
