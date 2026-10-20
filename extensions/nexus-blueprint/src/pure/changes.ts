/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Turning what a caller asks for into what the planner does, and back into a verdict it can read.
//
// This is the whole of the reasoning behind the public API and none of the plumbing: it reaches the
// file only through the text it is handed. Kept apart from blueprintApi so it can be tested, which
// matters most for the part that is not obvious - holding every node a change names across the
// changes applied before it.

import { BlueprintChangeDto, BlueprintDto, BlueprintNodeDto, ChangeVerdictDto } from '../api/nexusBlueprint';
import { blueprintKey, findByKey, nodeKey } from './identity';
import { Blueprint, BlueprintNode, isValueNode } from './model';
import { applyEdits, BlueprintEdit, planEdit } from './toEdits';

/**
 * The function a caller means. Keys are what `read` hands out and what everything since should be
 * saying; a bare name is still understood, and where a file holds several of that name it can only
 * mean the first, which is what it meant before keys existed.
 */
export function lookUp(blueprints: readonly Blueprint[], fn: string): Blueprint | undefined {
	return blueprints.find(candidate => blueprintKey(blueprints, candidate) === fn)
		?? blueprints.find(candidate => candidate.name === fn);
}

export function toDto(blueprint: Blueprint, blueprints: readonly Blueprint[]): BlueprintDto {
	return {
		name: blueprint.name,
		key: blueprintKey(blueprints, blueprint),
		startLine: blueprint.span.startLine,
		endLine: blueprint.span.endLine,
		coverage: blueprint.coverage,
		nodes: blueprint.nodes.map((node): BlueprintNodeDto => ({
			id: node.id,
			kind: node.kind,
			title: node.title,
			startLine: node.span.startLine,
			endLine: node.span.endLine,
			value: isValueNode(node),
			note: node.note?.text,
			// Only a branch has one, and only a branch that has none can be given one. Left out, a
			// caller asking for an else is guessing: the node draws both execution pins either way.
			hasElse: node.kind === 'branch' ? !!node.elseSpan : undefined,
			values: node.inputs
				.filter(pin => pin.kind === 'data' && pin.span && typeof pin.text === 'string')
				.map(pin => ({ pin: pin.id, name: pin.name, text: pin.text! })),
			produces: node.outputs.filter(pin => pin.kind === 'data' && pin.name).map(pin => pin.name),
		})),
	};
}

export function toEdit(change: BlueprintChangeDto): BlueprintEdit {
	switch (change.op) {
		case 'setValue':
			return { op: 'setPin', node: change.node, pin: change.pin, text: change.text };
		case 'insertAfter':
			return { op: 'insertAfter', node: change.node, text: change.text };
		case 'remove':
			return { op: 'remove', node: change.node };
		case 'replace':
			return { op: 'replace', node: change.node, text: change.text };
		case 'move':
			return { op: 'move', node: change.node, after: change.after };
		case 'setNote':
			return { op: 'setNote', node: change.node, text: change.text };
		case 'addElse':
			return { op: 'addElse', node: change.node };
		case 'wrap':
			return { op: 'wrap', nodes: change.nodes, kind: change.kind };
	}
}

export function judge(blueprint: Blueprint, text: string, change: BlueprintChangeDto): ChangeVerdictDto {
	return carryOut(blueprint, text, change).verdict;
}

/**
 * What one change would do, and the text it would leave behind.
 *
 * `judge` wants only the verdict and a simulation wants both, and they must be the same piece of
 * work: a second, simpler version of this is how a drawing shown before saying yes stops being the
 * file produced after saying it.
 */
export function carryOut(blueprint: Blueprint, text: string, change: BlueprintChangeDto): { verdict: ChangeVerdictDto; text?: string } {
	const plan = planEdit(blueprint, text, toEdit(change));
	if (!plan.ok) {
		return { verdict: refuse(change, plan.reason) };
	}
	const applied = applyEdits(text, plan.edits);
	if (!applied.ok) {
		return { verdict: refuse(change, applied.reason) };
	}
	// A wrap replaces a whole region, and its edit starts at the line of the first statement going
	// inside. Nothing before that offset moves, so the same offset in the result is the header the
	// wrap wrote - which makes the pair read as the statement gaining a block above it.
	const first = plan.edits[0];
	const at = first?.start ?? 0;
	// A statement added on a line of its own begins after the line break it writes; read at the
	// offset itself, both halves were the line it was added after and the review said nothing.
	const opening = first && first.start === first.end ? /^(\r?\n)/.exec(first.newText) : null;
	if (opening) {
		return {
			verdict: { change, accepted: true, after: lineAt(applied.text, at + opening[1].length) },
			text: applied.text,
		};
	}
	return {
		verdict: { change, accepted: true, before: lineAt(text, at), after: lineAt(applied.text, at) },
		text: applied.text,
	};
}

export function refuse(change: BlueprintChangeDto, reason: string): ChangeVerdictDto {
	return { change, accepted: false, reason };
}

/** The line an offset falls on, trimmed, so a verdict can show what changes without the indent. */
function lineAt(text: string, offset: number): string {
	const start = text.lastIndexOf('\n', Math.max(0, offset - 1)) + 1;
	const end = text.indexOf('\n', start);
	return text.slice(start, end < 0 ? text.length : end).trim();
}

/**
 * Every node a change names, held by something that outlives the change before it. A wrap names a
 * set rather than one, and all of them have to survive: wrapping what is left of a run after an
 * earlier change took part of it is not the change that was asked for.
 */
export function keysOf(blueprint: Blueprint, change: BlueprintChangeDto): ChangeKeys {
	const key = (id: string) => {
		const node = blueprint.nodes.find(candidate => candidate.id === id);
		return node ? nodeKey(blueprint, node) : undefined;
	};
	if (change.op === 'wrap') {
		return { nodes: change.nodes.map(key) };
	}
	return { node: key(change.node), after: change.op === 'move' ? key(change.after) : undefined };
}

export interface ChangeKeys {
	readonly node?: string;
	readonly after?: string;
	readonly nodes?: readonly (string | undefined)[];
}

export function rebind(blueprint: Blueprint, change: BlueprintChangeDto, keys: ChangeKeys): BlueprintChangeDto | undefined {
	if (change.op === 'wrap') {
		const found = (keys.nodes ?? []).map(key => (key ? findByKey(blueprint, key) : undefined));
		const still = found.filter((node): node is BlueprintNode => !!node);
		return still.length === found.length && still.length > 0
			? { ...change, nodes: still.map(node => node.id) }
			: undefined;
	}
	const node = keys.node && findByKey(blueprint, keys.node);
	if (!node) {
		return undefined;
	}
	if (change.op !== 'move') {
		return { ...change, node: node.id };
	}
	const after = keys.after && findByKey(blueprint, keys.after);
	return after ? { ...change, node: node.id, after: after.id } : undefined;
}
