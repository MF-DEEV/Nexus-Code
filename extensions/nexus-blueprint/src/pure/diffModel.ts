/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What a difference between two readings of one function is, as a value.
//
// A leaf module on purpose. The matcher needs these types and so does the builder that turns a
// match into something the layout can draw, and the two need each other - `chunkModel.ts` exists
// in the AI extension for exactly this reason, after two modules requiring each other left a
// threshold `NaN` at module-evaluation time and every declaration took the wrong branch.

import { BlueprintNode, Wire } from './model';

/**
 * What happened to one node.
 *
 * `moved` is deliberately apart from `changed`: nothing about the node itself is different, only
 * where it sits in the run - which is the `move` operation, and which reads as a completely
 * different thing to somebody looking at the drawing.
 */
export type NodeChange = 'added' | 'removed' | 'changed' | 'moved' | 'same';

export type WireChange = 'added' | 'removed' | 'same';

/** Which reading a state of the drawing is made of. `both` is the union of the other two. */
export type DiffSide = 'before' | 'both' | 'after';

/** One pin whose label the reader would see change, and what it says on each side. */
export interface PinChange {
	readonly pin: string;
	/** Absent where the pin is not in that reading at all. */
	readonly before?: string;
	readonly after?: string;
}

export interface DiffNode {
	/** Its id in the union, which is the id it keeps in all three states. */
	readonly id: string;
	readonly change: NodeChange;
	/** What it is called in each reading, so the canvas can turn one label into the other. */
	readonly titleBefore?: string;
	readonly titleAfter?: string;
	readonly pins: readonly PinChange[];
	/** True where the node's comment is different, which no pin and no title says. */
	readonly noteChanged: boolean;
	/** The line it is on in the file, for the list. A removed node's line is the one it was on. */
	readonly line: number;
}

export interface DiffWire {
	readonly from: { readonly node: string; readonly pin: string };
	readonly to: { readonly node: string; readonly pin: string };
	readonly kind: Wire['kind'];
	readonly change: WireChange;
}

/** One row of the list a person reads before saying yes. Ordered as the drawing reads. */
export interface DiffChange {
	readonly node: string;
	readonly change: Exclude<NodeChange, 'same'>;
	/** A sentence, not a label: this is also what a screen reader is given. */
	readonly said: string;
	readonly line: number;
}

export interface DiffCounts {
	readonly added: number;
	readonly removed: number;
	readonly changed: number;
	readonly moved: number;
}

/**
 * One node of the union: the same thing as read before the change, as read after it, or both.
 * A node with neither would be nothing at all, so at least one of the two is always set.
 */
export interface UnionNode {
	readonly id: string;
	readonly before?: BlueprintNode;
	readonly after?: BlueprintNode;
	/** The statement this is written inside, as a union id. Absent at the top of the function. */
	readonly parent?: string;
	/** Worked out rather than done: laid out beside its reader, and never a line to move or delete. */
	readonly value: boolean;
}

export interface Union {
	/** In the order the merged function reads, which is the order the layout needs. */
	readonly nodes: readonly UnionNode[];
	readonly wires: readonly DiffWire[];
	/** Node id in that reading to node id in the union. */
	readonly fromBefore: ReadonlyMap<string, string>;
	readonly fromAfter: ReadonlyMap<string, string>;
}
