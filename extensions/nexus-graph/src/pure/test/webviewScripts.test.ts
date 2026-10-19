/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The chalk hand (media/chalk.js) and the drag's physics (media/graphPhysics.js) are plain scripts
// the webview loads, so they are run here the way the webview runs them: in a context of their
// own, handing what they export to `window`.

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const root = path.join(__dirname, '..', '..', '..');

interface Axis { x: number; v: number }
interface Box { x: number; y: number; w: number; h: number }
interface Point { x: number; y: number }
interface Spring { stiffness: number; damping: number }
interface Glide { readonly __glide: true }

interface Chalk {
	PAD: number;
	sketchRect(w: number, h: number, seed: number, options?: object): string;
	boxImage(box: { id: string; width: number; height: number; color: string; weight: number; dashed?: boolean }): string;
}

interface Physics {
	INERTIA: { power: number; timeConstant: number };
	MOVE: Spring;
	GAP: number;
	releaseVelocity(samples: { x: number; y: number; t: number }[], now: number): Point;
	glide(from: Point, velocity: Point, bounds: { x1: number; y1: number; x2: number; y2: number }): Glide;
	stepGlide(glide: Glide, ms: number): Point & { done: boolean };
	springStep(state: Axis, target: number, seconds: number, spring: Spring, mass: number): Axis;
	massOf(width: number, height: number): number;
	shove(mover: Box, other: Box, slack?: Point): Point;
}

function load<T>(file: string, name: string): T {
	const window: Record<string, unknown> = {};
	vm.runInNewContext(fs.readFileSync(path.join(root, 'media', file), 'utf8'), { window, Math, Map, encodeURIComponent });
	return window[name] as T;
}

const chalk = load<Chalk>('chalk.js', 'nexusChalk');
const physics = load<Physics>('graphPhysics.js', 'nexusGraphPhysics');

/** Runs a glide at 60 frames a second until it is done, returning every place it passed through. */
function run(glide: Glide, frames = 600): Point[] {
	const path: Point[] = [];
	for (let i = 0; i < frames; i++) {
		const at = physics.stepGlide(glide, 1000 / 60);
		path.push({ x: at.x, y: at.y });
		if (at.done) {
			break;
		}
	}
	return path;
}

const WIDE = { x1: -1e6, y1: -1e6, x2: 1e6, y2: 1e6 };

suite('Nexus Graph - the chalk hand', () => {

	// A border re-rolled on every restyle shivers whenever the graph is hovered or dragged.
	test('the same node is drawn by the same hand, and a different node by another', () => {
		const box = { id: 'src/a.ts', width: 120, height: 28, color: '#3794ff', weight: 1 };
		assert.deepStrictEqual({
			same: chalk.boxImage(box) === chalk.boxImage({ ...box }),
			other: chalk.boxImage(box) !== chalk.boxImage({ ...box, id: 'src/b.ts' }),
			restyled: chalk.boxImage(box) !== chalk.boxImage({ ...box, color: '#ffffff' }),
			grained: decodeURIComponent(chalk.boxImage(box)).includes('<feTurbulence'),
		}, { same: true, other: true, restyled: true, grained: true });
	});

	// The image is the box plus PAD on every side; a line that wandered further would be cut off.
	test('the hand strays from the box by less than the room the image leaves', () => {
		const numbers = (chalk.sketchRect(140, 30, 7, { jitter: 2.1, overshoot: 6, offset: { x: 0.6, y: -0.5 } }).match(/-?\d+(\.\d+)?/g) ?? []).map(Number);
		const xs = numbers.filter((_, i) => i % 2 === 0);
		const ys = numbers.filter((_, i) => i % 2 === 1);
		assert.deepStrictEqual({
			x: Math.min(...xs) >= -chalk.PAD && Math.max(...xs) <= 140 + chalk.PAD,
			y: Math.min(...ys) >= -chalk.PAD && Math.max(...ys) <= 30 + chalk.PAD,
		}, { x: true, y: true });
	});
});

