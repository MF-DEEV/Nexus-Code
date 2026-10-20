/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The Blueprint model: a function drawn as boxes with pins, joined by wires.
//
// Two wire kinds, as in Unreal: execution decides what runs next, data decides what a pin
// receives. Every node keeps the source span it came from, because the graph is a view of real
// code and every edit has to find its way back to exactly those bytes.

/** Where a node came from. Offsets, not lines: a text edit is applied to a span. */
export interface SourceSpan {
	readonly start: number;
	readonly end: number;
	readonly startLine: number;
	readonly endLine: number;
}

export type NodeKind =
	/** A call: `pool.query(sql)`. The workhorse of real code. */
	| 'call'
	/** Introducing or assigning a name: `const rows = ...`, `this.total = ...`. */
	| 'set'
	/** Handing a value back out of the function. */
	| 'return'
	/** A two-way fork on a condition. */
	| 'branch'
	/** Iterating a collection or a condition. */
	| 'loop'
	/** Guarded execution: a body, an optional handler that receives the error, an optional finally. */
	| 'try'
	/** A fork with one execution output per case. */
	| 'switch'
	/** `break` or `continue`: execution leaves the surrounding chain. */
	| 'jump'
	/** Throwing out of the function. */
	| 'throw'
	/** Handing a value to whoever is iterating this generator, and carrying on. */
	| 'yield'
	/** Introducing a name here: a nested function, a type, an interface, an enum, a class. */
	| 'declare'
	/** Code with no pin-and-wire form. Shown verbatim and edited as text, like a comment node. */
	| 'code'
	/** An operator worked out from its operands: `a * b`, `!ok`, `i++`. */
	| 'op'
	/** Reading something out of something else: `user.name`, `rows[0]`. */
	| 'get'
	/** Building a value out of parts: an object literal, an array literal. */
	| 'make'
	/** A string built from pieces: a template literal, one pin per hole. */
	| 'format'
	/** Choosing between two values on a condition: `a ? b : c`. */
	| 'select'
	/** A function written in place, drawn as its own graph rather than as text. */
	| 'lambda'
	/** Markup built from attributes and children: one JSX element. */
	| 'element'
	/** Where execution starts, one per function, carrying the parameters as output pins. */
	| 'entry';

/**
 * A node that works a value out rather than doing something. It stands for an expression written
 * inside a statement, sits to the left of whatever reads it, and is not a line anything can delete
 * or move. What says so is the absence of execution pins rather than the kind: a call is a call
 * whether it is a statement or an argument to one, and only its pins tell the two apart.
 */
export function isValueNode(node: BlueprintNode): boolean {
	return node.kind !== 'entry'
		&& !node.inputs.some(pin => pin.kind === 'exec')
		&& !node.outputs.some(pin => pin.kind === 'exec');
}

export type PinKind = 'exec' | 'data';

export interface Pin {
	readonly id: string;
	readonly name: string;
	readonly kind: PinKind;
	/** The declared or inferred type, when one is known. Purely for display and colouring. */
	readonly type?: string;
	/**
	 * The expression this pin reads, where one exists in the file. This is what makes the canvas
	 * writable: retyping a pin is a replacement of exactly these bytes, with nothing reprinted.
	 */
	readonly span?: SourceSpan;
	/**
	 * The verbatim source of that expression. The name is only as much of it as fits in a box, so
	 * anything that edits a pin has to start from this instead: seeding an editor with the label
	 * and writing it back replaces the code with an abbreviation of itself.
	 */
	readonly text?: string;
	/**
	 * The expression is a value written down rather than worked out, so the pin shows it as a field
	 * to type in instead of sending it to a node of its own. A Blueprint has no node for `4096`.
	 */
	readonly literal?: boolean;
	/**
	 * What the pin is for, where that is not the value it shows. A JSX attribute is the case this
	 * exists for: the field holds `"ring"` and the pin is still the `className`, and a box drawn
	 * with only one of those either loses which attribute it is or loses what it is set to.
	 */
	readonly role?: string;
	/**
	 * Where the body this execution output starts is written: a branch's then and else, a loop's
	 * body, a try's three blocks, a case. What makes a wire from one of these mean "run inside",
	 * as it does in Unreal: without it the only place a step could go is after the whole statement,
	 * and a wire pulled from `then` would put the step where both ways rejoin.
	 */
	readonly body?: Body;
}

/**
 * A body written as a braced block, as the single statement of an `if` or loop written without
 * braces, or as the statements of a case after its colon. The three are entered differently: after
 * the `{`, by putting braces round the statement, and after the `:`.
 */
export interface Body {
	readonly span: SourceSpan;
	readonly shape: 'block' | 'statement' | 'case';
}

