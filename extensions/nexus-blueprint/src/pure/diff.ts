/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What changed between two readings of one function, as something a canvas can draw and a person
// can read.
//
// Everything a reader sees or hears is written here. The canvas draws and decides nothing, which is
// the same split the architecture panel and the AI panel already use, and the reason "1 node" is
// never "1 nodes" and a screen reader is handed a sentence where the drawing shows a badge.

import { DiffChange, DiffCounts, DiffNode, DiffSide, DiffWire, NodeChange, Union } from './diffModel';
import { Match, matchNodes, parentsOf, SIMILAR_ENOUGH } from './diffMatch';
import { buildUnion, pinChanges, stateBlueprint } from './diffUnion';
import { Layout } from './layout';
import { Blueprint, BlueprintNode } from './model';

export interface BlueprintDiff {
	/** The three drawings, all in the union's id space, so a node keeps one name across all of them. */
	readonly states: Readonly<Record<DiffSide, Blueprint>>;
	readonly nodes: readonly DiffNode[];
	readonly wires: readonly DiffWire[];
	readonly counts: DiffCounts;
	/** Only what actually changed, in the order the drawing reads. Nothing untouched is in here. */
	readonly changes: readonly DiffChange[];
	readonly union: Union;
	readonly match: Match;
}

export function diffBlueprints(before: Blueprint, after: Blueprint, threshold = SIMILAR_ENOUGH): BlueprintDiff {
	const match = matchNodes(before, after, threshold);
	const union = buildUnion(before, after, match);
	const moved = movedNodes(before, after, match);

	// A wire that is not the wire it was is drawn on the wire. It only decides what a *node* is when
	// it carries a value: a node whose input arrives from somewhere else is a changed node, while an
	// execution wire changes under any node with something newly inserted next to it, and lighting
	// those up would mark ten nodes for one addition.
	const dataIn = new Set(union.wires
		.filter(wire => wire.kind === 'data' && wire.change !== 'same')
		.map(wire => wire.to.node));

	const fedBefore = fedPins(before);
	const fedAfter = fedPins(after);

	// Where a value arriving at a pin comes from now, and where it came from before. Without this a
	// rewiring can only be reported as the fact that one happened, which is true and no use: the whole
	// of "this wire is plugged in over there now" is in the two names.
	const rewired = new Map<string, { was: Source[]; is: Source[] }>();
	for (const wire of union.wires) {
		if (wire.kind !== 'data' || wire.change === 'same') {
			continue;
		}
		const both = rewired.get(wire.to.node) ?? { was: [], is: [] };
		const source = sourceOf(union, wire.from.node, wire.from.pin, wire.change === 'removed' ? 'before' : 'after');
		(wire.change === 'removed' ? both.was : both.is).push(source);
		rewired.set(wire.to.node, both);
	}

	const nodes = union.nodes.map((node): DiffNode => {
		const pins = pinChanges(node.before, node.after,
			(node.before && fedBefore.get(node.before.id)) ?? EMPTY,
			(node.after && fedAfter.get(node.after.id)) ?? EMPTY);
		const change = ((): NodeChange => {
			if (!node.before) {
				return 'added';
			}
			if (!node.after) {
				return 'removed';
			}
			const different = node.before.title !== node.after.title
				|| pins.length > 0
				|| (node.before.note?.text ?? '') !== (node.after.note?.text ?? '')
				|| (node.before.text ?? '') !== (node.after.text ?? '')
				|| dataIn.has(node.id);
			return different ? 'changed' : moved.has(node.before.id) ? 'moved' : 'same';
		})();
		const shown = node.after ?? node.before!;
		return {
			id: node.id,
			change,
			titleBefore: node.before?.title,
			titleAfter: node.after?.title,
			pins,
			noteChanged: !!node.before && !!node.after
				&& (node.before.note?.text ?? '') !== (node.after.note?.text ?? ''),
			line: shown.span.startLine,
		};
	});

	const changes: DiffChange[] = [];
	const counts = { added: 0, removed: 0, changed: 0, moved: 0 };
	for (const node of nodes) {
		if (node.change === 'same') {
			continue;
		}
		counts[node.change]++;
		const union_ = union.nodes.find(one => one.id === node.id)!;
		changes.push({
			node: node.id,
			change: node.change,
			said: describe(node.change, union_.before, union_.after, node, rewired.get(node.id)),
			line: node.line,
		});
	}

	return {
		states: {
			before: stateBlueprint(before, after, union, 'before'),
			both: stateBlueprint(before, after, union, 'both'),
			after: stateBlueprint(before, after, union, 'after'),
		},
		nodes,
		wires: union.wires,
		counts,
		changes,
		union,
		match,
	};
}