suite('Nexus Graph - how a dragged box moves', () => {

	test('the speed it is let go at is the last moments of the drag, and nothing if it stood still', () => {
		const samples = [{ x: 0, y: 0, t: 0 }, { x: 50, y: 10, t: 50 }, { x: 100, y: 20, t: 100 }];
		assert.deepStrictEqual({
			thrown: { ...physics.releaseVelocity(samples, 105) },
			held: { ...physics.releaseVelocity(samples, 400) },
		}, { thrown: { x: 1000, y: 200 }, held: { x: 0, y: 0 } });
	});

	// Motion's drag momentum: 0.8 of the speed, slowing all the way, never back.
	test('a thrown box carries on by Motion\'s power and stops without coming back', () => {
		const path = run(physics.glide({ x: 0, y: 0 }, { x: 1000, y: 0 }, WIDE));
		const last = path[path.length - 1];
		assert.deepStrictEqual({
			landed: Math.round(last.x),
			onward: path.every((at, i) => i === 0 || at.x >= path[i - 1].x),
		}, { landed: 1000 * physics.INERTIA.power, onward: true });
	});

	test('a box thrown at the edge is caught there and settles inside', () => {
		const path = run(physics.glide({ x: 0, y: 0 }, { x: 2000, y: 0 }, { x1: -100, y1: -100, x2: 100, y2: 100 }));
		const last = path[path.length - 1];
		assert.deepStrictEqual({
			settled: Math.round(last.x),
			overshotLittle: Math.max(...path.map(at => at.x)) < 160,
		}, { settled: 100, overshotLittle: true });
	});

	test('what it is attached to arrives on the spring, and a heavier box arrives later', () => {
		const light = { x: 0, v: 0 };
		const heavy = { x: 0, v: 0 };
		physics.springStep(light, 100, 0.05, physics.MOVE, physics.massOf(64, 26));
		physics.springStep(heavy, 100, 0.05, physics.MOVE, physics.massOf(200, 40));
		const settled = physics.springStep({ x: 0, v: 0 }, 100, 2, physics.MOVE, 1);
		assert.deepStrictEqual({
			heavierLags: heavy.x < light.x,
			arrives: Math.round(settled.x),
		}, { heavierLags: true, arrives: 100 });
	});

	// A box it runs into is pushed out the shallow way, to just clear of it.
	test('what it runs into is shoved clear, along the axis it is least deep in', () => {
		const mover = { x: 0, y: 0, w: 100, h: 30 };
		const clipped = { x: 90, y: 5, w: 100, h: 30 };
		const push = { ...physics.shove(mover, clipped) };
		assert.deepStrictEqual({
			push,
			clear: { ...physics.shove(mover, { ...clipped, x: clipped.x + push.x, y: clipped.y + push.y }) },
			apart: { ...physics.shove(mover, { x: 0, y: 200, w: 100, h: 30 }) },
		}, { push: { x: 10 + physics.GAP, y: 0 }, clear: { x: 0, y: 0 }, apart: { x: 0, y: 0 } });
	});

	// Two boxes the layout packed closer than the gap are left at that distance, but no closer: a pair
	// let off altogether once passed through each other however deep the drag took them.
	test('boxes that started inside the gap keep that much room and are shoved past it', () => {
		const mover = { x: 0, y: 0, w: 100, h: 30 };
		const packed = { x: 105, y: 0, w: 100, h: 30 };
		const slack = { ...physics.shove(mover, packed) };
		assert.deepStrictEqual({
			atRest: { ...physics.shove(mover, packed, slack) },
			deeper: { ...physics.shove({ ...mover, x: 20 }, packed, slack) },
		}, { atRest: { x: 0, y: 0 }, deeper: { x: 20, y: 0 } });
	});

	// The spring the neighbours trail on is Animate UI's `move`; this holds the copy to the source.
	test('the spring is the one nexusMotion.ts names `move`', () => {
		const source = fs.readFileSync(path.join(root, '..', '..', 'src', 'vs', 'base', 'common', 'nexusMotion.ts'), 'utf8');
		const match = /move: \{ stiffness: (?<stiffness>\d+), damping: (?<damping>\d+) \}/.exec(source);
		assert.deepStrictEqual({ ...physics.MOVE }, { stiffness: Number(match?.groups?.stiffness), damping: Number(match?.groups?.damping) });
	});
});
