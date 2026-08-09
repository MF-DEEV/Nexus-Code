/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { analyzePorts, stripNonCode } from '../../common/nodeCode.js';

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
