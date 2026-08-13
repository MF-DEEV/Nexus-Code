/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { splinePath, splineTangent } from '../wire';

suite('Nexus Blueprint - the shape of a wire', () => {

	test('a wire leaves and arrives horizontally, however far apart the pins are', () => {
		const path = splinePath({ x: 0, y: 0 }, { x: 300, y: 120 });
		const [, first, second] = /C([-\d.]+),([-\d.]+) ([-\d.]+),([-\d.]+)/.exec(path)!;

		assert.deepStrictEqual({
			startsAtTheSourceHeight: Number(second) === 0,
			controlIsToTheRightOfTheSource: Number(first) > 0,
			shape: path,
		}, {
			startsAtTheSourceHeight: true,
			controlIsToTheRightOfTheSource: true,
			shape: 'M0,0 C140,0 160,120 300,120',
		});
	});

	// Left-to-right is the ordinary case; a wire that has to double back needs a much stronger
	// pull or it folds into a kink instead of looping clear of the node it comes out of.
	test('a wire running backwards pulls harder than one running forwards', () => {
		assert.deepStrictEqual({
			forward: splineTangent({ x: 0, y: 0 }, { x: 150, y: 0 }),
			backward: splineTangent({ x: 150, y: 0 }, { x: 0, y: 0 }),
			verticalCounts: splineTangent({ x: 0, y: 0 }, { x: 150, y: 200 }) > splineTangent({ x: 0, y: 0 }, { x: 150, y: 0 }),
		}, {
			forward: 150,
			backward: 300,
			verticalCounts: true,
		});
	});

	test('the pull stops growing once the pins are far enough apart', () => {
		assert.deepStrictEqual({
			far: splineTangent({ x: 0, y: 0 }, { x: 5000, y: 0 }),
			farther: splineTangent({ x: 0, y: 0 }, { x: 9000, y: 0 }),
			backFar: splineTangent({ x: 5000, y: 0 }, { x: 0, y: 0 }),
		}, {
			far: 1000,
			farther: 1000,
			backFar: 400,
		});
	});

	test('two pins on the same spot still produce a drawable path', () => {
		assert.strictEqual(splinePath({ x: 10, y: 10 }, { x: 10, y: 10 }), 'M10,10 C10,10 10,10 10,10');
	});
});
