/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';

// The promise this whole surface rests on, held against the two pieces of code that make it.
//
// `simulateChanges` works out what the file would say; `apply` makes the file say it. A reader is
// shown a drawing of the first and presses a button that runs the second, so the moment those two
// loops stop being the same loop, somebody is shown one change and given another - and nothing type
// checks the gap, because one takes text in a variable and the other takes an editor. The shared
// half is already shared (`carryOut`, which `judge` delegates to). What cannot be shared is the
// order: pin every change before anything moves, then re-read the file for each one. That ordering
// is invisible to the compiler and is what this reads out of both sources.

const HERE = join(__dirname, '..', '..', '..');

function read(...parts: string[]): string {
	return readFileSync(join(HERE, ...parts), 'utf8');
}

suite('Nexus Blueprint - a simulation is the same loop as an application', () => {

	// Node ids are counted out as a function is read, so the first change carried out renames the
	// nodes the rest were written against. Both loops have to pin every change to a structural key
	// against the *first* reading, before anything moves, and look each one up again against a fresh
	// reading. Pinned inside the loop instead, a change would be pinned to the file the change before
	// it left behind - which is the reading it was never written against.
	test('both pin every change against the first reading, and read the file again for each one', () => {
		const api = read('src', 'blueprintApi.ts');
		const simulate = read('src', 'pure', 'simulate.ts');
		const applyLoop = api.slice(api.indexOf('async apply(uri, fn, changes)'), api.indexOf('async diff(request)'));
		const loopOf = (source: string) => source.slice(source.indexOf('for (const { change, keys } of pinned)'));
		assert.deepStrictEqual({
			// `start` is the reading taken before the loop, so every key is a key into the file as it
			// stood before any of these changes was carried out.
			pinnedAgainstTheFirstReading: [applyLoop, simulate]
				.map(source => source.includes('const pinned = changes.map(change => ({ change, keys: keysOf(start, change) }));')),
			// And the file is read again *inside* the loop, or every change after the first is looked
			// up against a reading the change before it has already invalidated.
			readAgainInsideTheLoop: [loopOf(applyLoop).includes('await open(uri)'),
				loopOf(simulate).includes('blueprintsFromSource(fileName, current)')],
			reboundEachTime: [applyLoop, simulate]
				.map(source => loopOf(source).includes('const rebound = rebind(blueprint, change, keys);')),
		}, {
			pinnedAgainstTheFirstReading: [true, true],
			readAgainInsideTheLoop: [true, true],
			reboundEachTime: [true, true],
		});
	});

	// A verdict is what the reader is shown, and the two must not word the same refusal differently:
	// a drawing that says one thing and a card that says another about the same change is the failure
	// this pair exists to avoid.
	test('the two refuse in the same words', () => {
		const api = read('src', 'blueprintApi.ts');
		const simulate = read('src', 'pure', 'simulate.ts');
		const sentences = [
			'refuse(change, `there is no function called ${fn} in this file`)',
			'refuse(change, `${fn} is no longer in this file`)',
			`refuse(change, 'the statement it was written against is no longer there')`,
		];
		assert.deepStrictEqual(
			sentences.map(one => [api.includes(one), simulate.includes(one)]),
			sentences.map(() => [true, true]));
	});

	// Whatever the rebinding did, the verdict has to name the change as the caller asked for it.
	// Reported against the rebound one instead, a verdict names a node id the caller has never seen -
	// and the card in the panel has nothing to attach it to.
	test('both answer about the change as it was asked for, not as it was rebound', () => {
		const api = read('src', 'blueprintApi.ts');
		const simulate = read('src', 'pure', 'simulate.ts');
		assert.deepStrictEqual({
			api: api.includes('{ ...verdict, change }'),
			simulate: simulate.includes('{ ...done.verdict, change }'),
		}, {
			api: true, simulate: true,
		});
	});

	// The work of deciding what one change does is `carryOut`, and there must be exactly one of it.
	// A second, simpler version of "apply" written for the simulation is how a drawing shown before
	// saying yes stops being the file produced after saying it - so `judge` is a thin caller of it
	// rather than a parallel implementation.
	test('deciding what one change does is written once and called twice', () => {
		const changes = read('src', 'pure', 'changes.ts');
		const simulate = read('src', 'pure', 'simulate.ts');
		assert.deepStrictEqual({
			judgeDelegates: changes.includes('return carryOut(blueprint, text, change).verdict;'),
			simulateCallsIt: simulate.includes('const done = carryOut(blueprint, current, rebound);'),
			// And the text it worked out is what the next change is read against.
			carriesTheTextForward: simulate.includes('current = done.text;'),
		}, {
			judgeDelegates: true, simulateCallsIt: true, carriesTheTextForward: true,
		});
	});
});
