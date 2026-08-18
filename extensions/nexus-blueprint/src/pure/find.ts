/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Looking for something in a drawing.
//
// A graph editor without a search is only usable while the whole function fits on the screen, and
// the widest of the 300 functions measured here draws 9268px across. So: type a word, get the
// statements that mention it, jump to one.
//
// A node is searched by everything a reader can see written on it - its title, the names of its
// pins, the values written into them, its comment, and the source of a code node - because those
// are the words they will type. Every term has to appear somewhere on the node, so a second word
// narrows the answer rather than widening it.

import { Blueprint, BlueprintNode, isValueNode } from './model';

/** Which part of a node a term was found in. Shown beside the hit so a match is never a mystery. */
export type HitPart = 'title' | 'pin' | 'value' | 'comment' | 'code';

export interface Hit {
	readonly node: string;
	readonly title: string;
	readonly kind: string;
	/** The line the statement starts on, which is how a reader locates it in the text. */
	readonly line: number;
	readonly part: HitPart;
	/** The text the term was found in, cut down to something that fits a row. */
	readonly text: string;
}

const SNIPPET = 60;

/** Everything written on a node that a reader could go looking for, most telling part first. */
function parts(node: BlueprintNode, wired: ReadonlySet<string>): { part: HitPart; text: string }[] {
	const found: { part: HitPart; text: string }[] = [{ part: 'title', text: node.title }];
	if (node.note) {
		found.push({ part: 'comment', text: node.note.text });
	}
	for (const pin of [...node.inputs, ...node.outputs]) {
		// The expression comes first because the label is only an abbreviation of it: searching the
		// label alone would miss whatever is past the cut, which is exactly where a distinguishing
		// word tends to be, and reporting the label would show the reader less than they asked for.
		//
		// Unless it is worked out by nodes of its own, in which case those nodes are where it is
		// written on the canvas and this pin only names what it is for. Searching it here as well
		// reports one expression once per level it nests, and points the reader at a pin that does
		// not say what they searched for.
		if (pin.text && !wired.has(`${node.id}:${pin.id}`)) {
			found.push({ part: 'value', text: pin.text });
		}
		if (pin.name && pin.name !== pin.text) {
			found.push({ part: 'pin', text: pin.name });
		}
	}
	if (node.kind === 'code' && node.text) {
		found.push({ part: 'code', text: node.text });
	}
	return found;
}

/** The line of a snippet the term is actually on, so a hit in a long value shows the term. */
function snippet(text: string, term: string): string {
	const lines = text.split('\n');
	const line = lines.find(one => one.toLowerCase().includes(term)) ?? lines[0] ?? '';
	const trimmed = line.trim();
	return trimmed.length > SNIPPET ? `${trimmed.slice(0, SNIPPET - 1)}…` : trimmed;
}

/**
 * The statements that mention every word of the query, in the order they are written. A blank
 * query finds nothing rather than everything: an empty box has not asked a question yet.
 */
export function findInBlueprint(blueprint: Blueprint, query: string): Hit[] {
	const terms = query.toLowerCase().split(/\s+/).filter(term => term.length > 0);
	if (terms.length === 0) {
		return [];
	}

	const byId = new Map(blueprint.nodes.map(node => [node.id, node]));
	const values = new Set(blueprint.nodes.filter(isValueNode).map(node => node.id));
	const wired = new Set(blueprint.wires
		.filter(wire => wire.kind === 'data' && values.has(wire.from.node))
		.map(wire => `${wire.to.node}:${wire.to.pin}`));
	const feeders = new Map<string, string[]>();
	for (const wire of blueprint.wires) {
		if (wire.kind === 'data' && values.has(wire.from.node)) {
			feeders.set(wire.to.node, [...(feeders.get(wire.to.node) ?? []), wire.from.node]);
		}
	}

	/**
	 * What is written on a node and on everything worked out to feed it. `out.write(total)` is one
	 * statement to whoever is looking for it, however many nodes it now draws as, so searching the
	 * node alone would answer nothing to a query naming the call and one of its arguments.
	 */
	const reach = (node: BlueprintNode): { part: HitPart; text: string }[] => {
		const collected = parts(node, wired);
		const queue = [...(feeders.get(node.id) ?? [])];
		const seen = new Set(queue);
		while (queue.length) {
			const feeder = byId.get(queue.shift()!);
			if (!feeder) {
				continue;
			}
			// Written on a node this one reads from, not on this one. Reported as a value either
			// way: a row saying the title of `write` is `formatTotal` names the wrong node.
			collected.push(...parts(feeder, wired).map(one => ({ part: 'value' as HitPart, text: one.text })));
			for (const next of feeders.get(feeder.id) ?? []) {
				if (!seen.has(next)) {
					seen.add(next);
					queue.push(next);
				}
			}
		}
		return collected;
	};

	const hits: Hit[] = [];
	for (const node of blueprint.nodes) {
		const searchable = reach(node);
		const whole = searchable.map(one => one.text).join('\n').toLowerCase();
		if (!terms.every(term => whole.includes(term))) {
			continue;
		}
		// The hit is reported against the first term, in the most telling place that holds it: a
		// word in the title says more about why this node came back than the same word buried in a
		// value, and the title is what the row is going to be read as.
		const best = searchable.find(one => one.text.toLowerCase().includes(terms[0])) ?? searchable[0];
		hits.push({
			node: node.id,
			title: node.title,
			kind: node.kind,
			line: node.span.startLine,
			part: best.part,
			text: snippet(best.text, terms[0]),
		});
	}
	return hits;
}
