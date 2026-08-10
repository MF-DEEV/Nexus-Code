/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { extractFilterTerms } from '../literalFilter';

suite('Nexus AI - literal filter terms', () => {

	test('keeps the subject and drops the scaffolding of a sentence', () => {
		assert.deepStrictEqual({
			english: extractFilterTerms('show me only the auth files please'),
			polish: extractFilterTerms('pokaż tylko pliki panelu auth'),
		}, {
			english: { include: ['auth'], exclude: [] },
			polish: { include: ['panelu', 'auth'], exclude: [] },
		});
	});

	test('negation moves the rest of the clause to exclude — the case the model always got wrong', () => {
		assert.deepStrictEqual({
			hide: extractFilterTerms('hide the git extension'),
			except: extractFilterTerms('everything except tests'),
			polish: extractFilterTerms('ukryj testy'),
			mixed: extractFilterTerms('show the graph but hide tests'),
		}, {
			hide: { include: [], exclude: ['git', 'extension'] },
			except: { include: ['everything'], exclude: ['tests'] },
			polish: { include: [], exclude: ['testy'] },
			mixed: { include: ['graph'], exclude: ['tests'] },
		});
	});

	test('keeps path-like words intact and ignores punctuation', () => {
		assert.deepStrictEqual({
			path: extractFilterTerms('files in src/pure'),
			dotted: extractFilterTerms('the graphQuery.ts file'),
			punctuation: extractFilterTerms('auth, login; session!'),
		}, {
			path: { include: ['src/pure'], exclude: [] },
			dotted: { include: ['graphquery.ts'], exclude: [] },
			punctuation: { include: ['auth', 'login', 'session'], exclude: [] },
		});
	});

	test('a sentence with nothing to match on yields no terms rather than noise', () => {
		assert.deepStrictEqual({
			empty: extractFilterTerms(''),
			onlyStopwords: extractFilterTerms('show me the files please'),
			shortWords: extractFilterTerms('a b c'),
		}, {
			empty: { include: [], exclude: [] },
			onlyStopwords: { include: [], exclude: [] },
			shortWords: { include: [], exclude: [] },
		});
	});
});
