/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Naming a node in a way that survives the file changing.
//
// Node ids are counted out as the function is read, so adding a statement near the top renames
// everything below it. Anything that outlives a single reading - a remembered position, a change
// waiting to be applied after the one before it - has to hold on to something steadier: what the
// node is, what it is called, and which of the ones like it it is.

import { Blueprint, BlueprintNode } from './model';

/**
 * Naming one function among the ones a file holds. The name alone is not enough: a file with five
 * classes holds five functions called `constructor`, and keyed by name they would share one set of
 * remembered positions and one answer to "which function were those changes about".
 */
export function blueprintKey(blueprints: readonly Blueprint[], blueprint: Blueprint): string {
	const alike = blueprints.filter(candidate => candidate.name === blueprint.name);
	return `${blueprint.name}:${alike.indexOf(blueprint)}`;
}

export function nodeKey(blueprint: Blueprint, node: BlueprintNode): string {
	const alike = blueprint.nodes.filter(candidate => candidate.kind === node.kind && candidate.title === node.title);
	return `${node.kind}:${node.title}:${alike.indexOf(node)}`;
}

/**
 * The node that key names in this reading of the file, if it is still there. A change whose node
 * has gone - because an earlier change removed it, or because someone edited the text meanwhile -
 * finds nothing here, which is the answer rather than a problem.
 */
export function findByKey(blueprint: Blueprint, key: string): BlueprintNode | undefined {
	return blueprint.nodes.find(node => nodeKey(blueprint, node) === key);
}

export interface Point {
	readonly x: number;
	readonly y: number;
}

/**
 * Bumped whenever the arrangement changes shape. A position is only meaningful next to the ones
 * that were laid out around it: kept across a change to the layout, a handful of remembered nodes
 * sit where an older arrangement put them while everything else is somewhere new, and the drawing
 * opens with boxes on top of each other and no wire visible between them.
 */
export const PLACES_VERSION = 3;

/** What was remembered, if it was remembered by this arrangement. Anything else is not read. */
export function placesFrom(stored: unknown): Record<string, Point> {
	if (typeof stored !== 'object' || stored === null) {
		return {};
	}
	const record = stored as { version?: unknown; places?: unknown };
	if (record.version !== PLACES_VERSION || typeof record.places !== 'object' || record.places === null) {
		return {};
	}
	const places: Record<string, Point> = {};
	for (const [key, value] of Object.entries(record.places as Record<string, unknown>)) {
		const point = value as { x?: unknown; y?: unknown };
		if (Number.isFinite(point?.x) && Number.isFinite(point?.y)) {
			places[key] = { x: point.x as number, y: point.y as number };
		}
	}
	return places;
}
