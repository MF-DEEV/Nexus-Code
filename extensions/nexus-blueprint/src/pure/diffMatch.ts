/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Deciding which node of one reading is which node of the other.
//
// Everything downstream rests on this. A node matched wrongly is drawn as one thing gone and
// another arrived, which is the reading a person is least able to argue with and most likely to
// believe.
//
// Three passes, in this order, after GumTree's shape: an exact pass that only takes what cannot be
// mistaken, then the product's own structural key, then similarity for whatever is left. Each pass
// is here because the one before it is wrong about something specific:
//
//   1. Unique signature - everything written on the box. Immune to reordering and to renumbering.
//   2. `nodeKey` (kind:title:ordinal) - the key the rest of the product already speaks: remembered
//      positions are kept under it and `changes.ts` pins waiting changes to it. A diff with its own
//      private notion of "the same node" would disagree with the drawing it is shown on.
//   3. Similarity - what catches a node whose *title* changed. `a * b` becoming `a + b` is one
//      change to one node, and both passes above call it a removal and an addition, because the
//      title is in the signature and it is in the key. That is the commonest thing the model
//      proposes, so without this pass the feature is worst exactly where it should be best.

import { Blueprint, BlueprintNode, isValueNode } from './model';

export interface Match {
	/** Node id in the before reading to node id in the after reading. */
	readonly pairs: ReadonlyMap<string, string>;
	readonly back: ReadonlyMap<string, string>;
	/** How many pairs each pass found. For the measurement, not for the drawing. */
	readonly byPass: readonly [number, number, number];
}

/**
 * How alike two nodes have to be before they are called one node changed rather than one removed
 * and another added.
 *
 * GumTree takes a pair whose common descendants are at least half, and the same number turns out to
 * be the knee here too - which is worth saying, because a value taken from a paper and a value that
 * survives a measurement are different things. Swept over 1269 real changed functions from this
 * repository's own history (`npm run eval-blueprint-diff`), counting pairs held together by nothing
 * but the shape of their pins - no shared part of a name, not even the same enclosing statement:
 *
 *   0.4   4037 pairs   138 held on pins alone
 *   0.5   3740 pairs     8
 *   0.6   3463 pairs     5
 *
 * The step from 0.4 to 0.5 throws away 94% of the doubtful pairs for 7% of the good ones; the step
 * after it buys three and costs another 277. Numbers in docs/MEASUREMENTS.md.
 */
export const SIMILAR_ENOUGH = 0.5;

/**
 * How many pairs the similarity pass may weigh.
 *
 * It is a double loop over what the first two passes left, run twice, and each pair costs a text
 * comparison and two set overlaps. Measured on this machine with every title changed, so that
 * nothing matches earlier and the whole function falls through to it: 400 nodes took 0.4s, 800 took
 * 1.7s and 1200 took 4.3s - and this runs on the extension host, so that is the window frozen.
 *
 * A function of 800 nodes is one the layout draws several thousand pixels wide, and a reader is not
 * following a difference across it box by box. So the pass gives up rather than the window: what it
 * would have matched is reported as an addition and a removal, which is what the two passes before
 * it already said and is honest rather than wrong.
 *
 * The number is the worst case and not the usual one. Ordinarily the two passes before this have
 * taken nearly everything and what is left is a handful; it takes a change that alters every title
 * in a function to reach anything like this many. 160 000 pairs is about 0.4s in that worst case and
 * covers a function of 400 nodes where nothing at all matched - which is where the measurement of
 * this feature already stops counting, because a drawing that size is not one anybody reads a
 * difference off. Past it the answer is a fifth of a second instead of nearly two.
 */
const MOST_PAIRS_WEIGHED = 160000;

const WEIGHT_NEIGHBOURS = 0.4;
const WEIGHT_PINS = 0.25;
const WEIGHT_TITLE = 0.25;
const WEIGHT_PARENT = 0.1;

/**
 * The statement each node is written inside.
 *
 * Statements nest by span, read off with one stack exactly as the layout does - a statement inside
 * a branch is written within the branch's own span, and the nodes arrive in source order. A worked
 * out value is not a step and has no place in that order: it belongs to whatever reads it, which
 * the wires say and the spans do not.
 */
export function parentsOf(blueprint: Blueprint): Map<string, string | undefined> {
	const parents = new Map<string, string | undefined>();
	const open: BlueprintNode[] = [];

	for (const node of blueprint.nodes) {
		if (isValueNode(node) || node.kind === 'entry') {
			continue;
		}
		while (open.length) {
			const top = open[open.length - 1];
			if (top.span.start <= node.span.start && node.span.end <= top.span.end) {
				break;
			}
			open.pop();
		}
		parents.set(node.id, open.length ? open[open.length - 1].id : undefined);
		open.push(node);
	}

	// A value node hangs off the pin that reads it. It has exactly one reader - it stands for one
	// expression written in one place - so there is never a choice to make here.
	const byId = new Map(blueprint.nodes.map(node => [node.id, node]));
	for (const wire of blueprint.wires) {
		const from = byId.get(wire.from.node);
		if (wire.kind === 'data' && from && isValueNode(from)) {
			parents.set(from.id, wire.to.node);
		}
	}

	for (const node of blueprint.nodes) {
		if (!parents.has(node.id)) {
			parents.set(node.id, undefined);
		}
	}
	return parents;
}

