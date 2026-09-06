/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { BlueprintChangeDto } from '../../api/nexusBlueprint';
import { blueprintsFromSource } from '../fromSource';
import { simulateChanges } from '../simulate';

const FILE = 'sample.ts';

const CODE = [
	'function total(items, rate) {',
	'\tconst count = items.length;',
	'\tconst price = count * rate;',
	'\treturn price;',
	'}',
	'',
].join('\n');

/** The node whose box says this, in the one function the fixture holds. */
function node(text: string, title: string): string {
	const blueprint = blueprintsFromSource(FILE, text)[0];
	return blueprint.nodes.find(one => one.title === title)!.id;
}

function run(text: string, changes: readonly BlueprintChangeDto[]) {
	return simulateChanges(FILE, text, 'total:0', changes);
}

suite('Nexus Blueprint - what the file would say', () => {

	test('a change is worked out without the file being touched', () => {
		const done = run(CODE, [{ op: 'setNote', node: node(CODE, 'price'), text: 'what it costs' }]);
		assert.deepStrictEqual({
			text: done.text.split('\n').slice(1, 4),
			changed: done.changed,
			accepted: done.verdicts.map(verdict => verdict.accepted),
		}, {
			text: [
				'\tconst count = items.length;',
				'\t// what it costs',
				'\tconst price = count * rate;',
			],
			changed: true,
			accepted: [true],
		});
	});

	// Node ids are counted out as the function is read, so the first change applied renames the nodes
	// the rest were written against. Planning them all against one reading is the mistake this loop
	// exists to avoid: the second change would land on whatever now sits where its node used to be.
	test('the second change is worked out against what the first one left behind', () => {
		const done = run(CODE, [
			{ op: 'insertAfter', node: node(CODE, 'count'), text: 'check(count);' },
			{ op: 'setNote', node: node(CODE, 'price'), text: 'what it costs' },
		]);
		assert.deepStrictEqual({
			text: done.text.split('\n').slice(1, 5),
			accepted: done.verdicts.map(verdict => verdict.accepted),
		}, {
			text: [
				'\tconst count = items.length;',
				'\tcheck(count);',
				'\t// what it costs',
				'\tconst price = count * rate;',
			],
			accepted: [true, true],
		});
	});

	test('a change whose statement an earlier one took away is refused, and the rest still land', () => {
		const done = run(CODE, [
			{ op: 'remove', node: node(CODE, 'price') },
			{ op: 'setNote', node: node(CODE, 'price'), text: 'gone' },
			{ op: 'setNote', node: node(CODE, 'count'), text: 'how many' },
		]);
		assert.deepStrictEqual({
			accepted: done.verdicts.map(verdict => verdict.accepted),
			why: done.verdicts[1].reason,
			landed: done.text.includes('// how many'),
			gone: !done.text.includes('const price'),
		}, {
			accepted: [true, false, true],
			why: 'the statement it was written against is no longer there',
			landed: true,
			gone: true,
		});
	});

	// A caller asked about the changes it sent, and it has never seen the ids this loop rebound them
	// to. A verdict naming one of those is a verdict it cannot match up with anything.
	test('every verdict names the change as it was asked for', () => {
		const changes: BlueprintChangeDto[] = [
			{ op: 'setNote', node: node(CODE, 'count'), text: 'how many' },
			{ op: 'setNote', node: node(CODE, 'price'), text: 'what it costs' },
		];
		const done = run(CODE, changes);
		assert.deepStrictEqual(done.verdicts.map(verdict => verdict.change), changes);
	});

	test('a function that is not there refuses everything and changes nothing', () => {
		const done = simulateChanges(FILE, CODE, 'missing:0', [{ op: 'remove', node: 'n2' }]);
		assert.deepStrictEqual({
			text: done.text === CODE,
			changed: done.changed,
			why: done.verdicts[0].reason,
		}, {
			text: true,
			changed: false,
			why: 'there is no function called missing:0 in this file',
		});
	});

	test('nothing asked for is nothing changed', () => {
		const done = run(CODE, []);
		assert.deepStrictEqual({ text: done.text, changed: done.changed, verdicts: done.verdicts }, {
			text: CODE,
			changed: false,
			verdicts: [],
		});
	});
});
