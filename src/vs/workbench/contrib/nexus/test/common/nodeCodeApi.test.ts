/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { INodeCode } from '../../common/nodeCode.js';
import { INodeCodeDto, toDto, validateCreateSpecs } from '../../common/nodeCodeApi.js';

function existing(startLineNumber: number, endLineNumber: number, name = 'node'): INodeCodeDto {
	return { id: name, name, startLineNumber, endLineNumber, inputs: [], outputs: [], collapsed: true };
}

function reasons(lineCount: number, existingNodes: INodeCodeDto[], specs: unknown[]): string[] {
	return validateCreateSpecs(lineCount, existingNodes, specs as never).map(rejection => `${rejection.index}: ${rejection.reason}`);
}

suite('Nexus - Node-Code API', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	test('a node crossing the wire carries plain arrays and no internal state', () => {
		const node: INodeCode = {
			id: 'n1', name: 'Load user', startLineNumber: 3, endLineNumber: 9,
			inputs: ['id'], outputs: ['user'], collapsed: true,
		};

		const dto = toDto(node);
		// A Set would survive JSON.stringify as {}, so the shape must be checkable after a round trip.
		assert.deepStrictEqual(JSON.parse(JSON.stringify(dto)), {
			id: 'n1', name: 'Load user', startLineNumber: 3, endLineNumber: 9,
			inputs: ['id'], outputs: ['user'], collapsed: true,
		});
	});

	test('accepts a batch that fits the file and does not overlap', () => {
		assert.deepStrictEqual(reasons(100, [existing(1, 5, 'header')], [
			{ startLineNumber: 10, endLineNumber: 20 },
			{ startLineNumber: 21, endLineNumber: 30 },
		]), []);
	});

	test('rejects lines outside the file, inverted ranges and one-line nodes', () => {
		assert.deepStrictEqual(reasons(20, [], [
			{ startLineNumber: 0, endLineNumber: 5 },
			{ startLineNumber: 15, endLineNumber: 40 },
			{ startLineNumber: 10, endLineNumber: 4 },
			{ startLineNumber: 7, endLineNumber: 7 },
			{ startLineNumber: 1.5, endLineNumber: 4 },
		]), [
			'0: lines 0-5 are outside the file (1-20)',
			'1: lines 15-40 are outside the file (1-20)',
			'2: line 4 is before line 10',
			'3: a node needs at least 2 lines',
			'4: line numbers must be integers',
		]);
	});

	test('rejects a node crossing an existing one or another in the batch, or repeating one, naming which', () => {
		assert.deepStrictEqual(reasons(100, [existing(10, 20, 'loader')], [
			{ startLineNumber: 15, endLineNumber: 25 },
			{ startLineNumber: 30, endLineNumber: 40 },
			{ startLineNumber: 35, endLineNumber: 45 },
			{ startLineNumber: 10, endLineNumber: 20 },
		]), [
			'0: crosses the existing node "loader"',
			'2: crosses another node in the same request',
			'3: the existing node "loader" already covers these lines',
		]);
	});

	test('accepts a node inside another, and one holding others, at any depth', () => {
		assert.deepStrictEqual(reasons(100, [existing(10, 20, 'loader')], [
			{ startLineNumber: 12, endLineNumber: 15 },
			{ startLineNumber: 5, endLineNumber: 30 },
			{ startLineNumber: 13, endLineNumber: 14 },
			{ startLineNumber: 10, endLineNumber: 11 },
		]), []);
	});

	test('rejects a name or ports of the wrong shape, which come from a model over the wire', () => {
		assert.deepStrictEqual(reasons(20, [], [
			{ startLineNumber: 1, endLineNumber: 2, name: 7 },
			{ startLineNumber: 3, endLineNumber: 4, inputs: 'a, b' },
			{ startLineNumber: 5, endLineNumber: 6, outputs: [1] },
		]), [
			'0: a name must be a string',
			'1: inputs and outputs must be lists of names',
			'2: inputs and outputs must be lists of names',
		]);
	});

	test('the boundaries of the file are usable', () => {
		assert.deepStrictEqual(reasons(10, [], [{ startLineNumber: 1, endLineNumber: 10 }]), []);
	});

	test('a rejected spec does not free its lines for a later one in the same batch', () => {
		// The first spec is rejected for being too short, so the second may use those lines.
		assert.deepStrictEqual(reasons(100, [], [
			{ startLineNumber: 5, endLineNumber: 5 },
			{ startLineNumber: 5, endLineNumber: 8 },
		]), ['0: a node needs at least 2 lines']);
	});
});
