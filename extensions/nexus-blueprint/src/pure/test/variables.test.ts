/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { blueprintsFromSource } from '../fromSource';
import { variablesOf } from '../variables';

suite('Nexus Blueprint - the names a function works with', () => {

	test('every name is listed in the order it is introduced, and says whether it can take a new value', () => {
		const source = [
			'import { limit } from "x";',
			'export function f(items: number[], { page } = { page: 1 }) {',
			'\tconst total = items.length;',
			'\tlet seen = 0;',
			'\tfor (const item of items) {',
			'\t\tseen += item;',
			'\t}',
			'\ttry {',
			'\t\tgo(limit);',
			'\t} catch (failure) {',
			'\t\tvar note = failure;',
			'\t}',
			'\tfunction helper() { }',
			'\treturn total + seen + page;',
			'}',
		].join('\n');
		const blueprint = blueprintsFromSource('sample.ts', source).find(candidate => candidate.name === 'f')!;
		assert.deepStrictEqual(variablesOf(blueprint, source).map(variable => `${variable.name}:${variable.settable}`), [
			'items:true',
			'page:true',
			'total:false',
			'seen:true',
			'item:false',
			'failure:true',
			'note:true',
			'helper:false',
			'limit:false',
			'f:false',
		]);
	});
});
