/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { SUGGESTED_EMBED_MODEL, documentText, profileFor, queryText, storedDims } from '../embedProfiles';

suite('index/embedProfiles', () => {

	test('each model is asked the way it was trained to be asked', () => {
		const table: Record<string, { query: string; document: string }> = {};
		for (const model of [
			'nomic-embed-text:latest', 'embeddinggemma', 'qwen3-embedding:0.6b',
			'mxbai-embed-large', 'bge-m3', 'all-minilm:33m', 'something-nobody-has-heard-of',
		]) {
			table[model] = { query: queryText(model, 'where is X'), document: documentText(model, 'a.ts', 'code') };
		}

		assert.deepStrictEqual(table, {
			'nomic-embed-text:latest': {
				query: 'search_query: where is X',
				document: 'search_document: a.ts\ncode',
			},
			embeddinggemma: {
				query: 'task: code retrieval | query: where is X',
				document: 'title: none | text: a.ts\ncode',
			},
			'qwen3-embedding:0.6b': {
				query: 'Instruct: Given a question about a codebase, retrieve the code that answers it\nQuery:where is X',
				document: 'a.ts\ncode',
			},
			'mxbai-embed-large': {
				query: 'Represent this sentence for searching relevant passages: where is X',
				document: 'a.ts\ncode',
			},
			// Symmetric by design: its card asks for no instruction on either side.
			'bge-m3': { query: 'where is X', document: 'a.ts\ncode' },
			'all-minilm:33m': { query: 'where is X', document: 'a.ts\ncode' },
			// Nothing is the only safe default. A wrong prefix is worse than none.
			'something-nobody-has-heard-of': { query: 'where is X', document: 'a.ts\ncode' },
		});
	});

	test('a query is never prefixed twice', () => {
		const once = queryText('nomic-embed-text', 'where is X');
		assert.deepStrictEqual(queryText('nomic-embed-text', once), once);
	});

	test('wherever a model has both prefixes, they are different ones', () => {
		// The whole point of an asymmetric model is that the two sides are told apart; a table that
		// gave a model the same string for both would be silently undoing its training.
		const same: string[] = [];
		for (const model of ['nomic-embed-text', 'embeddinggemma', 'qwen3-embedding', 'mxbai-embed-large', 'bge-m3']) {
			const profile = profileFor(model);
			if (profile.queryPrefix && profile.documentPrefix && profile.queryPrefix === profile.documentPrefix) {
				same.push(model);
			}
		}
		assert.deepStrictEqual(same, []);
	});

	test('a longer name wins, so a code model is not answered by a text model', () => {
		assert.deepStrictEqual({
			code: profileFor('nomic-embed-code').queryPrefix,
			text: profileFor('nomic-embed-text').queryPrefix,
			// A registry host in front of the name changes nothing.
			hosted: profileFor('hf.co/nomic-ai/nomic-embed-text:Q4_K_M').queryPrefix,
		}, {
			code: 'Represent this query for searching relevant code: ',
			text: 'search_query: ',
			hosted: 'search_query: ',
		});
	});

	test('only a model trained for it is truncated, and never past what it returned', () => {
		assert.deepStrictEqual({
			matryoshka: storedDims('nomic-embed-text', 768),
			// Trained at 1024 but not for this; keeping 256 would throw away meaning, not redundancy.
			notMatryoshka: storedDims('mxbai-embed-large', 1024),
			unknown: storedDims('mystery-model', 512),
			narrowerThanTheCut: storedDims('embeddinggemma', 128),
		}, { matryoshka: 256, notMatryoshka: 1024, unknown: 512, narrowerThanTheCut: 128 });
	});

	test('what is offered when nothing can embed is the one that was measured to be best', () => {
		// Not the one Continue and Roo Code recommend. Over 30 questions about this repository,
		// nomic-embed-text put 67% of answers in the top ten and embeddinggemma 87% - and the
		// first of those is worse than searching the words alone. See docs/MEASUREMENTS.md.
		assert.deepStrictEqual({
			suggested: SUGGESTED_EMBED_MODEL,
			// Whatever is offered has to be one this file knows how to prompt, or it arrives asked
			// the wrong way and quietly performs worse than the number that chose it.
			known: profileFor(SUGGESTED_EMBED_MODEL).queryPrefix !== undefined,
			asksForCode: profileFor(SUGGESTED_EMBED_MODEL).queryPrefix?.includes('code retrieval'),
		}, { suggested: 'embeddinggemma', known: true, asksForCode: true });
	});
});
