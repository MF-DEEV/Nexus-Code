/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { INDEX_VERSION, ManifestExpectation, validateChunks, validateManifest } from '../manifest';

const EXPECT: ManifestExpectation = {
	chunkCount: 2,
	vectorBytes: 2 * 4 * 4,
	embedModel: 'nomic-embed-text',
	chunkerVersion: 1,
	folders: ['/home/dawid/project'],
};

function good(): Record<string, unknown> {
	return {
		indexVersion: INDEX_VERSION,
		chunkerVersion: 1,
		embedModel: 'nomic-embed-text',
		dims: 4,
		chunkCount: 2,
		embedded: 2,
		vectorsSha256: 'abc',
		folders: ['/home/dawid/project'],
		files: { 'src/a.ts': { sha: 'aa', first: 0, count: 2 } },
	};
}

suite('index/manifest', () => {

	test('a manifest that agrees with what is on disk is accepted', () => {
		const manifest = validateManifest(good(), { ...EXPECT, vectorsSha256: 'abc' });
		assert.deepStrictEqual(manifest && {
			dims: manifest.dims, embedded: manifest.embedded, files: { ...manifest.files },
		}, {
			dims: 4, embedded: 2, files: { 'src/a.ts': { sha: 'aa', first: 0, count: 2 } },
		});
	});

	test('every way the files can disagree ends the same way, with nothing', () => {
		const refusals: Record<string, unknown> = {
			notAnObject: validateManifest('{}', EXPECT),
			nothing: validateManifest(undefined, EXPECT),
			newerFormat: validateManifest({ ...good(), indexVersion: INDEX_VERSION + 1 }, EXPECT),
			otherChunker: validateManifest({ ...good(), chunkerVersion: 2 }, EXPECT),
			otherModel: validateManifest({ ...good(), embedModel: 'embeddinggemma' }, EXPECT),
			// The wall of floats has to be exactly as wide and as tall as it claims. This is the
			// check that catches a half-written file, and the one that makes a row index mean
			// something.
			wrongWidth: validateManifest({ ...good(), dims: 8 }, EXPECT),
			wrongHeight: validateManifest({ ...good(), chunkCount: 3 }, EXPECT),
			embeddedPastTheEnd: validateManifest({ ...good(), embedded: 3 }, EXPECT),
			embeddedWithNoWidth: validateManifest({ ...good(), dims: 0, embedded: 1 }, { ...EXPECT, vectorBytes: 0 }),
			otherFolders: validateManifest({ ...good(), folders: ['/elsewhere'] }, EXPECT),
			wrongChecksum: validateManifest(good(), { ...EXPECT, vectorsSha256: 'different' }),
			fractionalCount: validateManifest({ ...good(), chunkCount: 2.5 }, EXPECT),
			negativeCount: validateManifest({ ...good(), embedded: -1 }, EXPECT),
			fileWithoutHash: validateManifest({ ...good(), files: { 'a.ts': { sha: '', first: 0, count: 1 } } }, EXPECT),
			fileRunningPastTheEnd: validateManifest({ ...good(), files: { 'a.ts': { sha: 'x', first: 1, count: 9 } } }, EXPECT),
		};
		assert.deepStrictEqual(refusals, Object.fromEntries(Object.keys(refusals).map(key => [key, undefined])));
	});

	test('an unsealed manifest is trusted, because a rename is what made it real', () => {
		// Left empty while a build is in flight: hashing a hundred megabytes on every flush costs
		// more than it is worth, and a file only becomes the index when the manifest naming it is
		// renamed into place.
		const unsealed = validateManifest({ ...good(), vectorsSha256: '' }, { ...EXPECT, vectorsSha256: 'anything' });
		assert.deepStrictEqual(unsealed?.vectorsSha256, '');
	});

	test('a lexical-only index, with nothing embedded at all, is a valid index', () => {
		const lexical = validateManifest(
			{ ...good(), dims: 0, embedded: 0, vectorsSha256: '' },
			{ ...EXPECT, vectorBytes: 0 },
		);
		assert.deepStrictEqual({ dims: lexical?.dims, embedded: lexical?.embedded }, { dims: 0, embedded: 0 });
	});

	test('a chunk list is all correct or it is nothing', () => {
		assert.deepStrictEqual({
			good: validateChunks([{ path: 'a.ts', symbol: 'f', kind: 'function', startLine: 1, endLine: 4 }]),
			empty: validateChunks([]),
			notAList: validateChunks({}),
			backwards: validateChunks([{ path: 'a.ts', symbol: 'f', kind: 'function', startLine: 9, endLine: 4 }]),
			zeroLine: validateChunks([{ path: 'a.ts', symbol: 'f', kind: 'function', startLine: 0, endLine: 4 }]),
			missingPath: validateChunks([{ symbol: 'f', kind: 'function', startLine: 1, endLine: 4 }]),
		}, {
			good: [{ path: 'a.ts', symbol: 'f', kind: 'function', startLine: 1, endLine: 4 }],
			empty: [],
			notAList: undefined,
			backwards: undefined,
			zeroLine: undefined,
			missingPath: undefined,
		});
	});
});
