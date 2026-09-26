/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { nexusMotionCssVariables, nexusSprings, springDuration, springEasing, springPosition, springVelocity } from '../../common/nexusMotion.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from './utils.js';

suite('Nexus Motion', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	test('each spring lasts as long as Motion runs it', () => {
		// What `spring({ stiffness, damping, keyframes: [0, 100] }).toString()` reports in motion-dom,
		// the library every Animate UI component animates with.
		const durations = Object.fromEntries(Object.entries(nexusSprings).map(([name, spring]) => [name, springDuration(spring)]));
		assert.deepStrictEqual(durations, {
			highlight: 450,
			tabs: 450,
			tabsPanel: 500,
			switchThumb: 500,
			tooltip: 500,
			dialog: 750,
			progress: 1450,
			sheet: 550,
			press: 500,
			move: 500,
		});
	});

	test('a spring leaves from rest and arrives at rest', () => {
		for (const spring of Object.values(nexusSprings)) {
			assert.strictEqual(springPosition(spring, 0), 0);
			assert.strictEqual(springVelocity(spring, 0), 0);
			const duration = springDuration(spring);
			assert.ok(Math.abs(1 - springPosition(spring, duration)) <= 0.005);
		}
	});

	test('the closed forms agree with the velocity they claim', () => {
		// One spring of each kind: under-damped, over-damped, and exactly critical.
		for (const spring of [nexusSprings.move, nexusSprings.progress, { stiffness: 100, damping: 20 }]) {
			for (const t of [10, 80, 200]) {
				const numeric = (springPosition(spring, t + 0.01) - springPosition(spring, t - 0.01)) / 0.02 * 1000;
				assert.ok(Math.abs(numeric - springVelocity(spring, t)) < 1e-3, `velocity at ${t}ms`);
			}
		}
	});

	test('an under-damped spring overshoots and an over-damped one does not', () => {
		const peak = (easing: string) => Math.max(...easing.slice('linear('.length, -1).split(', ').map(Number));
		assert.ok(peak(springEasing(nexusSprings.press).easing) > 1.05);
		assert.strictEqual(peak(springEasing(nexusSprings.dialog).easing), 1);
	});

	test('the CSS easing is a curve sampled every 10ms that ends where the element rests', () => {
		const { easing, durationMs } = springEasing(nexusSprings.highlight);
		const points = easing.slice('linear('.length, -1).split(', ').map(Number);
		assert.deepStrictEqual({ first: points[0], last: points[points.length - 1], count: points.length }, { first: 0, last: 1, count: durationMs / 10 });
	});

	test('every token is a named CSS custom property with a value', () => {
		const variables = nexusMotionCssVariables();
		const names = variables.map(([name]) => name);
		assert.strictEqual(new Set(names).size, names.length);
		for (const [name, value] of variables) {
			assert.match(name, /^--nexus-motion-[a-z]+(-[a-z]+)*$/);
			assert.ok(value.length > 0);
		}
		assert.ok(names.includes('--nexus-motion-spring-tabs-panel-duration'));
	});
});
