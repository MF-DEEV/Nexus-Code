/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What a name means at a point in a function.
//
// The graph already knows. Every name a function introduces leaves as a named data output pin: a
// parameter on the entry node, a `const` on the node that sets it, the result of a call, the
// element of a loop, the error a catch receives. So "what could this pin read instead" is a
// question the drawing can answer on its own, without a type checker behind it - which is what
// makes the palette able to offer real names rather than a placeholder nobody declared.
//
// Two questions are asked of this, and they are the same walk in opposite directions: what is in
// scope by a point, and what is introduced after it. They share one answer here so they cannot
// drift into disagreeing about what a name is.

import { Blueprint, BlueprintNode, isValueNode } from './model';

export interface AvailableName {
	readonly name: string;
	/** Where it comes from, shown beside it so two names of the same shape can be told apart. */
	readonly from: string;
}

/** The names a node hands out. Anything with a name on a data output pin introduces that name. */
export function namesFrom(node: BlueprintNode): AvailableName[] {
	return node.outputs
		.filter(pin => pin.kind === 'data' && pin.name)
		.map(pin => ({ name: pin.name, from: whereFrom(node, pin.id) }));
}

function whereFrom(node: BlueprintNode, pinId: string): string {
	if (node.kind === 'entry') {
		return 'parameter';
	}
	// These two are the names that appear with no declaration written anywhere a reader can see, so
	// saying only the line would point at a `for` or a `catch` and leave them to work out which.
	if (node.kind === 'loop' && pinId === 'element') {
		return `loop element, line ${node.span.startLine}`;
	}
	if (node.kind === 'try' && pinId === 'error') {
		return `caught error, line ${node.span.startLine}`;
	}
	return `line ${node.span.startLine}`;
}

/**
 * What a pin at this offset could read: every name handed out before it, plus what the file itself
 * declares. Only what is already there - a name introduced further down parses perfectly well here
 * and then throws the moment the line runs, which is the break the parser cannot see.
 */
export function namesInScopeAt(blueprint: Blueprint, before: number): AvailableName[] {
	const seen = new Set<string>();
	const found: AvailableName[] = [];
	for (const node of blueprint.nodes) {
		if (node.kind !== 'entry' && node.span.start >= before) {
			continue;
		}
		for (const available of namesFrom(node)) {
			if (!seen.has(available.name)) {
				seen.add(available.name);
				found.push(available);
			}
		}
	}
	for (const name of blueprint.fileNames) {
		if (!seen.has(name)) {
			seen.add(name);
			found.push({ name, from: 'from this file' });
		}
	}
	return found;
}

/** The first name in this text that nothing hands out until after this point, if there is one. */
export function nameIntroducedAfter(blueprint: Blueprint, text: string, before: number): string | undefined {
	const mentioned = new Set(text.match(/[A-Za-z_$][\w$]*/g) ?? []);
	for (const node of blueprint.nodes) {
		if (node.kind === 'entry' || node.span.start < before) {
			continue;
		}
		for (const available of namesFrom(node)) {
			if (mentioned.has(available.name)) {
				return available.name;
			}
		}
	}
	return undefined;
}

/**
 * The statement a worked-out value is written inside: the smallest step whose span covers it. What
 * a value node belongs to, for everything that has to talk about the line rather than the value -
 * where a name for it would go, and which names were already in scope by the time it was read.
 */
export function enclosingStatement(blueprint: Blueprint, node: BlueprintNode): BlueprintNode | undefined {
	return blueprint.nodes
		.filter(candidate => candidate.kind !== 'entry' && !isValueNode(candidate)
			&& candidate.span.start <= node.span.start && node.span.end <= candidate.span.end)
		.sort((left, right) => (left.span.end - left.span.start) - (right.span.end - right.span.start))[0];
}
