/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { parseAction, PLAN_SCHEMA } from '../plan';

function action(raw: string) {
	const result = parseAction(raw);
	return result.ok ? result.action : { failed: result.reason };
}

suite('Nexus AI - action parsing', () => {

	test('reads a clean reply, a fenced one, and one buried in prose', () => {
		const expected = { op: 'filterGraph', include: ['auth'], expand: undefined, label: 'Auth' };

		assert.deepStrictEqual({
			clean: action('{"op":"filterGraph","include":["auth"],"label":"Auth"}'),
			fenced: action('```json\n{"op":"filterGraph","include":["auth"],"label":"Auth"}\n```'),
			chatty: action('Sure! Here you go:\n{"op":"filterGraph","include":["auth"],"label":"Auth"}\nHope that helps.'),
			afterThinking: action('<think>the user wants auth files</think>{"op":"filterGraph","include":["auth"],"label":"Auth"}'),
		}, {
			clean: expected,
			fenced: expected,
			chatty: expected,
			afterThinking: expected,
		});
	});

	test('a question answered with op none is a valid answer, not a failure', () => {
		assert.deepStrictEqual(action('{"op":"none","include":[],"label":"just a question"}'), { op: 'none' });
	});

	test('refuses anything it cannot read, rather than guessing', () => {
		assert.deepStrictEqual({
			empty: action(''),
			prose: action('I think you should look at the auth module.'),
			truncated: action('{"op":"filterGraph","include":["auth"'),
			notAnObject: action('["auth"]'),
			unknownOp: action('{"op":"deleteEverything","include":["auth"],"label":"x"}'),
			includeNotArray: action('{"op":"filterGraph","include":"auth","label":"x"}'),
			emptyInclude: action('{"op":"filterGraph","include":[],"label":"x"}'),
			onlyGlobs: action('{"op":"filterGraph","include":["**/*.ts"],"label":"x"}'),
		}, {
			empty: { failed: 'no JSON object in the reply' },
			prose: { failed: 'no JSON object in the reply' },
			truncated: { failed: 'no JSON object in the reply' },
			notAnObject: { failed: 'no JSON object in the reply' },
			unknownOp: { failed: 'unknown op "deleteEverything"' },
			includeNotArray: { failed: 'include is not an array' },
			emptyInclude: { failed: 'no usable terms' },
			onlyGlobs: { failed: 'no usable terms' },
		});
	});

	test('cleans up what it can use: blank terms, globs, too many terms, a missing label', () => {
		assert.deepStrictEqual({
			mixedTerms: action('{"op":"filterGraph","include":["auth","  ","src/**/*","login"],"label":"Auth"}'),
			tooMany: action(`{"op":"filterGraph","include":${JSON.stringify(Array.from({ length: 12 }, (_, i) => `t${i}`))},"label":"x"}`),
			noLabel: action('{"op":"filterGraph","include":["auth","login"]}'),
		}, {
			mixedTerms: { op: 'filterGraph', include: ['auth', 'login'], expand: undefined, label: 'Auth' },
			tooMany: { op: 'filterGraph', include: ['t0', 't1', 't2', 't3', 't4', 't5', 't6', 't7'], expand: undefined, label: 'x' },
			noLabel: { op: 'filterGraph', include: ['auth', 'login'], expand: undefined, label: 'auth, login' },
		});
	});

	test('expansion depth is clamped and nonsense is dropped', () => {
		assert.deepStrictEqual({
			normal: action('{"op":"filterGraph","include":["a"],"label":"x","expand":{"dependencies":1}}'),
			tooDeep: action('{"op":"filterGraph","include":["a"],"label":"x","expand":{"dependents":99}}'),
			negative: action('{"op":"filterGraph","include":["a"],"label":"x","expand":{"dependencies":-3}}'),
			notANumber: action('{"op":"filterGraph","include":["a"],"label":"x","expand":{"dependencies":"lots"}}'),
			notAnObject: action('{"op":"filterGraph","include":["a"],"label":"x","expand":7}'),
		}, {
			normal: { op: 'filterGraph', include: ['a'], expand: { dependencies: 1, dependents: undefined }, label: 'x' },
			tooDeep: { op: 'filterGraph', include: ['a'], expand: { dependencies: undefined, dependents: 2 }, label: 'x' },
			negative: { op: 'filterGraph', include: ['a'], expand: undefined, label: 'x' },
			notANumber: { op: 'filterGraph', include: ['a'], expand: undefined, label: 'x' },
			notAnObject: { op: 'filterGraph', include: ['a'], expand: undefined, label: 'x' },
		});
	});

	test('a brace inside a string does not end the object early', () => {
		assert.deepStrictEqual(
			action('{"op":"filterGraph","include":["a"],"label":"the } brace"}'),
			{ op: 'filterGraph', include: ['a'], expand: undefined, label: 'the } brace' },
		);
	});

	// A list with no end is one a small model can keep writing; this one ends at twice what is kept,
	// because empty and glob terms are dropped before they are counted.
	test('the schema ends the list of terms, with room for the ones that are dropped', () => {
		const include = Array.from({ length: 20 }, (_, index) => `term${index}`);
		const planned = parseAction(JSON.stringify({ op: 'filterGraph', include, label: 'x' }));

		assert.deepStrictEqual(
			{ allowed: PLAN_SCHEMA.properties.include.maxItems, kept: planned.ok && planned.action.op === 'filterGraph' ? planned.action.include.length : 0 },
			{ allowed: 16, kept: 8 });
	});

	test('the schema stays small enough for a small model to follow', () => {
		// A schema that grows without anyone noticing is how a 1.5B model starts ignoring it.
		assert.ok(JSON.stringify(PLAN_SCHEMA).length < 400, `schema is ${JSON.stringify(PLAN_SCHEMA).length} chars`);
	});
});
