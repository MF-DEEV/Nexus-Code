/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What a node drags along with it.
//
// The drawing is a dependency graph, so the thing worth feeling while you move a box is what that
// box is attached to. A node's neighbours follow it, their neighbours follow less, and past that
// nothing moves: pulling the whole drawing along would be a pan, which the canvas already has.
//
// This lives here rather than in the webview for the same reason find and arrange do on the
// Blueprint canvas - it is a rule about the graph, and a rule that exists in two places is two
// rules. The webview asks for the weights when a drag starts and animates them itself, because a
// spring has to be integrated every frame and no round trip survives that.

/** Enough of an edge to walk. Direction is ignored: what you drag pulls what it touches. */
export interface PullEdge {
	readonly source: string;
	readonly target: string;
}

/**
 * How much of the drag each ring follows, by distance from the node being dragged. Chosen so the
 * first ring reads as attached and the third as barely disturbed; a flat falloff makes the whole
 * neighbourhood move as one block, which reads as a pan rather than as a pull.
 */
export const PULL_FALLOFF: readonly number[] = [0.55, 0.24, 0.09];

/**
 * How much each node follows a node being dragged, by id. The dragged node itself is not in the
 * result - it follows the pointer, not a spring - and neither is anything further away than the
 * falloff describes.
 */
export function pullWeights(edges: readonly PullEdge[], draggedId: string, falloff: readonly number[] = PULL_FALLOFF): Record<string, number> {
	const neighbours = new Map<string, string[]>();
	const link = (from: string, to: string): void => {
		const known = neighbours.get(from);
		if (known) {
			known.push(to);
		} else {
			neighbours.set(from, [to]);
		}
	};
	for (const edge of edges) {
		// A self-edge would make a node pull itself, which is a node that never settles.
		if (edge.source !== edge.target) {
			link(edge.source, edge.target);
			link(edge.target, edge.source);
		}
	}

	const weights: Record<string, number> = {};
	const seen = new Set<string>([draggedId]);
	let ring = [draggedId];
	for (let depth = 0; depth < falloff.length && ring.length > 0; depth++) {
		const next: string[] = [];
		for (const id of ring) {
			for (const neighbour of neighbours.get(id) ?? []) {
				if (!seen.has(neighbour)) {
					seen.add(neighbour);
					weights[neighbour] = falloff[depth];
					next.push(neighbour);
				}
			}
		}
		ring = next;
	}
	return weights;
}
