/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { fimWindow, neighbourPrelude, tokensFor } from '../fim';

const FILE = [
	'line one',
	'line two',
	'line three',
	'line four',
	'line five',
	'line six',
].join('\n');

suite('Nexus AI - the two halves of a file around the cursor', () => {

	test('a file that fits is handed over whole', () => {
		const at = FILE.indexOf('three');
		const window = fimWindow(FILE, at, 10_000, 0.9);
		assert.deepStrictEqual(
			{ prefix: window.prefix, suffix: window.suffix, droppedBefore: window.droppedBefore, droppedAfter: window.droppedAfter },
			{ prefix: FILE.slice(0, at), suffix: FILE.slice(at), droppedBefore: 0, droppedAfter: 0 });
	});

	/**
	 * The lines nearest the cursor are the ones a completion is made of, so the prefix loses its top
	 * and the suffix loses its bottom. Cuts land on line boundaries: half a line handed to a model
	 * is a token it has to finish before it can start, and it usually finishes it wrongly.
	 */
	test('what is cut is cut from the far ends, on line boundaries', () => {
		const at = FILE.indexOf('four');
		const window = fimWindow(FILE, at, 24, 0.5);
		assert.deepStrictEqual({
			prefix: window.prefix,
			suffix: window.suffix,
			startsOnALine: !window.prefix.length || FILE.includes('\n' + window.prefix.split('\n')[0]),
			endsOnALine: !window.suffix.includes('\n') || FILE.includes(window.suffix.split('\n').pop()! + '\n'),
		}, {
			prefix: 'line ',
			suffix: 'four',
			startsOnALine: true,
			endsOnALine: true,
		});
	});

	test('how much goes to each side follows the share it was given', () => {
		const at = FILE.indexOf('four');
		const generous = fimWindow(FILE, at, 40, 0.9);
		const even = fimWindow(FILE, at, 40, 0.5);
		assert.ok(generous.prefix.length > even.prefix.length, 'a higher share keeps more before the cursor');
		assert.ok(generous.suffix.length < even.suffix.length, 'and correspondingly less after it');
	});

	test('a cursor at either end of the file still leaves both halves', () => {
		const atStart = fimWindow(FILE, 0, 100, 0.9);
		const atEnd = fimWindow(FILE, FILE.length, 100, 0.9);
		assert.strictEqual(atStart.prefix, '');
		assert.strictEqual(atEnd.suffix, '');
	});

	test('the token estimate rounds up, because guessing high is what truncates a prompt', () => {
		assert.deepStrictEqual([tokensFor(0), tokensFor(1), tokensFor(3), tokensFor(4000)], [0, 1, 1, 1334]);
	});
});

suite('Nexus AI - other files, in the shape the model was trained to read them', () => {

	const NEIGHBOURS = [
		{ path: 'src/one.ts', text: 'export const one = 1;' },
		{ path: 'src/two.ts', text: 'export const two = 2;' },
	];

	test('a repository-aware family gets real separators', () => {
		assert.strictEqual(
			neighbourPrelude(NEIGHBOURS, 'qwen', 'nexus', 'src/here.ts', '//'),
			'<|repo_name|>nexus\n<|file_sep|>src/one.ts\nexport const one = 1;\n<|file_sep|>src/two.ts\nexport const two = 2;\n<|file_sep|>src/here.ts\n');
	});

	test('starcoder has its own spelling of the same idea', () => {
		assert.strictEqual(
			neighbourPrelude(NEIGHBOURS, 'starcoder', 'nexus', 'src/here.ts', '//'),
			'<repo_name>nexus<file_sep>src/one.ts\nexport const one = 1;<file_sep>src/two.ts\nexport const two = 2;<file_sep>');
	});

	/**
	 * Everything else gets comments. Not a fallback for tidiness: whatever the model does with them,
	 * a comment cannot break the syntax of the file being edited, where a stray separator token
	 * would be pasted into the reader's code as literal text.
	 */
	test('any other model gets the same files as comments in its own language', () => {
		assert.strictEqual(
			neighbourPrelude([NEIGHBOURS[0]], undefined, 'nexus', 'src/here.ts', '#'),
			'# src/one.ts\n# export const one = 1;\n\n');
	});

	test('no neighbours means nothing at all is prepended', () => {
		assert.strictEqual(neighbourPrelude([], 'qwen', 'nexus', 'src/here.ts', '//'), '');
	});
});