export interface BlueprintNode {
	readonly id: string;
	readonly kind: NodeKind;
	/** What the box says: `query`, `rows`, `branch`, or the raw text for a code node. */
	readonly title: string;
	/**
	 * Where the title is written in the file, when it stands for exactly those bytes: the operator
	 * of `a * b`, the name in `user.name`, the function in `parse(x)`. Set only where retyping it
	 * would replace that token and nothing else - an `await f` says two things and only one of them
	 * is in the file, so a box promising to edit it would be promising more than it can do.
	 */
	readonly titleSpan?: SourceSpan;
	/**
	 * The room inside a call's brackets, from just after `(` to just before `)`. What makes the
	 * number of arguments something the graph can change: without it a new one could only be guessed
	 * at from where the last one ended, and a call with none has no last one to measure from.
	 */
	readonly argumentsSpan?: SourceSpan;
	/**
	 * What an `if` runs when its condition holds, and what it runs otherwise. Set only on a branch
	 * node, where both stand for exactly those bytes. `elseSpan` is absent when there is no else,
	 * which is the only way to tell: the node always draws both execution pins, and the one with
	 * nothing wired to it is how following statements rejoin.
	 */
	readonly thenSpan?: SourceSpan;
	readonly elseSpan?: SourceSpan;
	readonly inputs: readonly Pin[];
	readonly outputs: readonly Pin[];
	readonly span: SourceSpan;
	/** Verbatim source, kept for code nodes so the canvas can show exactly what is there. */
	readonly text?: string;
	/**
	 * The comment written against this statement, and where it lives. A note on a node is the
	 * file's own comment rather than a label stuck to the drawing, so editing one edits the code
	 * and reading the code shows what the drawing says.
	 */
	readonly note?: { readonly text: string; readonly span: SourceSpan };
	/** Why this became an opaque code node - shown to the user rather than hidden. */
	readonly opaqueReason?: string;
}

export interface Wire {
	readonly from: { readonly node: string; readonly pin: string };
	readonly to: { readonly node: string; readonly pin: string };
	readonly kind: PinKind;
}

export interface Blueprint {
	/** The function this graph is of. */
	readonly name: string;
	/**
	 * The function has no name of its own: a callback written where it is passed. Measured over
	 * this repository those are 48% of all functions, so listing them beside the named ones would
	 * bury the picker under one entry per `.map(...)`. They are reached by opening the node that
	 * stands for them instead, and the name here is only what that node and the trail call them.
	 */
	readonly anonymous: boolean;
	/** The file it was read from. `.tsx` and `.ts` are not the same language, so this matters. */
	readonly fileName: string;
	/**
	 * The text this drawing was made from. Every span here is an offset into that exact text, so
	 * an edit planned against anything else would land on whatever now happens to sit there.
	 */
	readonly checksum: number;
	readonly span: SourceSpan;
	readonly nodes: readonly BlueprintNode[];
	readonly wires: readonly Wire[];
	/** How much of the function the graph actually expresses, 0..1. One opaque node lowers it. */
	readonly coverage: number;
	/**
	 * The names the file declares around this function: what it imports, and what stands at its top
	 * level. Those are in scope here and the graph has no other way of knowing them, so without
	 * them anything offering a name to read would offer only the ones this function made itself.
	 */
	readonly fileNames: readonly string[];
}

/**
 * Identifies the text a drawing was made from. Not a security measure - it only has to notice that
 * the file moved under a drawing, which is the case where an edit lands on the wrong statement.
 */
export function checksumOf(text: string): number {
	let hash = 5381;
	for (let index = 0; index < text.length; index++) {
		hash = ((hash << 5) + hash + text.charCodeAt(index)) >>> 0;
	}
	return hash;
}

/** Comments that are instructions about the line below them rather than prose about the code. */
export const DIRECTIVE = /^[ \t]*\/\/[ \t]*(eslint-disable-next-line|@ts-expect-error|@ts-ignore|prettier-ignore|istanbul ignore next|[cv]8 ignore next)\b/;

export function execPin(id: string, name = ''): Pin {
	return { id, name, kind: 'exec' };
}

/**
 * The id of the pin that hands out a name. The name alone was the id until a function took a
 * parameter called `out`, or set one called `value`: the same id on the execution output, or on the
 * input that reads the value, and a wire meant for one landed on the other. Nothing that is not a
 * name starts with `=`, and no name can, so these ids meet no other pin's.
 */
export function namePinId(name: string): string {
	return `=${name}`;
}

export function dataPin(id: string, name: string, type?: string, span?: SourceSpan, text?: string, literal?: boolean, role?: string): Pin {
	return { id, name, kind: 'data', type, span, text, literal, role };
}

/**
 * The share of nodes that carry real structure. A graph made mostly of opaque code boxes is a
 * worse view of the function than the text was, and the canvas should say so rather than pretend.
 */
export function computeCoverage(nodes: readonly BlueprintNode[]): number {
	const drawable = nodes.filter(node => node.kind !== 'entry' && !isValueNode(node));
	if (drawable.length === 0) {
		return 1;
	}
	return (drawable.length - drawable.filter(node => node.kind === 'code').length) / drawable.length;
}
