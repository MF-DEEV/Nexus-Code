/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Turning a match into three drawings that share one set of names.
//
// The union is the after reading with the deletions put back where they were. Saying it that way
// round is what makes it simple: every node of the after reading is in it, in its own order, and a
// removed node is inserted at the place its neighbours say it stood.
//
// Out of that come three real `Blueprint`s in one id space - before, both, after - and the layout
// is asked about each of them without being told anything about a difference. That is the whole
// trick, and it buys two things. A node keeps one name across all three states, so the canvas can
// move it from where it was to where it will be rather than destroying it and building another.
// And the "after" drawing is laid out from a blueprint isomorphic to the real one, so what the
// reader is shown before saying yes is, to the pixel, what they get after saying it.
//
// Spans here are made up. The layout reads nesting out of them with one stack and needs nothing
// else from them, so a depth-first walk handing out rising numbers reproduces the nesting of
// whichever side is being built. Line numbers are the real ones, because those are for people.

import { DiffSide, DiffWire, PinChange, Union, UnionNode } from './diffModel';
import { Match, parentsOf } from './diffMatch';
import { Blueprint, BlueprintNode, computeCoverage, isValueNode, Pin, SourceSpan, Wire } from './model';

/**
 * A checksum no text can have - `checksumOf` is an unsigned 32-bit number. None of the three
 * drawings is an offset into any file: the spans in them are made up, so an edit planned against
 * one would land on whatever now happens to sit at those bytes. `planEdit` refuses outright on a
 * checksum that does not match the text it is handed, which makes this that refusal.
 */
export const NOT_A_FILE = -1;

/** What the reader sees when two readings disagree: the old, an arrow, and the new. */
export function bothWays(before: string | undefined, after: string | undefined): string {
	if (before === undefined) {
		return after ?? '';
	}
	if (after === undefined || before === after) {
		return before;
	}
	// allow-any-unicode-next-line
	return `${before} → ${after}`;
}

function childrenOf(blueprint: Blueprint): Map<string, BlueprintNode[]> {
	const parents = parentsOf(blueprint);
	const children = new Map<string, BlueprintNode[]>();
	for (const node of blueprint.nodes) {
		const under = parents.get(node.id) ?? '';
		children.set(under, [...(children.get(under) ?? []), node]);
	}
	return children;
}

/**
 * The union, built by walking the after reading and putting the removals back.
 *
 * A pair is always emitted where its **after** node stands, because that is where it is going. A
 * before node with no partner is emitted where it stood. A before node whose partner lives under
 * some other statement - a statement dragged out of the branch it was in - is passed over here and
 * emitted there, so nothing is drawn twice.
 */
export function buildUnion(before: Blueprint, after: Blueprint, match: Match): Union {
	const beforeChildren = childrenOf(before);
	const afterChildren = childrenOf(after);
	const nodes: UnionNode[] = [];
	const fromBefore = new Map<string, string>();
	const fromAfter = new Map<string, string>();
	let next = 1;

	const level = (mine: readonly BlueprintNode[], theirs: readonly BlueprintNode[], parent: string | undefined): void => {
		const place = (one: BlueprintNode | undefined, other: BlueprintNode | undefined) => {
			const id = `u${next++}`;
			const node: UnionNode = {
				id,
				before: one,
				after: other,
				parent,
				value: isValueNode(one ?? other!),
			};
			nodes.push(node);
			if (one) {
				fromBefore.set(one.id, id);
			}
			if (other) {
				fromAfter.set(other.id, id);
			}
			level(one ? beforeChildren.get(one.id) ?? [] : [], other ? afterChildren.get(other.id) ?? [] : [], id);
		};

		const here = new Set(mine.map(node => node.id));
		let at = 0;
		// Everything of mine up to `until` that has no partner anywhere: those are the removals, and
		// this is the place they stood. One that does have a partner is stepped over in silence - it
		// is drawn wherever that partner is, which may be under an entirely different statement.
		const removalsUpTo = (until: number) => {
			for (; at < until; at++) {
				if (!match.pairs.has(mine[at].id)) {
					place(mine[at], undefined);
				}
			}
		};

		for (const other of theirs) {
			const partner = match.back.get(other.id);
			if (partner !== undefined && here.has(partner)) {
				// Only step forward for a partner that is still ahead of us. One that is behind means
				// two statements swapped places: the pair is drawn here, where it is going, and the
				// walk stays where it was rather than stepping over a node it has not drawn yet.
				const target = mine.findIndex(node => node.id === partner);
				if (target >= at) {
					removalsUpTo(target);
					at = target + 1;
				}
				place(mine.find(node => node.id === partner), other);
				continue;
			}
			// Either brand new, or arrived from somewhere else in the function. Both are drawn here,
			// and only the first of the two counts as an addition.
			place(partner !== undefined ? before.nodes.find(node => node.id === partner) : undefined, other);
		}
		removalsUpTo(mine.length);
	};

	level(beforeChildren.get('') ?? [], afterChildren.get('') ?? [], undefined);

	return { nodes, wires: unionWires(before, after, fromBefore, fromAfter), fromBefore, fromAfter };
}

