/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { numberLines, parseProposals, PROPOSAL_SCHEMA } from '../proposal';

function ranges(raw: string, lineCount = 100): string[] {
	return parseProposals(raw, lineCount).map(p => `${p.startLineNumber}-${p.endLineNumber} ${p.name}`);
}

suite('Nexus AI - node proposals', () => {

	test('reads proposals and sorts them by position', () => {
		const reply = JSON.stringify({
			nodes: [
				{ startLine: 20, endLine: 30, name: 'Save the user' },
				{ startLine: 4, endLine: 12, name: 'Load the user' },
			],
		});

		assert.deepStrictEqual(ranges(reply), ['4-12 Load the user', '20-30 Save the user']);
	});

	test('drops what cannot be applied instead of failing the whole reply', () => {
		const reply = JSON.stringify({
			nodes: [
				{ startLine: 0, endLine: 5, name: 'starts before the file' },
				{ startLine: 90, endLine: 200, name: 'ends after the file' },
				{ startLine: 7, endLine: 7, name: 'one line' },
				{ startLine: 'x', endLine: 4, name: 'not a number' },
				{ startLine: 40, endLine: 44, name: 'fine' },
			],
		});

		assert.deepStrictEqual(ranges(reply), ['40-44 fine']);
	});

	test('overlaps are resolved by keeping the earlier proposal', () => {
		const reply = JSON.stringify({
			nodes: [
				{ startLine: 10, endLine: 20, name: 'first' },
				{ startLine: 15, endLine: 25, name: 'overlapping' },
				{ startLine: 21, endLine: 30, name: 'also overlapping the first? no' },
			],
		});

		assert.deepStrictEqual(ranges(reply), ['10-20 first', '21-30 also overlapping the first? no']);
	});

	test('never returns more than eight, keeping the earliest', () => {
		const nodes = Array.from({ length: 12 }, (_, index) => ({
			startLine: index * 5 + 1,
			endLine: index * 5 + 3,
			name: `n${index}`,
		}));

		assert.deepStrictEqual(parseProposals(JSON.stringify({ nodes }), 100).map(p => p.name), ['n0', 'n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7']);
	});

	test('a nameless proposal gets a name describing its lines', () => {
		assert.deepStrictEqual(ranges(JSON.stringify({ nodes: [{ startLine: 3, endLine: 9, name: '   ' }] })), ['3-9 Lines 3-9']);
	});

	test('survives fences, reasoning blocks and surrounding prose', () => {
		const body = JSON.stringify({ nodes: [{ startLine: 2, endLine: 5, name: 'ok' }] });

		assert.deepStrictEqual({
			fenced: ranges('```json\n' + body + '\n```'),
			thinking: ranges('<think>let me look</think>' + body),
			prose: ranges('Here is my suggestion:\n' + body + '\nLet me know!'),
		}, {
			fenced: ['2-5 ok'],
			thinking: ['2-5 ok'],
			prose: ['2-5 ok'],
		});
	});

	test('anything unreadable yields no proposals rather than a guess', () => {
		assert.deepStrictEqual({
			empty: ranges(''),
			prose: ranges('I would split this into two parts.'),
			wrongShape: ranges('{"nodes":"lots"}'),
			truncated: ranges('{"nodes":[{"startLine":1,'),
		}, {
			empty: [], prose: [], wrongShape: [], truncated: [],
		});
	});

	// A list with no end is one a small model can keep writing; this one ends at twice what is kept,
	// because parts that cannot be applied are dropped before they are counted.
	test('the schema ends the list, with room for the parts that are dropped', () => {
		const nodes = Array.from({ length: 20 }, (_, index) => ({ startLine: index * 3 + 1, endLine: index * 3 + 2, name: `part ${index}` }));

		assert.deepStrictEqual(
			{ allowed: PROPOSAL_SCHEMA.properties.nodes.maxItems, kept: ranges(JSON.stringify({ nodes })).length },
			{ allowed: 16, kept: 8 });
	});

	test('numbering lines lets the model answer in line numbers, and respects a budget', () => {
		const numbered = numberLines('alpha\nbeta\ngamma', 1000);
		const tiny = numberLines('alpha\nbeta\ngamma', 10);

		assert.deepStrictEqual({
			full: numbered.content.split('\n'),
			truncated: numbered.truncatedAt,
			tinyContent: tiny.content,
			tinyStoppedAt: tiny.truncatedAt,
		}, {
			full: ['1\talpha', '2\tbeta', '3\tgamma'],
			truncated: undefined,
			tinyContent: '1\talpha',
			tinyStoppedAt: 1,
		});
	});
});
