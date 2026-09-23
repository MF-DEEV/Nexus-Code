/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { dependencyNames, isDeclaration, nothingToRead, packageDocs, packageIdentity, packageOf, relativeImportsOf, resolveDeclaration, typesEntry } from '../docs';

suite('Nexus AI - the documentation of what a project depends on', () => {

	test('the runtime dependencies first, each once, and nothing that is not a package name', () => {
		assert.deepStrictEqual(dependencyNames({
			dependencies: { zod: '^3', '@tanstack/query-core': '5', '../evil': '1' },
			devDependencies: { typescript: '5', zod: '^3', 'eslint': '9' },
		}), ['@tanstack/query-core', 'zod', 'eslint', 'typescript']);
		assert.deepStrictEqual([dependencyNames(undefined), dependencyNames({ dependencies: 'x' }), dependencyNames({ devDependencies: ['zod'] })], [[], [], []]);
	});

	// An `npm install` that moves a version has to rebuild, and the manifest's identity is what says so.
	test('a package is named by its version, and one without a version still has a name', () => {
		assert.deepStrictEqual([packageIdentity('zod', { version: '3.25.76' }), packageIdentity('odd', {})], ['zod@3.25.76', 'odd@?']);
	});

	test('where the types start: types, typings, the export map, then an index beside the manifest', () => {
		const files = new Set(['index.d.cts', 'other.d.ts', 'lib/typescript.d.ts', 'dist/index.d.mts', 'main.d.ts', 'index.d.ts', 'lib/umd/index.d.ts']);
		const has = (path: string) => files.has(path);
		assert.deepStrictEqual({
			types: typesEntry({ types: './index.d.cts', typings: 'other.d.ts' }, has),
			typings: typesEntry({ typings: 'lib/typescript.d.ts' }, has),
			exported: typesEntry({ exports: { '.': { import: { types: './dist/index.d.mts' }, require: { types: './dist/index.d.cts' } } } }, has),
			// An export map with no `.` is the conditions of the root itself.
			flatExports: typesEntry({ exports: { types: './main.d.ts', default: './main.js' } }, has),
			beside: typesEntry({}, path => path === 'index.d.ts'),
			nothing: typesEntry({}, () => false),
			// Written without an extension, as `@types/cookie` and `vscode-uri` write them: the compiler
			// adds `.d.ts` itself, and so does this.
			bareName: typesEntry({ types: 'index' }, has),
			barePath: typesEntry({ typings: './lib/umd/index' }, has),
			// One that names nothing the package has gives way to the next rather than ending the search.
			fallsThrough: typesEntry({ types: './gone.d.ts', exports: { types: './main.d.ts' } }, has),
			// No types declared, and a declaration beside `main` - which the compiler reads.
			besideMain: typesEntry({ main: './lib/umd/index.js' }, has),
		}, {
			types: 'index.d.cts', typings: 'lib/typescript.d.ts', exported: 'dist/index.d.mts', flatExports: 'main.d.ts',
			beside: 'index.d.ts', nothing: undefined, bareName: 'index.d.ts', barePath: 'lib/umd/index.d.ts', fallsThrough: 'main.d.ts', besideMain: 'lib/umd/index.d.ts',
		});
	});

	// `@types/node`'s index is nothing but triple-slash references - sixty-five of them - and without
	// following those the whole Node API was two files: the README and an index with no declarations.
	test('a triple-slash reference and an import() are followed as a re-export is', async () => {
		const files: { [path: string]: string } = {
			'index.d.ts': '/// <reference path="assert.d.ts" />\n/// <reference path=\'./fs.d.ts\' />\n',
			'assert.d.ts': 'declare module "assert" { type T = import("./ts5.6/util").U; }',
			'fs.d.ts': '/** Reads a file. */ declare function readFile(): void;',
			'ts5.6/util.d.ts': 'export type U = 1;',
		};
		assert.deepStrictEqual({
			found: relativeImportsOf(files['index.d.ts'] + files['assert.d.ts']),
			followed: await packageDocs(Object.keys(files), { types: 'index.d.ts' }, async path => files[path]),
		}, {
			found: ['./ts5.6/util', './assert.d.ts', './fs.d.ts'],
			followed: ['index.d.ts', 'assert.d.ts', 'fs.d.ts', 'ts5.6/util.d.ts'],
		});
	});

	// zod as installed: its entry is a one-line re-export and its documentation is at the end of it.
	test('a relative re-export is followed to the declaration the compiler would read', () => {
		const has = (path: string) => ['v3/external.d.cts', 'v3/external.d.ts', 'v3/types.d.ts', 'helpers/index.d.ts', 'a.d.mts'].includes(path);
		assert.deepStrictEqual({
			imports: relativeImportsOf(`import * as z from "./v3/external.cjs";\nexport * from "./v3/external.cjs";\nexport { a } from '../a';\nexport * from "other-package";\nexport { z };`),
			cjs: resolveDeclaration('index.d.cts', './v3/external.cjs', has),
			bare: resolveDeclaration('v3/external.d.cts', './types', has),
			folder: resolveDeclaration('index.d.ts', './helpers', has),
			up: resolveDeclaration('v3/x.d.ts', '../a.mjs', has),
			// A specifier that names the declaration itself.
			direct: resolveDeclaration('index.d.ts', './v3/types.d.ts', has),
			missing: resolveDeclaration('index.d.ts', './gone', has),
			// It can never climb out of the package it is in.
			outside: resolveDeclaration('index.d.ts', '../../x', () => true),
		}, {
			imports: ['./v3/external.cjs', '../a'],
			cjs: 'v3/external.d.cts', bare: 'v3/types.d.ts', folder: 'helpers/index.d.ts', up: 'a.d.mts',
			direct: 'v3/types.d.ts', missing: undefined, outside: 'x.d.ts',
		});
		assert.deepStrictEqual(['a.d.ts', 'a.d.cts', 'a.d.mts', 'a.ts', 'a.md'].map(isDeclaration), [true, true, true, false, false]);
	});

	test('a package gives its README, its docs, then its declarations breadth first, and stops', async () => {
		const files: { [path: string]: string } = {
			'index.d.cts': 'export * from "./v3/external.cjs";',
			'v3/external.d.cts': 'export * from "./types.cjs";\nexport * from "./errors.cjs";',
			'v3/types.d.cts': '/** A schema. */ export declare class ZodType {}',
			'v3/errors.d.cts': 'export * from "./external.cjs";',
			'v3/unreached.d.cts': '',
		};
		const listing = ['README.md', 'LICENSE', 'docs/guide.md', 'docs/deep/api.md', 'test/README.md', ...Object.keys(files)];
		const read = async (path: string) => files[path];
		assert.deepStrictEqual({
			all: await packageDocs(listing, { types: './index.d.cts' }, read),
			capped: await packageDocs(listing, { types: './index.d.cts' }, read, 4),
			// A package with no types and no prose has nothing to give.
			empty: await packageDocs(['index.js', 'LICENSE'], {}, read),
		}, {
			all: ['README.md', 'docs/guide.md', 'docs/deep/api.md', 'index.d.cts', 'v3/external.d.cts', 'v3/types.d.cts', 'v3/errors.d.cts'],
			capped: ['README.md', 'docs/guide.md', 'docs/deep/api.md', 'index.d.cts'],
			empty: [],
		});
	});

	// A package with a large `docs/` folder spent its whole share on prose and never reached its API.
	test('the prose takes at most half a package\'s share, and the declarations the rest', async () => {
		const pages = Array.from({ length: 30 }, (_, at) => `docs/page${String(at).padStart(2, '0')}.md`);
		const chosen = await packageDocs([...pages, 'index.d.ts'], { types: 'index.d.ts' }, async () => '', 10);
		assert.deepStrictEqual({ pages: chosen.filter(one => one.startsWith('docs/')).length, types: chosen.includes('index.d.ts') }, { pages: 5, types: true });
	});

	test('a path in the index belongs to the longest package name it starts with', () => {
		const names = ['react', 'react-dom', '@types/react'];
		assert.deepStrictEqual(
			['react/README.md', 'react-dom/index.d.ts', '@types/react/index.d.ts', 'reactive/x.md'].map(path => packageOf(path, names)),
			['react', 'react-dom', '@types/react', undefined]);
	});

	// Four ways @docs can have nothing to read, and only some of them are the reader's to fix.
	test('nothing to read says which of the four it was', () => {
		assert.deepStrictEqual([
			nothingToRead({ manifests: 0, dependencies: 0, installed: 0 }),
			nothingToRead({ manifests: 1, dependencies: 0, installed: 0 }),
			nothingToRead({ manifests: 1, dependencies: 3, installed: 0 }),
			nothingToRead({ manifests: 1, dependencies: 3, installed: 2 }),
		], ['no-manifest', 'no-dependencies', 'not-installed', 'nothing-documented']);
	});
});
