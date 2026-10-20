/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { analyzePorts, crossesLines, INodeCode, parentsOf, relateNodes, stripNonCode } from '../../common/nodeCode.js';

function node(name: string, inputs: string[], outputs: string[]): INodeCode {
	return { id: name, name, startLineNumber: 1, endLineNumber: 2, inputs, outputs, collapsed: true };
}

suite('Nexus - Node-Code ports', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	test('names used but not declared are inputs, names declared and used later are outputs', () => {
		const before = 'const userId = 42;\nconst db = connect();\n';
		const selection = 'const row = db.query(userId);\nconst user = toUser(row);\n';
		const after = 'console.log(user);\n';

		assert.deepStrictEqual(analyzePorts(before, selection, after), {
			inputs: ['db', 'userId'],
			outputs: ['user'],
		});
	});

	test('in a language that is not parsed, Lua locals are declarations and its keywords are not names', () => {
		const before = 'local items = load_items()\n';
		const selection = 'local total = 0\nfor _, item in ipairs(items) do\n  total = total + item.price\nend\n';
		const after = 'print(total)\n';

		assert.deepStrictEqual(analyzePorts(before, selection, after, 'lua'), {
			inputs: ['items'],
			outputs: ['total'],
		});
	});

	test('in a language that is not parsed, a running total assigned from itself comes in and goes out', () => {
		const before = 'total = 0\nitems = load\n';
		const selection = 'items.each do |v|\n  total = total + v\nend\n';
		const after = 'puts total\n';

		assert.deepStrictEqual(analyzePorts(before, selection, after, 'ruby'), {
			inputs: ['items', 'total'],
			outputs: ['total'],
		});
	});

	test('a word that is a keyword in one language is a name in another, and # starts a comment only where it does', () => {
		const before = 'int begin = 0;\nint end = 10;\n';
		const selection = 'for (int i = begin; i < end; i++) { # not a comment in C\n}\n';
		const python = analyzePorts('a = 1\nb = 2\n', 'c = a  # b is only mentioned here\n', 'print(c)\n', 'python');

		assert.deepStrictEqual({ c: analyzePorts(before, selection, '', 'c').inputs.filter(name => name !== 'int'), python }, {
			c: ['begin', 'end'],
			python: { inputs: ['a'], outputs: ['c'] },
		});
	});

	test('names declared inside but never used afterwards are not outputs', () => {
		const before = 'const source = load();\n';
		const selection = 'const scratch = source * 2;\nconst result = scratch + 1;\n';
		const after = 'render(result);\n';

		assert.deepStrictEqual(analyzePorts(before, selection, after), {
			inputs: ['source'],
			outputs: ['result'],
		});
	});

	test('identifiers in comments and strings are ignored', () => {
		const before = 'const real = 1;\nconst decoy = 2;\n';
		const selection = '// decoy is only mentioned here\nconst out = real + Number("decoy");\n';
		const after = 'use(out);\n';

		assert.deepStrictEqual(analyzePorts(before, selection, after), {
			inputs: ['real'],
			outputs: ['out'],
		});
	});

	test('property names are not treated as inputs', () => {
		const before = 'const options = {};\nconst timeout = 5;\n';
		const selection = 'const value = options.timeout;\n';
		const after = 'apply(value);\n';

		assert.deepStrictEqual(analyzePorts(before, selection, after), {
			inputs: ['options'],
			outputs: ['value'],
		});
	});

	test('destructured declarations count as declared', () => {
		const before = 'const response = await fetch(url);\n';
		const selection = 'const { status, body } = response;\n';
		const after = 'if (status === 200) { parse(body); }\n';

		assert.deepStrictEqual(analyzePorts(before, selection, after), {
			inputs: ['response'],
			outputs: ['status', 'body'],
		});
	});

	test('a node reading what the selection produces is downstream, one feeding it is upstream', () => {
		const loader = node('loader', [], ['rows']);
		const mapper = node('mapper', ['rows'], ['users']);
		const renderer = node('renderer', ['users'], []);
		const unrelated = node('logger', ['clock'], ['line']);
		const all = [loader, mapper, renderer, unrelated];

		const relations = all.map(candidate => ({
			name: candidate.name,
			...relateNodes(candidate, mapper, all),
			matchedPorts: [...relateNodes(candidate, mapper, all).matchedPorts],
		}));

		assert.deepStrictEqual(relations, [
			{ name: 'loader', relation: 'upstream', matchedPorts: ['rows'] },
			{ name: 'mapper', relation: 'selected', matchedPorts: ['rows', 'users'] },
			{ name: 'renderer', relation: 'downstream', matchedPorts: ['users'] },
			{ name: 'logger', relation: 'none', matchedPorts: [] },
		]);
	});

	test('with nothing selected every node is unrelated', () => {
		const first = node('first', [], ['value']);
		const second = node('second', ['value'], []);

		assert.deepStrictEqual(relateNodes(second, undefined, [first, second]), {
			relation: 'none',
			matchedPorts: new Set(),
		});
	});

	test('a node holding the selection, or held by it, is not lit as passing it data', () => {
		const outer = { ...node('outer', ['input'], ['result']), startLineNumber: 1, endLineNumber: 20 };
		const inner = { ...node('inner', ['input'], ['partial']), startLineNumber: 3, endLineNumber: 8 };
		const after = { ...node('after', ['result', 'partial'], []), startLineNumber: 25, endLineNumber: 30 };
		const all = [outer, inner, after];

		assert.deepStrictEqual(all.map(candidate => {
			const relation = relateNodes(candidate, inner, all);
			return [candidate.name, relation.relation, [...relation.matchedPorts]];
		}), [
			['outer', 'none', []],
			['inner', 'selected', ['partial']],
			['after', 'downstream', ['partial']],
		]);
	});

	test('each node knows the innermost node it sits in', () => {
		const lines = (id: string, startLineNumber: number, endLineNumber: number) => ({ id, startLineNumber, endLineNumber });
		const parents = parentsOf([lines('file', 1, 50), lines('loop', 10, 30), lines('body', 12, 20), lines('tail', 40, 45)]);

		assert.deepStrictEqual([...parents].map(([id, parent]) => [id, parent?.id]), [
			['file', undefined],
			['loop', 'file'],
			['body', 'loop'],
			['tail', 'file'],
		]);
	});

	test('nodes nest but never cross', () => {
		const lines = (startLineNumber: number, endLineNumber: number) => ({ startLineNumber, endLineNumber });
		assert.deepStrictEqual({
			inside: crossesLines(lines(1, 10), lines(3, 5)),
			sharingFirstLine: crossesLines(lines(1, 10), lines(1, 5)),
			apart: crossesLines(lines(1, 2), lines(3, 4)),
			halfway: crossesLines(lines(1, 10), lines(5, 15)),
			same: crossesLines(lines(1, 10), lines(1, 10)),
		}, {
			inside: false,
			sharingFirstLine: false,
			apart: false,
			halfway: true,
			same: true,
		});
	});

	test('stripNonCode blanks comments and literals while keeping offsets', () => {
		const source = 'const a = "x"; // note\nconst b = `y`;';
		const stripped = stripNonCode(source);

		assert.deepStrictEqual({
			sameLength: stripped.length === source.length,
			sameLineCount: stripped.split('\n').length === source.split('\n').length,
			keepsCode: stripped.includes('const a =') && stripped.includes('const b ='),
			dropsComment: !stripped.includes('note'),
			dropsLiterals: !stripped.includes('"x"') && !stripped.includes('`y`'),
		}, {
			sameLength: true,
			sameLineCount: true,
			keepsCode: true,
			dropsComment: true,
			dropsLiterals: true,
		});
	});
});