function wireKey(wire: { from: { node: string; pin: string }; to: { node: string; pin: string }; kind: string }): string {
	return `${wire.from.node}/${wire.from.pin}>${wire.to.node}/${wire.to.pin}/${wire.kind}`;
}

function through(wire: Wire, names: ReadonlyMap<string, string>): Wire | undefined {
	const from = names.get(wire.from.node);
	const to = names.get(wire.to.node);
	return from && to ? { from: { node: from, pin: wire.from.pin }, to: { node: to, pin: wire.to.pin }, kind: wire.kind } : undefined;
}

/**
 * Every wire either reading names, with what became of it. A wire that runs between the same two
 * pins of the same two nodes on both sides is the same wire; one that does not is a wire taken out
 * and a wire put in, which is exactly how a rewiring should read.
 */
function unionWires(before: Blueprint, after: Blueprint, fromBefore: ReadonlyMap<string, string>, fromAfter: ReadonlyMap<string, string>): DiffWire[] {
	const was = new Map<string, Wire>();
	for (const wire of before.wires) {
		const named = through(wire, fromBefore);
		if (named) {
			was.set(wireKey(named), named);
		}
	}
	const is = new Map<string, Wire>();
	for (const wire of after.wires) {
		const named = through(wire, fromAfter);
		if (named) {
			is.set(wireKey(named), named);
		}
	}

	const out: DiffWire[] = [];
	for (const [key, wire] of was) {
		out.push({ ...wire, change: is.has(key) ? 'same' : 'removed' });
	}
	for (const [key, wire] of is) {
		if (!was.has(key)) {
			out.push({ ...wire, change: 'added' });
		}
	}
	return out;
}

/** Whether a union node is in the reading a state draws. The middle state draws all of them. */
export function inSide(node: UnionNode, side: DiffSide): boolean {
	return side === 'both' ? true : !!(side === 'before' ? node.before : node.after);
}

/** A pin as the middle state draws it: the old label, an arrow and the new one where they differ. */
function mergePins(before: readonly Pin[] | undefined, after: readonly Pin[] | undefined): Pin[] {
	if (!before) {
		return [...(after ?? [])];
	}
	if (!after) {
		return [...before];
	}
	const was = new Map(before.map(pin => [pin.id, pin]));
	const merged = after.map(pin => {
		const old = was.get(pin.id);
		return old ? { ...pin, name: bothWays(old.name, pin.name), role: bothWays(old.role, pin.role) || undefined } : pin;
	});
	const here = new Set(after.map(pin => pin.id));
	return [...merged, ...before.filter(pin => !here.has(pin.id))];
}

/**
 * Which pins of a matched pair say something different, and what they say on each side.
 *
 * A pin with a wire coming into it is the case this has to be careful about. Its `text` is the whole
 * expression that arrives there - which is drawn, in full, by the node on the other end of that
 * wire. So `return a * b` becoming `return a + b` changes the text on the return's pin without
 * changing one thing the reader sees on the return box, and reading the text there marks a node
 * nobody touched and reports the operator's change twice. What is written on a *fed* pin is its
 * label and nothing else; the text only counts where there is no wire and the pin is the field.
 */
