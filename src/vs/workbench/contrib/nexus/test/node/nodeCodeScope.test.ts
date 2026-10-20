/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { readFileSync } from 'fs';
import { createRequire } from 'node:module';
import type * as TreeSitter from '@vscode/tree-sitter-wasm';
import { dirname, join } from '../../../../../base/common/path.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { INodeCodePorts } from '../../common/nodeCode.js';
import { analyzeScopes, portsFromScopes, readSyntaxTree } from '../../common/nodeCodeScope.js';
import { scopeRulesFor } from '../../common/nodeCodeScopeRules.js';

const require = createRequire(import.meta.url);
const wasmFolder = join(dirname(require.resolve('@vscode/tree-sitter-wasm/package.json')), 'wasm');

let treeSitter: typeof TreeSitter | undefined;
const parsers = new Map<string, TreeSitter.Parser>();

async function parserFor(grammar: string): Promise<TreeSitter.Parser> {
	if (!treeSitter) {
		treeSitter = (await import('@vscode/tree-sitter-wasm')).default as unknown as typeof TreeSitter;
		await treeSitter.Parser.init();
	}
	let parser = parsers.get(grammar);
	if (!parser) {
		const language = await treeSitter.Language.load(readFileSync(join(wasmFolder, `tree-sitter-${grammar}.wasm`)));
		parser = new treeSitter.Parser();
		parser.setLanguage(language);
		parsers.set(grammar, parser);
	}
	return parser;
}

/** The ports of lines `first`-`last` (1-based, inclusive) of `lines`, read through a real parse. */
async function ports(grammar: string, lines: string[], first: number, last: number): Promise<INodeCodePorts> {
	const source = lines.join('\n');
	const tree = (await parserFor(grammar)).parse(source)!;
	const cursor = tree.walk();
	try {
		const analysis = analyzeScopes(readSyntaxTree(cursor), source, scopeRulesFor(grammar)!);
		const start = lines.slice(0, first - 1).reduce((offset, line) => offset + line.length + 1, 0);
		const end = lines.slice(0, last).reduce((offset, line) => offset + line.length + 1, 0);
		return portsFromScopes(analysis, start, end);
	} finally {
		cursor.delete();
		tree.delete();
	}
}

