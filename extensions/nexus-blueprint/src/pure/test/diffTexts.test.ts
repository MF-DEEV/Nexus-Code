/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { changedRegion, diffTexts } from '../diffTexts';

const FILE = 'sample.ts';

const CODE = [
	`import { log } from './log';`,
	'',
	'function first(items) {',
	'\tlog(items.length);',
	'\treturn items;',
	'}',
	'',
	'function second(rate) {',
	'\treturn rate * 2;',
	'}',
	'',
].join('\n');

function outcome(after: string): string {
	const answer = diffTexts(FILE, CODE, after);
	return answer.ok ? `drawn: ${answer.name}` : answer.reason;
}

suite('Nexus Blueprint - which function a change is a difference to', () => {

	test('a change inside one function is a difference to that function', () => {
		assert.strictEqual(outcome(CODE.replace('rate * 2', 'rate * 3')), 'drawn: second');
	});

	test('the function named is the one the change is in, not the first in the file', () => {
		const answer = diffTexts(FILE, CODE, CODE.replace('log(items.length);', 'log(items.length);\n\tcheck(items);'));
		assert.deepStrictEqual(answer.ok && { name: answer.name, said: answer.diff.changes.map(one => one.said) }, {
			name: 'first',
			said: ['added call check'],
		});
	});

	// A Blueprint is of one function. A change spread over two of them drawn as a change to one is a
	// picture that is wrong in a way nobody looking at it can see, and the caller still has a
	// perfectly good diff of the text to fall back on.
	test('a change reaching into two functions is refused', () => {
		assert.strictEqual(
			outcome(CODE.replace('return items;', 'return items.slice();').replace('rate * 2', 'rate * 3')),
			'severalFunctions');
	});

	test('a change to something no function holds is refused', () => {
		assert.strictEqual(outcome(CODE.replace(`from './log'`, `from './logging'`)), 'noFunction');
	});

	test('two readings of the same text have no difference to draw', () => {
		assert.strictEqual(outcome(CODE), 'noChange');
	});

	// The text differs and the drawing does not. Offering a difference over a drawing with nothing
	// marked on it is worse than saying there is nothing to show.
	test('a change the drawing cannot show is said to be no change, not shown empty', () => {
		assert.strictEqual(outcome(CODE.replace('\treturn rate * 2;', '\t\treturn rate * 2;')), 'noChange');
	});

	test('a function renamed out from under the change is refused', () => {
		assert.strictEqual(
			outcome(CODE.replace('function second(rate)', 'function scaled(rate)').replace('rate * 2', 'rate * 3')),
			'notDrawable');
	});

	// A change inside a callback drawn as a change to the method holding it is a drawing where the
	// whole edit is one box marked different, which says less than the text did.
	test('a change inside a callback is a difference to the callback', () => {
		const withCallback = [
			'function run(items) {',
			'\treturn items.map(item => {',
			'\t\treturn item * 2;',
			'\t});',
			'}',
			'',
		].join('\n');
		const answer = diffTexts(FILE, withCallback, withCallback.replace('item * 2', 'item * 3'));
		assert.deepStrictEqual(answer.ok && { name: answer.name, anonymous: answer.diff.states.both.anonymous }, {
			name: 'map callback',
			anonymous: true,
		});
	});

	// The "after" for a change proposed as text is raw model output spliced into the file, and nothing
	// has asked whether it still parses. TypeScript recovers from a missing brace rather than throwing,
	// so a `try` around the parse catches none of these: measured, a dropped `}` came back as "moved
	// return", a dropped `)` as "nothing would be different", and a conflict marker as "added code
	// <<<<<<< HEAD". Each is a confident drawing of a file that does not compile.
	test('a change that would leave the file unreadable is refused, not drawn', () => {
		const whole = [
			'function total(items, rate) {',
			'\tconst price = items * rate;',
			'\tif (price < 0) {',
			'\t\tprice = 0;',
			'\t}',
			'\treturn price;',
			'}',
			'',
		].join('\n');
		const broken = {
			brace: whole.replace('\t}\n\treturn', '\n\treturn'),
			bracket: whole.replace('items * rate;', 'reduce(items, rate;'),
			string: whole.replace('return price;', 'return "hi + price;'),
			marker: whole.replace('\treturn price;', '<<<<<<< HEAD\n\treturn price;'),
		};
		assert.deepStrictEqual({
			...Object.fromEntries(Object.entries(broken).map(([name, after]) =>
				[name, diffTexts(FILE, whole, after).ok ? 'drawn' : 'refused'])),
			// And a change that leaves it readable is still drawn.
			good: diffTexts(FILE, whole, whole.replace('items * rate', 'items * rate * 2')).ok ? 'drawn' : 'refused',
		}, {
			brace: 'refused', bracket: 'refused', string: 'refused', marker: 'refused', good: 'drawn',
		});
	});

	// A file that already does not parse is somebody's work in progress, and a change to it is still
	// a change. Only a reading that gets *worse* is refused.
	test('a file that was already unreadable is not held against the change', () => {
		const broken = 'function total(items) {\n\tconst x = items(;\n\treturn x;\n}\n';
		assert.strictEqual(diffTexts(FILE, broken, broken.replace('return x;', 'return x + 1;')).ok, true);
	});

	test('the window the two texts disagree about is the smallest one holding every difference', () => {
		assert.deepStrictEqual(changedRegion('abcXdef', 'abcYYdef'), { start: 3, beforeEnd: 4, afterEnd: 5 });
	});

	test('text added at the end is a window at the end', () => {
		assert.deepStrictEqual(changedRegion('abc', 'abcdef'), { start: 3, beforeEnd: 3, afterEnd: 6 });
	});
});
