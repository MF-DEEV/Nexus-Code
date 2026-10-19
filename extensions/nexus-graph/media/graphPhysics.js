/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// @ts-check

// How a dragged box moves once it is let go, and how it moves what it touches.
//
// The release is Motion's drag momentum, the model Animate UI's draggable things run on
// (framer-motion, VisualElementDragControls.startAnimation, and motion-dom's `inertia` generator):
// the box carries on in the direction it was thrown, by 0.8 of its speed, slowing on an exponential
// with a 750ms time constant, and where it would leave the surface it is caught by a spring at the
// edge (stiffness 200, damping 40) and settles back inside. A box let go still stays put.
//
// What it is attached to follows on Motion's default spring for x and y (`move` in
// src/vs/base/common/nexusMotion.ts), and what it runs into is shoved out of its way rather than
// passed through. A bigger box is heavier, so it is slower to follow and slower to be shoved.
//
// Everything here is plain arithmetic on numbers so it can be run without a canvas; the webview
// steps it every frame.
(function (root) {

	/** Motion's drag release: `power`, `timeConstant` (ms) and `restDelta` (px) of `inertia`. */
	const INERTIA = { power: 0.8, timeConstant: 750, restDelta: 1, restSpeed: 10 };
	/** The spring that catches a thrown box at the edge, Motion's `dragElastic` bounce. */
	const BOUNCE = { stiffness: 200, damping: 40 };
	/** Motion's default spring for `x` and `y`, which is Animate UI's `move`. */
	const MOVE = { stiffness: 500, damping: 25 };
	/** How far back the release speed is measured, as Motion's velocity tracker does. */
	const VELOCITY_WINDOW = 100;
	/** A pointer that stood still this long before letting go throws nothing. */
	const STILL_BEFORE_RELEASE = 80;
	/** The room left between a box and one it shoves, in graph units. */
	const GAP = 8;
	/** The longest step a spring is integrated over in one go, in seconds. */
	const MAX_STEP = 1 / 120;

	/**
	 * The speed a box was let go at, in units per second, from where it was over the last moments.
	 * @param {{x:number,y:number,t:number}[]} samples oldest first, `t` in milliseconds
	 * @param {number} now milliseconds
	 */
	function releaseVelocity(samples, now) {
		if (samples.length < 2) {
			return { x: 0, y: 0 };
		}
		const last = samples[samples.length - 1];
		if (now - last.t > STILL_BEFORE_RELEASE) {
			return { x: 0, y: 0 };
		}
		let first = last;
		for (let i = samples.length - 2; i >= 0; i--) {
			first = samples[i];
			if (last.t - samples[i].t >= VELOCITY_WINDOW) {
				break;
			}
		}
		const seconds = (last.t - first.t) / 1000;
		if (seconds <= 0) {
			return { x: 0, y: 0 };
		}
		return { x: (last.x - first.x) / seconds, y: (last.y - first.y) / seconds };
	}

	/**
	 * One axis of a thrown box, from where it was let go: friction until it stops or reaches an edge,
	 * then the edge's spring.
	 * @param {number} from
	 * @param {number} velocity units per second
	 * @param {number} min
	 * @param {number} max
	 */
	function glideAxis(from, velocity, min, max) {
		const amplitude = INERTIA.power * velocity;
		return {
			from,
			target: from + amplitude,
			amplitude,
			min: Math.min(min, max),
			max: Math.max(min, max),
			/** @type {{ x: number, v: number, edge: number } | undefined} */
			bounce: undefined,
			elapsed: 0,
			done: false,
			/** @type {number} */
			x: from,
		};
	}

	/**
	 * Advances one axis of a glide by `ms` and returns where it is.
	 * @param {ReturnType<typeof glideAxis>} axis
	 * @param {number} ms
	 */
	function stepGlideAxis(axis, ms) {
		if (axis.done) {
			return axis.x;
		}
		axis.elapsed += ms;
		if (!axis.bounce) {
			const decay = Math.exp(-axis.elapsed / INERTIA.timeConstant);
			const delta = -axis.amplitude * decay;
			axis.x = axis.target + delta;
			if (axis.x < axis.min || axis.x > axis.max) {
				// The speed it reached the edge at goes into the spring, so it is caught and not stopped.
				const speed = (axis.amplitude / INERTIA.timeConstant) * decay * 1000;
				axis.bounce = { x: axis.x, v: speed, edge: axis.x < axis.min ? axis.min : axis.max };
			} else if (Math.abs(delta) <= INERTIA.restDelta) {
				axis.x = axis.target;
				axis.done = true;
			}
			return axis.x;
		}
		const bounce = axis.bounce;
		const state = { x: bounce.x, v: bounce.v };
		springStep(state, bounce.edge, ms / 1000, BOUNCE, 1);
		bounce.x = state.x;
		bounce.v = state.v;
		axis.x = state.x;
		if (Math.abs(bounce.edge - state.x) <= INERTIA.restDelta && Math.abs(state.v) <= INERTIA.restSpeed) {
			axis.x = bounce.edge;
			axis.done = true;
		}
		return axis.x;
	}

	/**
	 * A thrown box: both axes, kept inside `bounds` (the box's centre, not its edges).
	 * @param {{x:number,y:number}} from
	 * @param {{x:number,y:number}} velocity
	 * @param {{x1:number,y1:number,x2:number,y2:number}} bounds
	 */
	function glide(from, velocity, bounds) {
		return {
			x: glideAxis(from.x, velocity.x, bounds.x1, bounds.x2),
			y: glideAxis(from.y, velocity.y, bounds.y1, bounds.y2),
		};
	}

	/**
	 * @param {ReturnType<typeof glide>} g
	 * @param {number} ms
	 */
	function stepGlide(g, ms) {
		return { x: stepGlideAxis(g.x, ms), y: stepGlideAxis(g.y, ms), done: g.x.done && g.y.done };
	}

	/**
	 * One axis of a damped spring pulling a mass towards `target`, advanced by `seconds`.
	 * Integrated in small steps (semi-implicit Euler), so a long frame cannot make it blow up.
	 * @param {{x:number,v:number}} state position and velocity (units per second), changed in place
	 * @param {number} target
	 * @param {number} seconds
	 * @param {{stiffness:number,damping:number}} spring
	 * @param {number} mass
	 */
	function springStep(state, target, seconds, spring, mass) {
		let left = Math.max(0, seconds);
		while (left > 0) {
			const dt = Math.min(MAX_STEP, left);
			const force = spring.stiffness * (target - state.x) - spring.damping * state.v;
			state.v += (force / mass) * dt;
			state.x += state.v * dt;
			left -= dt;
		}
		return state;
	}

	/**
	 * How heavy a box is: by its area against the smallest box the layout draws, so a hub - drawn
	 * bigger because more files import it - is slower to follow and slower to shove.
	 * @param {number} width
	 * @param {number} height
	 */
	function massOf(width, height) {
		return Math.min(2.5, Math.max(1, (width * height) / (64 * 26)));
	}

	/**
	 * How far `other` has to move to stop overlapping `mover`, out along the axis it is least deep
	 * in, or nothing when they already have `GAP` between them. Boxes are centre and size. `slack` is
	 * how far inside the gap the pair is allowed to be on each axis, for boxes that started closer.
	 * @param {{x:number,y:number,w:number,h:number}} mover
	 * @param {{x:number,y:number,w:number,h:number}} other
	 * @param {{x:number,y:number}} [slack]
	 */
	function shove(mover, other, slack) {
		const dx = other.x - mover.x;
		const dy = other.y - mover.y;
		const overlapX = (mover.w + other.w) / 2 + GAP - Math.abs(dx) - (slack ? slack.x : 0);
		const overlapY = (mover.h + other.h) / 2 + GAP - Math.abs(dy) - (slack ? slack.y : 0);
		if (overlapX <= 0 || overlapY <= 0) {
			return { x: 0, y: 0 };
		}
		// Out the shallow way: a box clipped at its corner slides aside rather than being thrown
		// across the drawing. Dead centre on top of each other, it goes down, the way the eye reads.
		if (overlapX < overlapY) {
			return { x: dx < 0 ? -overlapX : overlapX, y: 0 };
		}
		return { x: 0, y: dy < 0 ? -overlapY : overlapY };
	}

	const api = { INERTIA, BOUNCE, MOVE, GAP, releaseVelocity, glide, stepGlide, springStep, massOf, shove };
	if (typeof module === 'object' && module.exports) {
		module.exports = api;
	} else {
		root.nexusGraphPhysics = api;
	}
})(typeof window === 'undefined' ? globalThis : window);