export function pinChanges(before: BlueprintNode | undefined, after: BlueprintNode | undefined, fedBefore: ReadonlySet<string>, fedAfter: ReadonlySet<string>): PinChange[] {
	if (!before || !after) {
		return [];
	}
	const label = (pin: Pin) => (pin.role ? `${pin.role} ${pin.name}` : pin.name);
	const was = new Map(before.inputs.concat(before.outputs).map(pin => [pin.id, pin]));
	const is = new Map(after.inputs.concat(after.outputs).map(pin => [pin.id, pin]));
	const wrote = (pin: Pin, fed: ReadonlySet<string>) => (fed.has(pin.id) ? '' : pin.text ?? '');
	const changes: PinChange[] = [];
	for (const id of new Set([...was.keys(), ...is.keys()])) {
		const old = was.get(id);
		const now = is.get(id);
		if (old && now && label(old) === label(now) && wrote(old, fedBefore) === wrote(now, fedAfter)) {
			continue;
		}
		changes.push({ pin: id, before: old && label(old), after: now && label(now) });
	}
	return changes;
}

/**
 * One of the three drawings, as a blueprint the layout can be asked about without being told
 * anything at all about a difference.
 *
 * The two end states are the real readings with their nodes renamed, spans and order untouched.
 * That is not a shortcut - it is the guarantee. A node can move out of the block it was in, and
 * then it has one parent in one reading and a different one in the other, so no single tree can
 * express both; built from a shared tree, the before state drew a statement at the top of the
 * function that the file plainly has inside an `if`. Keeping each side's own spans makes the
 * layout of a state identical to the layout of the reading it stands for by construction rather
 * than by luck, and tests hold it that way.
 *
 * Only the middle state is made up, and only it needs to be: it is the one drawing that has to
 * hold both readings at once, so it gets the union's tree and offsets handed out depth first.
 */
export function stateBlueprint(before: Blueprint, after: Blueprint, union: Union, side: DiffSide): Blueprint {
	return side === 'both' ? middleState(before, after, union) : endState(side === 'before' ? before : after,
		side === 'before' ? union.fromBefore : union.fromAfter);
}

/** A real reading, renamed into the union's id space and otherwise left exactly as it was. */
function endState(real: Blueprint, names: ReadonlyMap<string, string>): Blueprint {
	return {
		...real,
		checksum: NOT_A_FILE,
		nodes: real.nodes.map(node => ({ ...node, id: names.get(node.id)! })),
		wires: real.wires.map(wire => through(wire, names)).filter((wire): wire is Wire => !!wire),
	};
}

function middleState(before: Blueprint, after: Blueprint, union: Union): Blueprint {
	const children = new Map<string, UnionNode[]>();
	for (const node of union.nodes) {
		const under = node.parent ?? '';
		children.set(under, [...(children.get(under) ?? []), node]);
	}

	// Made-up offsets, handed out depth first so a statement's span holds the spans of whatever is
	// written inside it and every span starts after the one before it. That is all the layout reads
	// out of a span. Line numbers stay real, because those are the ones shown to people.
	const spans = new Map<string, SourceSpan>();
	let offset = 0;
	const walk = (nodes: readonly UnionNode[]): void => {
		for (const node of nodes) {
			const start = offset++;
			const real = node.after ?? node.before!;
			walk(children.get(node.id) ?? []);
			spans.set(node.id, { start, end: offset++, startLine: real.span.startLine, endLine: real.span.endLine });
		}
	};
	walk(children.get('') ?? []);

	const nodes: BlueprintNode[] = union.nodes.map(node => {
		const real = node.after ?? node.before!;
		const merged = node.before && node.after;
		return {
			...real,
			id: node.id,
			title: merged ? bothWays(node.before!.title, node.after!.title) : real.title,
			inputs: merged ? mergePins(node.before!.inputs, node.after!.inputs) : real.inputs,
			outputs: merged ? mergePins(node.before!.outputs, node.after!.outputs) : real.outputs,
			span: spans.get(node.id)!,
		};
	});

	return {
		name: after.name,
		anonymous: after.anonymous,
		fileName: after.fileName,
		checksum: NOT_A_FILE,
		span: after.span,
		nodes,
		wires: union.wires.map(({ from, to, kind }): Wire => ({ from, to, kind })),
		coverage: computeCoverage(nodes),
		fileNames: [...new Set([...before.fileNames, ...after.fileNames])],
	};
}