const EMPTY: ReadonlySet<string> = new Set();

/** Every pin that has something wired into it, so the expression on it belongs to another box. */
function fedPins(blueprint: Blueprint): Map<string, Set<string>> {
	const fed = new Map<string, Set<string>>();
	for (const wire of blueprint.wires) {
		const pins = fed.get(wire.to.node) ?? new Set<string>();
		pins.add(wire.to.pin);
		fed.set(wire.to.node, pins);
	}
	return fed;
}

/** What a box is called out loud. A node whose title is its own kind says it once, not twice. */
export function nameOf(node: BlueprintNode): string {
	return node.title === node.kind ? node.kind : `${node.kind} ${node.title}`;
}

/**
 * One change in a sentence. This is the row in the list, and it is what a screen reader is given
 * instead of the drawing, so it has to say what happened rather than name a state.
 */
function describe(change: Exclude<NodeChange, 'same'>, before: BlueprintNode | undefined, after: BlueprintNode | undefined, node: DiffNode, rewired?: { was: Source[]; is: Source[] }): string {
	if (change === 'added') {
		return `added ${nameOf(after!)}`;
	}
	if (change === 'removed') {
		return `removed ${nameOf(before!)}`;
	}
	if (change === 'moved') {
		return `moved ${nameOf(after!)}`;
	}

	const what = nameOf(after!);
	const parts: string[] = [];
	if (before!.title !== after!.title) {
		// allow-any-unicode-next-line
		parts.push(`${before!.title} → ${after!.title}`);
	}
	for (const pin of node.pins) {
		parts.push(pin.before === undefined ? `gained ${pin.after}`
			: pin.after === undefined ? `lost ${pin.before}`
				// allow-any-unicode-next-line
				: `${pin.before} → ${pin.after}`);
	}
	if (node.noteChanged) {
		parts.push((after!.note?.text ?? '').trim() === '' ? 'comment removed' : 'comment changed');
	}
	// Nothing written on the box says this one: what changed is where a value arrives from, which is
	// drawn as a wire leaving one pin and arriving at another and has to be said as two names.
	if (rewired && (rewired.is.length || rewired.was.length)) {
		const said = saidBoth(rewired.was, rewired.is);
		parts.push(rewired.is.length && rewired.was.length
			? (said.same ? `now reads a different ${said.is}` : `reads ${said.is} instead of ${said.was}`)
			: rewired.is.length ? `now reads ${said.is}`
				: `no longer reads ${said.was}`);
	}
	return parts.length ? `${what}: ${parts.join(', ')}` : `${what}: rewired`;
}

interface Source {
	readonly name: string;
	readonly line: number;
}

/**
 * What to call the thing on the far end of a wire. A parameter arrives from the entry, and "entry
 * run" is the name of the function rather than the name of the value - so those are called by the
 * pin they leave, which is what the parameter is called.
 */
function sourceOf(union: Union, node: string, pin: string, side: 'before' | 'after'): Source {
	const found = union.nodes.find(one => one.id === node);
	const real = (side === 'before' ? found?.before : found?.after) ?? found?.after ?? found?.before;
	if (!real) {
		return { name: 'somewhere else', line: 0 };
	}
	const name = real.kind === 'entry'
		? real.outputs.find(one => one.id === pin)?.name || nameOf(real)
		: nameOf(real);
	return { name, line: real.span.startLine };
}

/**
 * The two ends of a rewiring, said so that they can be told apart.
 *
 * The case this exists for is the one that reads worst without it: a value given a new name further
 * down, so that what a pin reads before and after the change are two different statements with the
 * same name. Said plainly that comes out as "reads set price instead of set price", which is a
 * sentence about nothing. Where the names collide the line is what separates them, and where they
 * do not the line is noise and is left out.
 */
function saidBoth(was: readonly Source[], is: readonly Source[]): { was: string; is: string; same: boolean } {
	const names = (sources: readonly Source[]) => sources.map(one => one.name).join(' and ');
	const withLines = (sources: readonly Source[]) =>
		sources.map(one => (one.line ? `${one.name} on line ${one.line}` : one.name)).join(' and ');
	if (names(was) !== names(is)) {
		return { was: names(was), is: names(is), same: false };
	}
	// Two expressions of the same shape written on the same line - `a * rate` becoming `a * rate * 2`
	// leaves two `op *` on line 2 - and there is nothing left to tell them apart with. Saying "instead
	// of" twice over the same words is worse than saying plainly that it is a different one, and the
	// line is dropped with the comparison: it was only ever there to separate two things.
	if (withLines(was) === withLines(is)) {
		return { was: names(was), is: names(is), same: true };
	}
	return { was: withLines(was), is: withLines(is), same: false };
}

