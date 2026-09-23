/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { chooseFolderFiles, coversName, explainQuestion, foldersMatching, isSourcePath, linesOfSelection, Pinned, pinnedLabel, pinnedName, samePinned } from '../picked';

const lines: Pinned = { uri: 'file:///w/src/cart.ts', path: 'src/cart.ts', start: 12, end: 48 };
const oneLine: Pinned = { uri: 'file:///w/src/cart.ts', path: 'src/cart.ts', start: 12, end: 12 };
const whole: Pinned = { uri: 'file:///w/src/cart.ts', path: 'src/cart.ts' };
const folder: Pinned = { uri: 'file:///w/src/cart', path: 'src/cart', folder: true };

suite('Nexus AI - the things the reader pointed at', () => {

	// The label is what the trail says and what the context block is titled, and those two agreeing
	// is the whole of "you can see exactly what the model read".
	test('a range, a line, a file and a folder, named for the trail and named in the sentence', () => {
		assert.deepStrictEqual({
			label: [lines, oneLine, whole, folder].map(pinnedLabel),
			name: [lines, oneLine, whole, folder].map(pinnedName),
		}, {
			label: ['src/cart.ts:12-48', 'src/cart.ts:12', 'src/cart.ts', 'src/cart/'],
			name: ['cart.ts:12-48', 'cart.ts:12', 'cart.ts', 'cart/'],
		});
	});

	// `@checkout` in the composer. Named by what it is and where, because a declaration has no lines
	// of its own until the message is sent and the file is read again.
	test('a declaration, named for the trail and in the sentence, and never the same as its file', () => {
		const symbol: Pinned = { uri: whole.uri, path: 'src/cart.ts', symbol: 'total', container: 'Cart', line: 80 };
		assert.deepStrictEqual({
			label: pinnedLabel(symbol),
			name: pinnedName(symbol),
			again: samePinned(symbol, { ...symbol }),
			// Where it was when chosen is a tie-break, not an identity: the same method chosen twice
			// after an edit moved it is one pill.
			moved: samePinned(symbol, { ...symbol, line: 95 }),
			otherContainer: samePinned(symbol, { ...symbol, container: 'Order' }),
			versusItsFile: samePinned(symbol, whole),
			coversNoName: coversName([symbol], 'cart.ts'),
			explained: explainQuestion(symbol),
		}, {
			label: 'total in src/cart.ts',
			name: 'total',
			again: true,
			moved: true,
			otherContainer: false,
			versusItsFile: false,
			coversNoName: false,
			explained: 'Explain what `total` in `src/cart.ts` does.',
		});
	});

	test('a folder written with a trailing separator is not named twice over', () => {
		assert.strictEqual(pinnedLabel({ uri: 'file:///w/src', path: 'src/', folder: true }), 'src/');
	});

	// Pressing the key again on the same selection must not leave two pills, and the same relative
	// path in two roots of one workspace is two different files.
	test('the resource decides what is the same thing, not the path', () => {
		assert.deepStrictEqual({
			again: samePinned(lines, { ...lines }),
			otherRange: samePinned(lines, { ...lines, end: 49 }),
			otherRoot: samePinned(lines, { ...lines, uri: 'file:///other/src/cart.ts' }),
			fileVersusRange: samePinned(whole, lines),
			folderVersusFile: samePinned(folder, { ...folder, folder: undefined }),
		}, { again: true, otherRange: false, otherRoot: false, fileVersusRange: false, folderVersusFile: false });
	});

	// The one that would send the whole file alongside the range: a pinned range reads as
	// `cart.ts:12-48` in the sentence, and `mentionsIn` scrapes `cart.ts` straight back out of it.
	test('a pinned range covers the name its own pill put in the sentence', () => {
		assert.deepStrictEqual({
			bareName: coversName([lines], 'cart.ts'),
			fullPath: coversName([lines], 'src/cart.ts'),
			windows: coversName([lines], 'src\\cart.ts'),
			otherFile: coversName([lines], 'totals.ts'),
			nearlyTheSame: coversName([lines], 'shopping-cart.ts'),
			aFolderCoversNothing: coversName([folder], 'cart.ts'),
		}, { bareName: true, fullPath: true, windows: true, otherFile: false, nearlyTheSame: false, aFolderCoversNothing: false });
	});

	// Dragging down to the start of a line selects the newline before it, not the text after, so a
	// pill made by dragging would otherwise claim one line more than the reader highlighted.
	test('the lines a selection covers, and the one it only reached the start of', () => {
		assert.deepStrictEqual({
			dragged: linesOfSelection(4, 8, 0),
			partWay: linesOfSelection(4, 8, 12),
			oneLine: linesOfSelection(4, 4, 0),
			empty: linesOfSelection(4, 4, 6),
		}, {
			dragged: { start: 5, end: 8 },
			partWay: { start: 5, end: 9 },
			oneLine: { start: 5, end: 5 },
			empty: { start: 5, end: 5 },
		});
	});

	test('the sentence Explain This puts in the transcript', () => {
		assert.deepStrictEqual([lines, oneLine, whole, folder].map(explainQuestion), [
			'Explain lines 12 to 48 of `src/cart.ts`, and what they are for.',
			'Explain line 12 of `src/cart.ts`, and what it is for.',
			'Explain what `src/cart.ts` does.',
			'Explain what is in `src/cart/` and how it fits together.',
		]);
	});

	// Shortest first, because the files at the top of a folder are the ones it is named after.
	test('a folder gives up its own files before the ones buried in it, and stops', () => {
		assert.deepStrictEqual(chooseFolderFiles([
			'src/cart/test/fixtures/big.ts',
			'src/cart/index.ts',
			'src/cart/totals.ts',
			'src/cart/api/pay.ts',
		], 3), ['src/cart/index.ts', 'src/cart/totals.ts', 'src/cart/api/pay.ts']);
	});

	test('a folder of things nobody edits gives up nothing, and the same file twice is one file', () => {
		assert.deepStrictEqual({
			binary: chooseFolderFiles(['src/logo.png', 'src/bundle.wasm', 'src/LICENSE'], 10),
			twice: chooseFolderFiles(['src/a.ts', 'src\\a.ts'], 10),
			none: chooseFolderFiles(['src/a.ts'], 0),
		}, { binary: [], twice: ['src/a.ts'], none: [] });
	});

	test('what counts as a file worth reading is the one list, not a second copy of it', () => {
		assert.deepStrictEqual({
			source: ['a.ts', 'src/b.py', 'c.tsx', 'd.md'].map(isSourcePath),
			not: ['a.png', 'b.wasm', 'LICENSE', 'a.', '.gitignore'].map(isSourcePath),
		}, { source: [true, true, true, true], not: [false, false, false, false, false] });
	});

	// `@cart` in the composer. The search answers with files, so the folders are the parents of what
	// it found - and only a folder whose own name matches, or every folder under `src/cart/` would be
	// offered for it too.
	test('the folders offered for what was typed are the ones named for it, nearest the root first', () => {
		const found = [
			'test/fixtures/cart/big.json',
			'src/cart/index.ts',
			'src/cart/api/pay.ts',
			'src/shopping-cart/view.ts',
			'src\\Cartography\\map.ts',
		];
		assert.deepStrictEqual({
			offered: foldersMatching(found, 'cart', 10),
			capped: foldersMatching(found, 'cart', 2),
			// A file named for it is not a folder named for it.
			fileOnly: foldersMatching(['src/cart.ts'], 'cart', 10),
			nothingTyped: foldersMatching(found, '', 10),
			slashTyped: foldersMatching(found, 'cart/', 10).length,
			// A path typed to tell two folders of the same name apart, and never what is under it.
			pathTyped: foldersMatching([...found, 'src/cart/api/pay.ts'], 'src/cart', 10),
			pathPartlyTyped: foldersMatching(found, 'fixtures/ca', 10),
		}, {
			offered: ['src/cart', 'src/Cartography', 'test/fixtures/cart', 'src/shopping-cart'],
			capped: ['src/cart', 'src/Cartography'],
			fileOnly: [],
			nothingTyped: [],
			slashTyped: 4,
			// `src/Cartography` too, since the typed path reaches into its name; `src/cart/api` never.
			pathTyped: ['src/cart', 'src/Cartography'],
			pathPartlyTyped: ['test/fixtures/cart'],
		});
	});
});