/**
 * Every node's structural key in one pass. `nodeKey` answers for one node by scanning the whole
 * function, which is fine where a caller wants one and quadratic where it wants all of them. A test
 * holds this against `nodeKey` node for node, so the two cannot drift apart.
 */
export function keysOf(blueprint: Blueprint): Map<string, string> {
	const seen = new Map<string, number>();
	const keys = new Map<string, string>();
	for (const node of blueprint.nodes) {
		const family = `${node.kind}:${node.title}`;
		const at = seen.get(family) ?? 0;
		seen.set(family, at + 1);
		keys.set(node.id, `${family}:${at}`);
	}
	return keys;
}

/**
 * Everything written on the box, which is everything a reader could use to recognise it.
 *
 * Joined on a character no source file can hold, so no title ending in a separator can be mistaken
 * for a different node whose next field begins with one.
 */
function signatureOf(node: BlueprintNode): string {
	const pins = [...node.inputs, ...node.outputs]
		.map(pin => [pin.kind, pin.id, pin.name, pin.role ?? '', pin.text ?? '', pin.literal ? 1 : 0].join('\u0001'));
	return [node.kind, node.title, pins.join('\u0002'), node.note?.text ?? '', node.text ?? ''].join('\u0003');
}

/** The ids a node is joined to, whichever way the wire runs and whichever kind it is. */
function neighboursOf(blueprint: Blueprint): Map<string, Set<string>> {
	const near = new Map<string, Set<string>>();
	const add = (from: string, to: string) => {
		const set = near.get(from) ?? new Set<string>();
		set.add(to);
		near.set(from, set);
	};
	for (const wire of blueprint.wires) {
		add(wire.from.node, wire.to.node);
		add(wire.to.node, wire.from.node);
	}
	return near;
}

/**
 * How alike two pieces of text are, by the character pairs they share. Whole-string equality is
 * useless here - this pass exists for titles that are *not* equal - and an operator is one character
 * long, which has no pairs at all, so those fall back to equality and lean on the other three
 * measures instead.
 */
export function textLikeness(left: string, right: string): number {
	if (left === right) {
		return 1;
	}
	if (left.length < 2 || right.length < 2) {
		return 0;
	}
	const pairsOf = (text: string) => {
		const out: string[] = [];
		for (let at = 0; at < text.length - 1; at++) {
			out.push(text.slice(at, at + 2));
		}
		return out;
	};
	const mine = pairsOf(left);
	const theirs = pairsOf(right);
	const spare = new Map<string, number>();
	for (const pair of mine) {
		spare.set(pair, (spare.get(pair) ?? 0) + 1);
	}
	let shared = 0;
	for (const pair of theirs) {
		const have = spare.get(pair) ?? 0;
		if (have > 0) {
			spare.set(pair, have - 1);
			shared++;
		}
	}
	return (2 * shared) / (mine.length + theirs.length);
}

function pinLabels(node: BlueprintNode): Set<string> {
	return new Set([...node.inputs, ...node.outputs].map(pin => `${pin.kind}/${pin.id}/${pin.name}`));
}

function overlap(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
	if (left.size === 0 && right.size === 0) {
		return 1;
	}
	let shared = 0;
	for (const each of left) {
		if (right.has(each)) {
			shared++;
		}
	}
	return shared / Math.max(left.size, right.size);
}

interface Side {
	readonly blueprint: Blueprint;
	readonly parents: Map<string, string | undefined>;
	readonly near: Map<string, Set<string>>;
	readonly index: Map<string, number>;
}

function sideOf(blueprint: Blueprint): Side {
	return {
		blueprint,
		parents: parentsOf(blueprint),
		near: neighboursOf(blueprint),
		index: new Map(blueprint.nodes.map((node, at) => [node.id, at])),
	};
}