/**
 * The nodes that are the same node in a different place.
 *
 * Not "its execution wire changed": inserting one statement rewires the one after it, and calling
 * that a move would mark a node nobody touched. What counts is the order among the nodes that
 * survived - so the matched siblings are read out in each reading's order and the ones outside the
 * longest run common to both are the ones that actually went somewhere.
 */
function movedNodes(before: Blueprint, after: Blueprint, match: Match): Set<string> {
	const beforeParents = parentsOf(before);
	const afterParents = parentsOf(after);
	const afterOrder = new Map(after.nodes.map((node, at) => [node.id, at]));
	const moved = new Set<string>();

	const siblings = new Map<string, string[]>();
	for (const node of before.nodes) {
		if (!match.pairs.has(node.id)) {
			continue;
		}
		// A node whose enclosing statement is not the enclosing statement's counterpart has left the
		// block it was in, which is a move whatever the order inside either block says.
		const wasUnder = beforeParents.get(node.id);
		const isUnder = afterParents.get(match.pairs.get(node.id)!);
		if ((wasUnder === undefined) !== (isUnder === undefined)
			|| (wasUnder !== undefined && match.pairs.get(wasUnder) !== isUnder)) {
			moved.add(node.id);
			continue;
		}
		const under = wasUnder ?? '';
		siblings.set(under, [...(siblings.get(under) ?? []), node.id]);
	}

	for (const run of siblings.values()) {
		const kept = new Set(longestRisingRun(run.map(id => afterOrder.get(match.pairs.get(id)!) ?? 0)));
		run.forEach((id, at) => {
			if (!kept.has(at)) {
				moved.add(id);
			}
		});
	}
	return moved;
}

/**
 * The positions of the longest run that is already in order. Everything else has to have moved for
 * the two orders to differ, and taking the longest run is what keeps that set as small as it can be
 * - one statement dragged to the end of a body is one move, not "everything after it moved up".
 */
function longestRisingRun(values: readonly number[]): number[] {
	const best: number[] = [];
	const cameFrom: number[] = values.map(() => -1);
	// Patience sorting: `ends[length]` is the index of the smallest value a rising run of that length
	// can end on, which is what makes this n log n rather than n squared.
	const ends: number[] = [];
	for (let at = 0; at < values.length; at++) {
		let low = 0;
		let high = ends.length;
		while (low < high) {
			const middle = (low + high) >> 1;
			if (values[ends[middle]] < values[at]) {
				low = middle + 1;
			} else {
				high = middle;
			}
		}
		cameFrom[at] = low > 0 ? ends[low - 1] : -1;
		ends[low] = at;
	}
	for (let at = ends.length ? ends[ends.length - 1] : -1; at >= 0; at = cameFrom[at]) {
		best.unshift(at);
	}
	return best;
}

const SLIDE_LEAST_MS = 200;
const SLIDE_MOST_MS = 600;
const SLIDE_PER_BOX_MS = 2.5;

/**
 * How long the boxes should take to travel between two states, from how many of them travel.
 *
 * One fixed duration cannot serve both ends of this. Measured over 1269 real changed functions from
 * this repository's own history, the median transition moves **two** boxes and the 99th centile
 * moves 167: a length that lets two boxes be followed makes 167 of them a blur, and a length that
 * lets 167 be followed makes two of them a slow, pointless wait on every switch. So it grows with
 * what is actually moving - 224ms at the median, 587ms at the 99th centile - and stops at a length
 * beyond which nobody is watching a transition any more. Numbers in docs/MEASUREMENTS.md.
 */
export function slideMsFor(from: Layout, to: Layout): number {
	const was = new Map(from.boxes.map(box => [box.id, box]));
	let moving = 0;
	for (const box of to.boxes) {
		const before = was.get(box.id);
		if (before && (before.x !== box.x || before.y !== box.y)) {
			moving++;
		}
	}
	return Math.round(Math.min(SLIDE_MOST_MS, SLIDE_LEAST_MS + moving * SLIDE_PER_BOX_MS));
}
