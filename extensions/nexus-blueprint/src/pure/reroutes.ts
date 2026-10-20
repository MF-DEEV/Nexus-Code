/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The points a wire is pulled through: Unreal's reroute nodes.
//
// A reroute is a knot on a wire that the reader puts there to route it round a box, and the code has
// no word for it - the value goes from one place to the other whatever path it is drawn along. So it
// is view state, kept beside the remembered node positions and keyed the same way: by what the two
// ends are rather than by the ids of this reading, which an edit renumbers.

import { nodeKey, PLACES_VERSION, Point } from './identity';
import { Blueprint, Wire } from './model';

/** No wire is worth more knots than this; past it a stored value is noise, not a route. */
export const MAX_REROUTES = 32;

/** What one wire is, said by its two ends. */
export function wireKey(blueprint: Blueprint, wire: Wire): string | undefined {
	const from = blueprint.nodes.find(node => node.id === wire.from.node);
	const to = blueprint.nodes.find(node => node.id === wire.to.node);
	return from && to ? `${nodeKey(blueprint, from)}#${wire.from.pin}>${nodeKey(blueprint, to)}#${wire.to.pin}` : undefined;
}

/** A list of points read back from anywhere, or nothing when it is not one. */
export function pointsFrom(raw: unknown): Point[] | undefined {
	if (!Array.isArray(raw) || raw.length > MAX_REROUTES) {
		return undefined;
	}
	const points: Point[] = [];
	for (const value of raw) {
		const point = value as { x?: unknown; y?: unknown };
		if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) {
			return undefined;
		}
		points.push({ x: point.x as number, y: point.y as number });
	}
	return points;
}

/**
 * The stored routes, by wire key. Stamped with the layout's version for the reason positions are: a
 * knot only means something beside the boxes laid out around it, and a new layout moves the boxes.
 */
export function reroutesFrom(stored: unknown): Record<string, Point[]> {
	if (typeof stored !== 'object' || stored === null) {
		return {};
	}
	const record = stored as { version?: unknown; wires?: unknown };
	if (record.version !== PLACES_VERSION || typeof record.wires !== 'object' || record.wires === null) {
		return {};
	}
	const routes: Record<string, Point[]> = {};
	for (const [key, value] of Object.entries(record.wires as Record<string, unknown>)) {
		const points = pointsFrom(value);
		if (points && points.length) {
			routes[key] = points;
		}
	}
	return routes;
}

/** The routes of this reading, by the index of the wire they belong to. */
export function reroutesFor(blueprint: Blueprint, routes: Record<string, Point[]>): Record<string, Point[]> {
	const drawn: Record<string, Point[]> = {};
	blueprint.wires.forEach((wire, index) => {
		const key = wireKey(blueprint, wire);
		if (key && routes[key]) {
			drawn[String(index)] = routes[key];
		}
	});
	return drawn;
}

/**
 * The stored routes with one wire's replaced, or dropped when it is given no points. Routes of wires
 * no longer in this function are dropped too, so the store does not grow with every wire there was.
 */
export function withRoute(blueprint: Blueprint, routes: Record<string, Point[]>, wireIndex: number, points: readonly Point[]): Record<string, Point[]> {
	const wire = blueprint.wires[wireIndex];
	const key = wire && wireKey(blueprint, wire);
	const live = new Set(blueprint.wires.map(each => wireKey(blueprint, each)));
	const next: Record<string, Point[]> = {};
	for (const [existing, value] of Object.entries(routes)) {
		if (live.has(existing) && existing !== key) {
			next[existing] = value;
		}
	}
	if (key && points.length) {
		next[key] = points.slice(0, MAX_REROUTES).map(point => ({ x: point.x, y: point.y }));
	}
	return next;
}
