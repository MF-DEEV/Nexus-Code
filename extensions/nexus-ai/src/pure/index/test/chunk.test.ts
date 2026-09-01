/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Chunk, MAX_BLOCK_CHARS, chunkFile, chunkLines, linesOf } from '../chunk';

const SOURCES = join(__dirname, '../../../../src/pure/index');

/** What a chunk is, for an assertion: where it is and what it is called, never its text. */
function shapeOf(chunks: readonly Chunk[]): { at: string; kind: string; symbol: string }[] {
	return chunks.map(one => ({ at: `${one.startLine}-${one.endLine}`, kind: one.kind, symbol: one.symbol }));
}

/** A file this test can read that is certainly real code and certainly present. */
function ownSource(name: string): string {
	return readFileSync(join(SOURCES, name), 'utf8');
}

const SMALL = [
	'/** The width of a thing. */',
	'export const WIDTH = 10;',
	'',
	'/**',
	' * Adds two numbers, which is the whole of it.',
	' */',
	'export function add(left: number, right: number): number {',
	'\treturn left + right;',
	'}',
	'',
	'export class Counter {',
	'\tprivate total = 0;',
	'\tbump(): void { this.total++; }',
	'}',
	'',
].join('\n');

suite('index/chunk', () => {

	test('a small file is one piece carrying every name in it', () => {
		// Four two-line pieces would be four rows of noise in a result list, so anything that fits
		// inside one block is kept as one - and every name stays searchable through the symbol field.
		assert.deepStrictEqual(shapeOf(chunkFile('src/small.ts', SMALL)), [
			{ at: '1-14', kind: 'lines', symbol: 'WIDTH, add, Counter' },
		]);
	});

	test('a file too big for one piece keeps a piece per declaration, doc comment included', () => {
		const wide = SMALL.replace('export class Counter {', `// ${'x'.repeat(900)}\nexport class Counter {`);
		assert.deepStrictEqual(shapeOf(chunkFile('src/wide.ts', wide)), [
			{ at: '1-9', kind: 'lines', symbol: 'WIDTH, add' },
			// Line 11 is the comment above the class, and it comes with the class.
			{ at: '11-15', kind: 'class', symbol: 'Counter' },
		]);
	});

	test('CRLF and LF give the very same line numbers', () => {
		const source = ownSource('bm25.ts');
		assert.deepStrictEqual(
			shapeOf(chunkFile('src/bm25.ts', source.replace(/\n/g, '\r\n'))),
			shapeOf(chunkFile('src/bm25.ts', source)),
		);
	});

	test('pieces of real files ascend and never overlap', () => {
		for (const name of ['bm25.ts', 'chunk.ts', 'chunkTs.ts', 'ignore.ts', 'chunkModel.ts']) {
			const chunks = chunkFile(`src/${name}`, ownSource(name));
			const wrong = chunks.filter((one, at) => one.endLine < one.startLine
				|| (at > 0 && one.startLine <= chunks[at - 1].endLine));
			assert.deepStrictEqual({ name, wrong: shapeOf(wrong) }, { name, wrong: [] });
		}
	});

	test('nothing comes out over the block limit, not even one enormous line', () => {
		const minified = `const bundle = "${'a'.repeat(200000)}";\nexport default bundle;\n`;
		const chunks = chunkFile('vendor/bundle.js', minified);
		assert.deepStrictEqual({
			over: chunks.filter(one => one.text.length > MAX_BLOCK_CHARS).length,
			pieces: chunks.length,
			// Every slice of the long line still points at the line it came from, so a hit re-reads
			// as real text rather than as an offset into nothing.
			firstTwo: shapeOf(chunks.slice(0, 2)),
			last: shapeOf(chunks.slice(-1)),
		}, {
			over: 0,
			pieces: 202,
			firstTwo: [
				{ at: '1-1', kind: 'lines', symbol: 'bundle' },
				{ at: '1-1', kind: 'lines', symbol: 'bundle' },
			],
			last: [{ at: '2-2', kind: 'lines', symbol: 'default' }],
		});
	});

	test('a split is moved rather than leaving a tail too small to mean anything', () => {
		// Eleven lines of a hundred characters. Cutting at the limit takes ten and leaves one, which
		// is under MIN_REMAINDER_CHARS, so the split walks back to nine and two.
		const lines = Array.from({ length: 11 }, (_, at) => `${at}`.padEnd(99, '.'));
		assert.deepStrictEqual(shapeOf(chunkLines('body', lines, 1)), [
			{ at: '1-9', kind: 'lines', symbol: 'body' },
			{ at: '10-11', kind: 'lines', symbol: 'body' },
		]);
	});

	test('a tail that is already worth having is left where it falls', () => {
		const lines = Array.from({ length: 12 }, (_, at) => `${at}`.padEnd(99, '.'));
		assert.deepStrictEqual(shapeOf(chunkLines('body', lines, 1)), [
			{ at: '1-10', kind: 'lines', symbol: 'body' },
			{ at: '11-12', kind: 'lines', symbol: 'body' },
		]);
	});

	test('markdown is cut at its headings and named by them', () => {
		const markdown = ['# Title', '', 'Opening words.', '', '## Detail', '', 'More words.', ''].join('\n');
		assert.deepStrictEqual(shapeOf(chunkFile('docs/readme.md', markdown)), [
			{ at: '1-4', kind: 'heading', symbol: 'Title' },
			{ at: '5-8', kind: 'heading', symbol: 'Detail' },
		]);
	});

	test('a file the parser cannot read is cut into windows rather than into fragments', () => {
		// TypeScript recovers from this rather than failing, and following the tree it returns gives
		// nineteen overlapping one-line pieces that stand for nothing anybody wrote.
		const broken = 'function ( { ] this is not typescript at all\n'.repeat(3);
		assert.deepStrictEqual(shapeOf(chunkFile('src/broken.ts', broken)), [
			{ at: '1-4', kind: 'lines', symbol: 'broken.ts' },
		]);
	});

	test('an empty file has nothing in it', () => {
		assert.deepStrictEqual({
			empty: chunkFile('src/empty.ts', ''),
			blank: chunkFile('src/blank.ts', '\n\n   \n'),
			noTrailingNewline: shapeOf(chunkFile('src/tail.ts', 'export const only = 1;')),
		}, {
			empty: [],
			blank: [],
			noTrailingNewline: [{ at: '1-1', kind: 'lines', symbol: 'only' }],
		});
	});

	test('a piece re-read at its own coordinates is the text it was indexed as', () => {
		for (const name of ['fuse.ts', 'retrieval.ts', 'manifest.ts']) {
			const source = ownSource(name);
			const lines = linesOf(source);
			const wrong = chunkFile(`src/${name}`, source)
				.filter(one => lines.slice(one.startLine - 1, one.endLine).join('\n') !== one.text);
			assert.deepStrictEqual({ name, wrong: shapeOf(wrong) }, { name, wrong: [] });
		}
	});
});
