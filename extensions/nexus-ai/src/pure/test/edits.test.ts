/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { EditBlock, parseEditBody, placeEdit, sizeOf } from '../edits';

const FILE = [
	'export function total(items: Item[]): number {',
	'\tlet sum = 0;',
	'\tfor (const item of items) {',
	'\t\tsum += item.price;',
	'\t}',
	'\treturn sum;',
	'}',
].join('\n');

function edit(search: string, replace: string, path = 'src/total.ts'): EditBlock {
	return { path, search, replace };
}

/** What happened, said in one string, so a case reads as one line rather than four assertions. */
function outcome(text: string | undefined, block: EditBlock): string {
	const placed = placeEdit(text, block);
	if (!placed.ok) {
		return `refused: ${placed.reason}`;
	}
	const before = text ?? '';
	return `${placed.exact ? 'exact' : 'loose'} -> ${before.slice(0, placed.start)}${placed.replacement}${before.slice(placed.end)}`;
}

suite('Nexus AI - reading an edit out of a reply', () => {

	test('the two halves of a conflict block', () => {
		assert.deepStrictEqual(
			parseEditBody('<<<<<<< SEARCH\nold one\nold two\n=======\nnew one\n>>>>>>> REPLACE'),
			{ search: 'old one\nold two', replace: 'new one' });
	});

	test('a half-written block is not an edit yet', () => {
		assert.deepStrictEqual([
			parseEditBody('<<<<<<< SEARCH\nold'),
			parseEditBody('<<<<<<< SEARCH\nold\n======='),
			parseEditBody('just some code'),
			parseEditBody(''),
		], [undefined, undefined, undefined, undefined]);
	});

	test('an empty half is a half: creating a file, and deleting lines', () => {
		assert.deepStrictEqual([
			parseEditBody('<<<<<<< SEARCH\n=======\nbrand new\n>>>>>>> REPLACE'),
			parseEditBody('<<<<<<< SEARCH\ngone\n=======\n>>>>>>> REPLACE'),
		], [
			{ search: '', replace: 'brand new' },
			{ search: 'gone', replace: '' },
		]);
	});
});

suite('Nexus AI - putting an edit where it goes', () => {

	test('lines that appear once are replaced where they are', () => {
		assert.strictEqual(
			outcome(FILE, edit('\tlet sum = 0;', '\tlet sum = 0; // start')),
			'exact -> ' + FILE.replace('\tlet sum = 0;', '\tlet sum = 0; // start'));
	});

	// The failure that would matter: the same line in two places, applied to whichever came first.
	test('lines that appear more than once are refused rather than guessed at', () => {
		assert.strictEqual(outcome('a\nx\nb\nx\nc', edit('x', 'y')), 'refused: ambiguous');
	});

	test('lines that are not there are refused, and say so', () => {
		assert.strictEqual(outcome(FILE, edit('\tlet total = 0;', '\tlet total = 1;')), 'refused: notFound');
	});

	// The editor strips trailing whitespace on save; the model quotes what it was shown. Neither is
	// wrong, and refusing the edit over it would be.
	test('whitespace at the end of a line is not a reason to refuse', () => {
		assert.strictEqual(
			outcome('one\ntwo   \nthree', edit('two', 'TWO')),
			'loose -> one\nTWO\nthree');
	});

	// The most common thing a small model gets wrong, and the one worth recovering: it quotes the
	// line and forgets the tabs. What goes back in is indented the way the file is, not the way the
	// model wrote it, so recovering the match cannot leave the file mis-indented.
	test('indentation the model dropped is taken from the file rather than from the reply', () => {
		assert.strictEqual(
			outcome(FILE, edit('sum += item.price;', 'sum += item.price * item.quantity;')),
			'loose -> ' + FILE.replace('\t\tsum += item.price;', '\t\tsum += item.price * item.quantity;'));
	});

	test('a file that is not there is created from an empty search, and cannot be searched', () => {
		assert.deepStrictEqual([
			outcome(undefined, edit('', 'brand new\n')),
			outcome(undefined, edit('something', 'else')),
		], [
			'exact -> brand new',
			'refused: missingFile',
		]);
	});

	test('a file that is already there is not created over', () => {
		assert.strictEqual(outcome(FILE, edit('', 'brand new')), 'refused: alreadyThere');
	});

	test('an edit that changes nothing is refused, not applied', () => {
		assert.strictEqual(outcome(FILE, edit('\treturn sum;', '\treturn sum;')), 'refused: nothingToDo');
	});

	test('lines can be taken out, and put in, and the file still reads', () => {
		assert.deepStrictEqual([
			outcome('a\nb\nc', edit('b\n', '')),
			outcome('a\nc', edit('a', 'a\nb')),
		], [
			'exact -> a\nc',
			'exact -> a\nb\nc',
		]);
	});

	test('what the card says it will do', () => {
		assert.deepStrictEqual([
			sizeOf(edit('one\ntwo', 'three')),
			sizeOf(edit('', 'new file')),
			sizeOf(edit('gone', '')),
		], [
			{ removed: 2, added: 1 },
			{ removed: 0, added: 1 },
			{ removed: 1, added: 0 },
		]);
	});

	// Placing happens again at the moment of applying, so this is the case that stops an edit
	// landing in the wrong place after the person has typed.
	test('an edit placed against a file that has since moved on is refused', () => {
		const answered = edit('\tlet sum = 0;', '\tlet sum = 1;');
		const typedSince = FILE.replace('\tlet sum = 0;', '\tlet sum = 0; // mine');

		assert.strictEqual(outcome(typedSince, answered), 'refused: notFound');
	});
});
