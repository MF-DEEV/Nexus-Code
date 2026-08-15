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
	/** Where execution starts, one per function, carrying the parameters as output pins. */
	| 'entry';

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
}

export interface BlueprintNode {
	readonly id: string;
	readonly kind: NodeKind;
	/** What the box says: `query`, `rows`, `branch`, or the raw text for a code node. */
	readonly title: string;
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

export function execPin(id: string, name = ''): Pin {
	return { id, name, kind: 'exec' };
}

export function dataPin(id: string, name: string, type?: string, span?: SourceSpan, text?: string): Pin {
	return { id, name, kind: 'data', type, span, text };
}

/**
 * The share of nodes that carry real structure. A graph made mostly of opaque code boxes is a
 * worse view of the function than the text was, and the canvas should say so rather than pretend.
 */
export function computeCoverage(nodes: readonly BlueprintNode[]): number {
	const drawable = nodes.filter(node => node.kind !== 'entry');
	if (drawable.length === 0) {
		return 1;
	}
	return (drawable.length - drawable.filter(node => node.kind === 'code').length) / drawable.length;
}
