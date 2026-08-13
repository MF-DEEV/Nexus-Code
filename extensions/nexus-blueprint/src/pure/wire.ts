/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The shape of a wire.
//
// A Blueprint wire is a cubic spline that leaves its pin horizontally and arrives horizontally,
// with the pull of the curve growing with the distance it has to cover and growing harder still
// when it has to double back on itself. The numbers below are the graph editor's own defaults:
// the tangent is taken from the clamped delta, weighted once forwards and more than twice
// backwards, which is what gives a wire running right to left its wide loop instead of a kink.

export interface Point {
	readonly x: number;
	readonly y: number;
}

const FORWARD_HORIZONTAL_RANGE = 1000;
const FORWARD_VERTICAL_RANGE = 1000;
const FORWARD_FROM_HORIZONTAL = 1.0;
const FORWARD_FROM_VERTICAL = 1.0;
const BACKWARD_HORIZONTAL_RANGE = 200;
const BACKWARD_VERTICAL_RANGE = 200;
const BACKWARD_FROM_HORIZONTAL = 2.0;
const BACKWARD_FROM_VERTICAL = 1.5;

/** How hard the curve pulls out of both pins, always horizontally. */
export function splineTangent(from: Point, to: Point): number {
	const deltaX = to.x - from.x;
	const deltaY = to.y - from.y;
	const forward = deltaX >= 0;
	const horizontal = Math.min(Math.abs(deltaX), forward ? FORWARD_HORIZONTAL_RANGE : BACKWARD_HORIZONTAL_RANGE);
	const vertical = Math.min(Math.abs(deltaY), forward ? FORWARD_VERTICAL_RANGE : BACKWARD_VERTICAL_RANGE);
	return forward
		? horizontal * FORWARD_FROM_HORIZONTAL + vertical * FORWARD_FROM_VERTICAL
		: horizontal * BACKWARD_FROM_HORIZONTAL + vertical * BACKWARD_FROM_VERTICAL;
}

/**
 * The wire as an SVG path. The same tangent is used at both ends, which is what makes a wire
 * symmetrical however far apart its pins are.
 */
export function splinePath(from: Point, to: Point): string {
	const tangent = splineTangent(from, to) / 3;
	return `M${round(from.x)},${round(from.y)} C${round(from.x + tangent)},${round(from.y)} ${round(to.x - tangent)},${round(to.y)} ${round(to.x)},${round(to.y)}`;
}

function round(value: number): number {
	return Math.round(value * 100) / 100;
}
