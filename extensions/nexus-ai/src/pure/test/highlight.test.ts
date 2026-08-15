/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { highlight, Token } from '../highlight';

/** What was coloured, written the way it reads: `keyword(const) string("hi")`. */
function marked(tokens: readonly Token[]): string {
	return tokens.filter(one => one.kind !== 'plain').map(one => `${one.kind}(${one.text})`).join(' ');
}

const SAMPLES: readonly { readonly language: string; readonly code: string }[] = [
	{ language: 'ts', code: 'const a = `x${y}z`; // done\nconst re = /a\\/b/g;\nclass Foo extends Bar {}\n' },
	{ language: 'tsx', code: 'export function App({ n }: Props) {\n\treturn <div className="x">{n / 2}</div>;\n}\n' },
	{ language: 'python', code: 'def f(x):\n\t"""doc\n\tmore"""\n\treturn x # tail\n' },
	{ language: 'json', code: '{ "a": [1, 2.5e3, true, null] }' },
	{ language: 'sql', code: 'SELECT * FROM t WHERE a = \'x\' -- note' },
	{ language: 'css', code: '.a { margin: 0 16px; /* c */ color: #fff; }' },
	{ language: 'html', code: '<div class="a"><!-- c --><span>hi</span></div>' },
	{ language: 'bash', code: 'if [ -f x ]; then echo "hi"; fi # done' },
	{ language: 'rust', code: 'fn main() { let x: u32 = 0xff_u32; }' },
	{ language: 'brainfuck', code: '+[->+<]  "still a string" 42' },
	{ language: '', code: 'no language given, 7 times' },
];

suite('Nexus AI - colouring a block of code', () => {

	// The one that matters. A highlighter that drops or reorders a character is worse than none,
	// and every other test here is about which colour rather than whether the code survived.
	test('the tokens put the code back together, exactly, whatever it is', () => {
		const wrong = SAMPLES.filter(one => highlight(one.code, one.language).map(t => t.text).join('') !== one.code);

		assert.deepStrictEqual(wrong.map(one => one.language), []);
	});

	test('nothing comes back empty, and nothing comes back as one grey run', () => {
		const flat = SAMPLES
			.filter(one => one.language !== 'brainfuck' && one.language !== '')
			.filter(one => highlight(one.code, one.language).every(token => token.kind === 'plain'));

		assert.deepStrictEqual(flat.map(one => one.language), []);
	});

	test('a keyword, a name, a call, a type and a number in one line of TypeScript', () => {
		assert.strictEqual(
			marked(highlight('const n: number = load(2);', 'ts')),
			'keyword(const) type(number) function(load) number(2)');
	});

	// The failure this was written for: the slash inside the pattern used to open a comment and
	// swallow the rest of the line, which turned half a file grey.
	test('a pattern is a string, and a division is still a division', () => {
		assert.strictEqual(
			marked(highlight('x.replace(/\\//g, "-"); const half = total / 2;', 'ts')),
			'function(replace) string(/\\//g) string("-") keyword(const) number(2)');
	});

	test('a string that never closes stops at the line, and a comment that never closes does not', () => {
		assert.deepStrictEqual([
			marked(highlight('a = "open\nb = 1', 'ts')),
			marked(highlight('/* open\nstill', 'ts')),
		], [
			'string("open) number(1)',
			'comment(/* open\nstill)',
		]);
	});

	test('a docstring is one string, over as many lines as it takes', () => {
		assert.strictEqual(
			marked(highlight('def f():\n\t"""one\n\ttwo"""\n', 'python')),
			'keyword(def) function(f) string("""one\n\ttwo""")');
	});

	test('a hash is a comment in shell and a colour in CSS', () => {
		assert.deepStrictEqual([
			marked(highlight('echo x # note', 'bash')),
			marked(highlight('a { color: #fff; }', 'css')),
		], [
			'keyword(echo) comment(# note)',
			'',
		]);
	});

	test('SQL reads its keywords in any case', () => {
		assert.strictEqual(
			marked(highlight('select A from T', 'sql')),
			'keyword(select) keyword(from)');
	});

	test('a language nobody models still gets its strings and numbers, and no guessed comments', () => {
		assert.strictEqual(
			marked(highlight('put "x" 42 // not a comment here', 'brainfuck')),
			'string("x") number(42)');
	});

	test('a tag is a type, and the text between tags is not', () => {
		assert.strictEqual(
			marked(highlight('<span>hi</span>', 'html')),
			'type(span) type(span)');
	});

	test('nothing at all comes back as nothing', () => {
		assert.deepStrictEqual(highlight('', 'ts'), []);
	});
});