suite('Nexus - Node-Code ports from a parse', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	suiteTeardown(() => {
		for (const parser of parsers.values()) {
			parser.delete();
		}
		parsers.clear();
	});

	suite('TypeScript', () => {

		test('the README example: orders are loaded for a user', async () => {
			const lines = [
				'import { db } from "./db";',
				'export async function page(userId: string, status: Status) {',
				'	const rows = await db.query("orders", { userId });',
				'	const orders = rows',
				'		.filter(row => row.status === status)',
				'		.map(row => ({ ...row, total: row.total * rate }));',
				'	return render(orders);',
				'}',
			];
			assert.deepStrictEqual(await ports('typescript', lines, 3, 6), { inputs: ['userId', 'status'], outputs: ['orders'] });
		});

		test('a property named like a variable is not the variable', async () => {
			const lines = [
				'function f(total: number, item: Item) {',
				'	const sum = item.total + other.total;',
				'	return sum;',
				'}',
			];
			assert.deepStrictEqual(await ports('typescript', lines, 2, 2), { inputs: ['item'], outputs: ['sum'] });
		});

		test('a name shadowed inside the node does not come in from outside', async () => {
			const lines = [
				'function f(value: number) {',
				'	const doubled = [1, 2].map(value => value * 2);',
				'	return doubled;',
				'}',
			];
			assert.deepStrictEqual(await ports('typescript', lines, 2, 2), { inputs: [], outputs: ['doubled'] });
		});

		test('a variable declared outside and assigned inside goes out again', async () => {
			const lines = [
				'function f(items: number[]) {',
				'	let total = 0;',
				'	for (const item of items) {',
				'		total += item;',
				'	}',
				'	return total;',
				'}',
			];
			assert.deepStrictEqual(await ports('typescript', lines, 3, 5), { inputs: ['items', 'total'], outputs: ['total'] });
		});

		test('a variable assigned inside before it is read is not an input', async () => {
			const lines = [
				'function f(a: number) {',
				'	let result;',
				'	result = a * 2;',
				'	console.log(result);',
				'	return result;',
				'}',
			];
			assert.deepStrictEqual(await ports('typescript', lines, 3, 4), { inputs: ['a'], outputs: ['result'] });
		});

		test('globals, imports and functions are not data', async () => {
			const lines = [
				'import { format } from "./format";',
				'function helper(x: number) { return x; }',
				'const limit = 10;',
				'function f() {',
				'	const text = format(helper(limit));',
				'	console.log(text, window.location);',
				'}',
			];
			assert.deepStrictEqual(await ports('typescript', lines, 5, 6), { inputs: ['limit'], outputs: [] });
		});

		test('a name the code after the node writes before reading is not an output', async () => {
			const lines = [
				'function f() {',
				'	let x = 1;',
				'	use(x);',
				'	x = 2;',
				'	return x;',
				'}',
			];
			assert.deepStrictEqual(await ports('typescript', lines, 2, 3), { inputs: [], outputs: [] });
		});

		test('destructuring declares every name it takes apart', async () => {
			const lines = [
				'function f(response: Response) {',
				'	const { data: { items }, meta, ...rest } = response;',
				'	const [first, , third = fallback] = items;',
				'	return [meta, rest, first, third];',
				'}',
			];
			assert.deepStrictEqual(await ports('typescript', lines, 2, 3), { inputs: ['response'], outputs: ['meta', 'rest', 'first', 'third'] });
		});

		test('types say nothing about data', async () => {
			const lines = [
				'function f(config: Config) {',
				'	const parsed: Config = parse<Config>(config) as Config;',
				'	return parsed;',
				'}',
			];
			assert.deepStrictEqual(await ports('typescript', lines, 2, 2), { inputs: ['config'], outputs: ['parsed'] });
		});

		test('a function declared in the node and called after it is an output', async () => {
			const lines = [
				'function f(scale: number) {',
				'	const apply = (value: number) => value * scale;',
				'	function twice(value: number) { return apply(apply(value)); }',
				'	return twice(1);',
				'}',
			];
			assert.deepStrictEqual(await ports('typescript', lines, 2, 3), { inputs: ['scale'], outputs: ['twice'] });
		});

		test('JSX reads its expressions in a .tsx file', async () => {
			const lines = [
				'function View({ user, onSave }: Props) {',
				'	const label = <Button title={user.name} onClick={onSave}>{user.id}</Button>;',
				'	return label;',
				'}',
			];
			assert.deepStrictEqual(await ports('tsx', lines, 2, 2), { inputs: ['user', 'onSave'], outputs: ['label'] });
		});

		test('an overload\'s parameters are not variables of the code around it', async () => {
			const lines = [
				'function g(input: string): void;',
				'function g(input: unknown) { use(input); }',
				'function h() {',
				'\tconst copy = input;',
				'\treturn copy;',
				'}',
			];
			assert.deepStrictEqual(await ports('typescript', lines, 4, 4), { inputs: [], outputs: ['copy'] });
		});

		test('JavaScript hoists var to the function', async () => {
			const lines = [
				'function f(list) {',
				'	if (list.length) {',
				'		var first = list[0];',
				'	}',
				'	return first;',
				'}',
			];
			assert.deepStrictEqual(await ports('javascript', lines, 2, 4), { inputs: ['list'], outputs: ['first'] });
		});
	});

	suite('Python', () => {

		test('loops, augmented assignment and comprehensions', async () => {
			const lines = [
				'import os',
				'def f(rows, limit=10):',
				'    total = 0',
				'    for i, row in enumerate(rows):',
				'        total += row.amount',
				'    names = [r.name for r in rows if r.amount < limit]',
				'    return total, names, os.sep',
			];
			assert.deepStrictEqual(await ports('python', lines, 4, 6), { inputs: ['rows', 'total', 'limit'], outputs: ['total', 'names'] });
		});

		test('keyword arguments and attributes are not variables', async () => {
			const lines = [
				'def f(key, obj):',
				'    value = call(key=obj.key)',
				'    return value',
			];
			assert.deepStrictEqual(await ports('python', lines, 2, 2), { inputs: ['obj'], outputs: ['value'] });
		});

		test('with, except and the walrus bind names', async () => {
			const lines = [
				'def f(path):',
				'    with open(path) as handle:',
				'        if (size := len(handle.read())) > 0:',
				'            pass',
				'    try:',
				'        risky()',
				'    except ValueError as error:',
				'        log(error)',
				'    return size',
			];
			assert.deepStrictEqual(await ports('python', lines, 2, 4), { inputs: ['path'], outputs: ['size'] });
		});

		test('a default value reads the names where the function is defined', async () => {
			const lines = [
				'limit = 5',
				'def f(a=limit):',
				'    limit = 10',
				'    return a + limit',
				'print(f())',
			];
			assert.deepStrictEqual(await ports('python', lines, 2, 4), { inputs: ['limit'], outputs: ['f'] });
		});

		test('global sends a name to the module', async () => {
			const lines = [
				'counter = 0',
				'def bump(step):',
				'    global counter',
				'    counter += step',
				'def read():',
				'    return counter',
			];
			assert.deepStrictEqual(await ports('python', lines, 3, 4), { inputs: ['counter', 'step'], outputs: ['counter'] });
		});
	});

	suite('Go', () => {

		test(':= declares, = writes, and struct keys are not names', async () => {
			const lines = [
				'package main',
				'func f(xs []int, base int) (int, error) {',
				'	sum, err := start(base)',
				'	for _, v := range xs {',
				'		sum += v',
				'	}',
				'	s := S{Name: sum}',
				'	return s.Name, err',
				'}',
			];
			assert.deepStrictEqual(await ports('go', lines, 3, 7), { inputs: ['base', 'xs'], outputs: ['err', 's'] });
		});

		test('named results are declared, and the keys of a map literal are read', async () => {
			const lines = [
				'package main',
				'func f(a int, key string, v int) (total int, err error) {',
				'\ttotal = a * 2',
				'\tif total > 10 {',
				'\t\tm := map[string]int{key: v}',
				'\t\terr = check(m)',
				'\t}',
				'\treturn',
				'}',
			];
			assert.deepStrictEqual(await ports('go', lines, 4, 7), { inputs: ['total', 'key', 'v'], outputs: [] });
		});

		test('a function literal is a function, not data', async () => {
			const lines = [
				'package main',
				'func f(scale int) int {',
				'	apply := func(v int) int { return v * scale }',
				'	return apply(2)',
				'}',
			];
			assert.deepStrictEqual(await ports('go', lines, 3, 3), { inputs: ['scale'], outputs: ['apply'] });
		});
	});

	suite('Rust', () => {

		test('let shadows, patterns bind, and the value of a let reads the old name', async () => {
			const lines = [
				'fn f(input: Vec<i32>, factor: i32) -> i32 {',
				'    let total: i32 = input.iter().sum();',
				'    let total = total * factor;',
				'    if let Some(first) = input.first() { println!("{}", first); }',
				'    let (low, high) = split(total);',
				'    low + high',
				'}',
			];
			assert.deepStrictEqual(await ports('rust', lines, 3, 5), { inputs: ['total', 'factor', 'input'], outputs: ['low', 'high'] });
		});

		test('enum variants in a pattern are not new names', async () => {
			const lines = [
				'fn f(result: Result<i32, E>) -> i32 {',
				'    let value = match result { Ok(v) => v, Err(_) => None.unwrap_or(0) };',
				'    value',
				'}',
			];
			assert.deepStrictEqual(await ports('rust', lines, 2, 2), { inputs: ['result'], outputs: ['value'] });
		});
	});

	suite('Java', () => {

		test('locals, parameters and fields', async () => {
			const lines = [
				'class Orders {',
				'  private int limit = 5;',
				'  int count(List<Order> orders, int min) {',
				'    int matched = 0;',
				'    for (Order order : orders) {',
				'      if (order.total() > min && matched < limit) { matched++; }',
				'    }',
				'    return matched;',
				'  }',
				'}',
			];
			assert.deepStrictEqual(await ports('java', lines, 5, 7), { inputs: ['orders', 'min', 'matched'], outputs: ['matched'] });
		});

		test('method names, labels and field accesses are not variables', async () => {
			const lines = [
				'class A {',
				'  void run(Item item) {',
				'    String name = item.name;',
				'    outer: while (true) { process(name); break outer; }',
				'    System.out.println(name);',
				'  }',
				'}',
			];
			assert.deepStrictEqual(await ports('java', lines, 3, 4), { inputs: ['item'], outputs: ['name'] });
		});
	});
	suite('In every language', () => {

		const selfAssignments: [string, string[]][] = [
			['typescript', ['function f(step: number) {', '\tlet total = 0;', '\ttotal = total + step;', '\treturn total;', '}']],
			['python', ['def f(step):', '    total = 0', '    total = total + step', '    return total']],
			['go', ['package main', 'func f(step int) int {', '\ttotal := 0', '\ttotal = total + step', '\treturn total', '}']],
			['java', ['class A {', '  int f(int step) {', '    int total = 0;', '    total = total + step;', '    return total;', '  }', '}']],
			['rust', ['fn f(step: i32) -> i32 {', '    let mut total = 0;', '    total = total + step;', '    total', '}']],
		];
		for (const [grammar, lines] of selfAssignments) {
			test(`${grammar}: a name assigned from itself comes in before it goes out`, async () => {
				const line = lines.findIndex(text => text.includes('total = total + step')) + 1;
				assert.deepStrictEqual(await ports(grammar, lines, line, line), { inputs: ['total', 'step'], outputs: ['total'] });
			});
		}

		test('a name the code after the node reads before assigning again is an output', async () => {
			const lines = [
				'function f(a: number) {',
				'\tlet count = a;',
				'\tcount = count * 2;',
				'\tcount = count + 1;',
				'\treturn count;',
				'}',
			];
			assert.deepStrictEqual(await ports('typescript', lines, 3, 3), { inputs: ['count'], outputs: ['count'] });
		});
	});
});