export function matchNodes(before: Blueprint, after: Blueprint, threshold = SIMILAR_ENOUGH): Match {
	const left = sideOf(before);
	const right = sideOf(after);
	const pairs = new Map<string, string>();
	const back = new Map<string, string>();
	const byPass: [number, number, number] = [0, 0, 0];

	const take = (beforeId: string, afterId: string, pass: 0 | 1 | 2) => {
		pairs.set(beforeId, afterId);
		back.set(afterId, beforeId);
		byPass[pass]++;
	};

	// The entry is the one node that is always the same node: there is exactly one per function and
	// it is where execution starts. Matching it by anything else would be pretending not to know.
	const entryBefore = before.nodes.find(node => node.kind === 'entry');
	const entryAfter = after.nodes.find(node => node.kind === 'entry');
	if (entryBefore && entryAfter) {
		take(entryBefore.id, entryAfter.id, 0);
	}

	// Pass 1. Only signatures that stand alone on both sides: two identical statements say nothing
	// about which is which, and guessing there is how a node nobody touched ends up marked changed.
	const signed = (blueprint: Blueprint) => {
		const buckets = new Map<string, BlueprintNode[]>();
		for (const node of blueprint.nodes) {
			const signature = signatureOf(node);
			buckets.set(signature, [...(buckets.get(signature) ?? []), node]);
		}
		return buckets;
	};
	const signedAfter = signed(after);
	for (const [signature, mine] of signed(before)) {
		const theirs = signedAfter.get(signature);
		if (mine.length === 1 && theirs?.length === 1 && !pairs.has(mine[0].id) && !back.has(theirs[0].id)) {
			take(mine[0].id, theirs[0].id, 0);
		}
	}

	// Pass 2. The structural key, but only where the family it counts within is the same size on
	// both sides. The ordinal is a position among the nodes alike to this one, so inserting one
	// renumbers every later member of its family: where a family of one becomes a family of two,
	// `call:log:0` on the left is a different statement from `call:log:0` on the right, and taking
	// the key at its word there mismatches a node nobody has touched.
	const families = (blueprint: Blueprint, matched: ReadonlyMap<string, string>) => {
		const found = new Map<string, string[]>();
		for (const node of blueprint.nodes) {
			if (matched.has(node.id)) {
				continue;
			}
			const name = `${node.kind}:${node.title}`;
			found.set(name, [...(found.get(name) ?? []), node.id]);
		}
		return found;
	};
	const familyAfter = families(after, back);
	for (const [name, mine] of families(before, pairs)) {
		const theirs = familyAfter.get(name);
		if (!theirs || theirs.length !== mine.length) {
			continue;
		}
		for (let at = 0; at < mine.length; at++) {
			take(mine[at], theirs[at], 1);
		}
	}

	// Pass 3. What is left is scored against what is left, and the best pairs above the threshold
	// are taken. Twice: first among nodes whose enclosing statements already match, because a
	// candidate from inside the right branch beats an equally-scoring one from anywhere else, and
	// then over everything, for a statement that moved out of the block it was in.
	for (const constrained of [true, false]) {
		const mine = before.nodes.filter(node => !pairs.has(node.id));
		const theirs = after.nodes.filter(node => !back.has(node.id));
		if (!mine.length || !theirs.length || mine.length * theirs.length > MOST_PAIRS_WEIGHED) {
			break;
		}

		const scored: { before: string; after: string; score: number; drift: number }[] = [];
		for (const one of mine) {
			for (const other of theirs) {
				if (one.kind !== other.kind || isValueNode(one) !== isValueNode(other)) {
					continue;
				}
				const sameParent = parentsMatch(left, right, pairs, one.id, other.id);
				if (constrained && !sameParent) {
					continue;
				}
				const score = WEIGHT_NEIGHBOURS * neighbourLikeness(left, right, pairs, one.id, other.id)
					+ WEIGHT_PINS * overlap(pinLabels(one), pinLabels(other))
					+ WEIGHT_TITLE * textLikeness(one.title, other.title)
					+ WEIGHT_PARENT * (sameParent ? 1 : 0);
				if (score >= threshold) {
					scored.push({
						before: one.id,
						after: other.id,
						score,
						drift: Math.abs((left.index.get(one.id) ?? 0) - (right.index.get(other.id) ?? 0)),
					});
				}
			}
		}

		// Sorted to a total order, so the same two readings always give the same answer. Score first,
		// then the pair that has drifted least through the function, then the ids - compared plainly
		// rather than by `localeCompare`, which reads a collation the reader's machine chose. There is
		// no meaning in that last comparison and that is the point: it only has to be the same twice.
		const byId = (one: string, other: string) => (one < other ? -1 : one > other ? 1 : 0);
		scored.sort((one, other) => other.score - one.score
			|| one.drift - other.drift
			|| byId(one.before, other.before)
			|| byId(one.after, other.after));
		for (const pair of scored) {
			if (!pairs.has(pair.before) && !back.has(pair.after)) {
				take(pair.before, pair.after, 2);
			}
		}
	}

	return { pairs, back, byPass };
}

function parentsMatch(left: Side, right: Side, pairs: ReadonlyMap<string, string>, one: string, other: string): boolean {
	const mine = left.parents.get(one);
	const theirs = right.parents.get(other);
	if (mine === undefined && theirs === undefined) {
		return true;
	}
	return mine !== undefined && theirs !== undefined && pairs.get(mine) === theirs;
}

/**
 * The share of one node's neighbours that are the other node's neighbours, judged through the pairs
 * already taken. This is what carries a node whose title changed: `a * b` turning into `a + b`
 * keeps both operands and keeps whatever reads it, and all three of those are matched by the time
 * this runs.
 */
function neighbourLikeness(left: Side, right: Side, pairs: ReadonlyMap<string, string>, one: string, other: string): number {
	const mine = left.near.get(one) ?? new Set<string>();
	const theirs = right.near.get(other) ?? new Set<string>();
	if (mine.size === 0 && theirs.size === 0) {
		return 1;
	}
	let shared = 0;
	for (const near of mine) {
		const paired = pairs.get(near);
		if (paired && theirs.has(paired)) {
			shared++;
		}
	}
	return shared / Math.max(mine.size, theirs.size);
}
