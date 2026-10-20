/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { locateLines } from '../../common/nodeCodeAnchor.js';

const NODE = [
	'function loadOrders(userId) {',
	'\tconst rows = db.query(userId);',
	'\treturn rows.filter(row => row.open);',
	'}',
];

function at(range: ReturnType<typeof locateLines>): [number, number] | undefined {
	return range && [range.startLineNumber, range.endLineNumber];
}

suite('Nexus - Node-Code anchor', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	test('code still where it was is found there', () => {
		assert.deepStrictEqual(at(locateLines(['// head', ...NODE, 'tail();'], NODE, 2)), [2, 5]);
	});

	test('code pushed down by lines above it is found where it went', () => {
		assert.deepStrictEqual(at(locateLines(['a();', 'b();', 'c();', ...NODE], NODE, 1)), [4, 7]);
	});

	test('of two copies, the one nearer where the node was wins', () => {
		const file = [...NODE, 'between();', 'between();', 'between();', ...NODE];
		assert.deepStrictEqual({
			nearFirst: at(locateLines(file, NODE, 2)),
			nearSecond: at(locateLines(file, NODE, 7)),
		}, {
			nearFirst: [1, 4],
			nearSecond: [8, 11],
		});
	});

	test('code edited inside while the node was away is still found, with its new length', () => {
		const file = [
			'import { db } from "./db";',
			'',
			'function loadOrders(userId) {',
			'\tconst rows = db.query(userId);',
			'\tlog(rows.length);',
			'\treturn rows.filter(row => row.open && !row.deleted);',
			'}',
			'',
			'export default loadOrders;',
		];
		assert.deepStrictEqual(at(locateLines(file, NODE, 1)), [3, 7]);
	});

	test('blank lines and braces far above do not stretch a node upwards', () => {
		const snapshot = ['', 'const alpha = 1;', 'const beta = 2;', 'const gamma = 3;', 'return alpha + beta;'];
		const file = ['x();', '', 'y();', '', 'z();', '', 'const alpha = 1;', 'const beta = 2;', 'const gamma = 30;', 'return alpha + beta;'];
		assert.deepStrictEqual(at(locateLines(file, snapshot, 1)), [6, 10]);
	});

	test('of six identical lines, a node of four stays where it was', () => {
		const file = Array(6).fill('alpha = 1;');
		assert.deepStrictEqual(at(locateLines(file, Array(4).fill('alpha = 1;'), 2)), [2, 5]);
	});

	test('code re-indented by a formatter is the same code', () => {
		const file = ['class Orders {', ...NODE.map(line => `    ${line.replace('\t', '    ')}`), '}'];
		assert.deepStrictEqual(at(locateLines(file, NODE, 1)), [2, 5]);
	});

	test('code that is gone is not found anywhere', () => {
		assert.deepStrictEqual(at(locateLines(['const source = load();', '', 'export const result = work(source);'], NODE, 1)), undefined);
	});

	test('a node of braces alone is only found where it is unchanged', () => {
		const braces = ['{', '}'];
		assert.deepStrictEqual({
			unchanged: at(locateLines(['x();', '{', '}'], braces, 2)),
			moved: at(locateLines(['x();', '{', 'y();', '}'], braces, 2)),
		}, {
			unchanged: [2, 3],
			moved: undefined,
		});
	});
});
