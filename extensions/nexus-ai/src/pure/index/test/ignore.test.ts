/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { MAX_FILE_BYTES, globMatcher, normalisePath, parseGitignore, shouldIndex } from '../ignore';

const SMALL = 1024;

suite('index/ignore', () => {

	test('source is indexed and the things that are not source are not', () => {
		const verdicts: Record<string, boolean> = {};
		for (const path of [
			'src/pure/fim.ts', 'extensions/nexus-ai/media/main.js', 'docs/ROADMAP.md',
			'package.json', 'Makefile', 'LICENSE', 'src/app.py', 'src/main.rs',
			'node_modules/left-pad/index.js', 'out/vs/workbench/main.js', 'dist/bundle.js',
			'.git/config', 'package-lock.json', 'yarn.lock', 'resources/icon.png',
			'fonts/seti.woff', 'model.gguf', 'app.exe', 'bundle.js.map', 'trace.log',
			'.env', '.env.local', 'config/local.env', 'deploy/id_rsa', 'certs/server.pem',
			'.ssh/known_hosts', 'secrets/tokens.txt', 'a.out',
		]) {
			verdicts[path] = shouldIndex(path, SMALL);
		}

		assert.deepStrictEqual(verdicts, {
			'src/pure/fim.ts': true,
			'extensions/nexus-ai/media/main.js': true,
			'docs/ROADMAP.md': true,
			'package.json': true,
			'Makefile': true,
			'LICENSE': true,
			'src/app.py': true,
			'src/main.rs': true,
			'node_modules/left-pad/index.js': false,
			'out/vs/workbench/main.js': false,
			'dist/bundle.js': false,
			'.git/config': false,
			'package-lock.json': false,
			'yarn.lock': false,
			'resources/icon.png': false,
			'fonts/seti.woff': false,
			'model.gguf': false,
			'app.exe': false,
			'bundle.js.map': false,
			'trace.log': false,
			'.env': false,
			'.env.local': false,
			'config/local.env': false,
			'deploy/id_rsa': false,
			'certs/server.pem': false,
			'.ssh/known_hosts': false,
			// The directory is denied, so what is in it never comes up.
			'secrets/tokens.txt': false,
			'a.out': false,
		});
	});

	test('a file too big to be source is not read whatever it is called', () => {
		assert.deepStrictEqual({
			ordinary: shouldIndex('src/app.ts', SMALL),
			enormous: shouldIndex('src/app.ts', MAX_FILE_BYTES + 1),
			exactlyTheLimit: shouldIndex('src/app.ts', MAX_FILE_BYTES),
			empty: shouldIndex('src/app.ts', 0),
		}, { ordinary: true, enormous: false, exactlyTheLimit: true, empty: false });
	});

	test('a gitignore pattern means what git means by it', () => {
		const patterns = parseGitignore([
			'# a comment',
			'',
			'node_modules',
			'/build',
			'*.tmp',
			'coverage/',
			'src/generated/**',
			'!keep.tmp',
			'weird[0-9].ts',
		].join('\n'));

		const verdicts: Record<string, boolean> = {};
		for (const path of [
			'node_modules/x/y.js', 'deep/node_modules/x.js', 'build/out.js', 'src/build/out.js',
			'a.tmp', 'nested/b.tmp', 'coverage/report.html', 'src/generated/api.ts',
			'src/kept.ts', 'keep.tmp', 'weird1.ts',
		]) {
			verdicts[path] = patterns.some(one => one.test(path));
		}

		assert.deepStrictEqual(verdicts, {
			'node_modules/x/y.js': true,
			// An unanchored name matches at any depth, which is what `node_modules` on its own means.
			'deep/node_modules/x.js': true,
			'build/out.js': true,
			// A leading slash anchors to the root, so a `build` further down is not this one.
			'src/build/out.js': false,
			'a.tmp': true,
			'nested/b.tmp': true,
			'coverage/report.html': true,
			'src/generated/api.ts': true,
			'src/kept.ts': false,
			// Negation is skipped rather than half-honoured, so this stays ignored by `*.tmp`.
			'keep.tmp': true,
			// A character class is skipped for the same reason: it is not implemented, so it must
			// not appear to be.
			'weird1.ts': false,
		});
	});

	test('what the reader ignored, the index ignores', () => {
		const patterns = parseGitignore('/vendor\n*.generated.ts\n');
		assert.deepStrictEqual({
			vendored: shouldIndex('vendor/thing.js', SMALL, patterns),
			generated: shouldIndex('src/api.generated.ts', SMALL, patterns),
			ordinary: shouldIndex('src/api.ts', SMALL, patterns),
		}, { vendored: false, generated: false, ordinary: true });
	});

	test('a windows path is the same path', () => {
		assert.deepStrictEqual({
			normalised: normalisePath('src\\pure\\fim.ts'),
			dotted: normalisePath('./src/fim.ts'),
			indexed: shouldIndex('src\\pure\\fim.ts', SMALL),
			denied: shouldIndex('node_modules\\x\\y.js', SMALL),
		}, { normalised: 'src/pure/fim.ts', dotted: 'src/fim.ts', indexed: true, denied: false });
	});

	test('a search glob names whole files, at any depth unless it says where', () => {
		const paths = ['a.ts', 'src/a.ts', 'src/b.ts', 'src/x.ts', 'src/deep/b.tsx', 'src/a.js', 'test/a.ts', 'src/[x].ts', 'lib/c.ts'];
		const matched: Record<string, string[]> = {};
		for (const glob of ['**/*', '*.ts', '**/*.ts', 'src/**/*.ts', 'src/*.ts', '/a.ts', '**/*.{ts,tsx}', 'src/', 'src/[!a].ts', 'src/[x].ts', '**/*.{ts,{js,jsx}}']) {
			const matcher = globMatcher(glob);
			matched[glob] = paths.filter(one => matcher.test(one));
		}

		assert.deepStrictEqual(matched, {
			'**/*': paths,
			// No slash means any depth: it is what a gitignore line means and what a model means.
			'*.ts': ['a.ts', 'src/a.ts', 'src/b.ts', 'src/x.ts', 'test/a.ts', 'src/[x].ts', 'lib/c.ts'],
			'**/*.ts': ['a.ts', 'src/a.ts', 'src/b.ts', 'src/x.ts', 'test/a.ts', 'src/[x].ts', 'lib/c.ts'],
			'src/**/*.ts': ['src/a.ts', 'src/b.ts', 'src/x.ts', 'src/[x].ts'],
			// One star stops at a separator, so this is the folder's own files and not its children's.
			'src/*.ts': ['src/a.ts', 'src/b.ts', 'src/x.ts', 'src/[x].ts'],
			// Anchored at both ends: `a.ts` is not `src/a.ts` and not `a.tsx`.
			'/a.ts': ['a.ts'],
			'**/*.{ts,tsx}': ['a.ts', 'src/a.ts', 'src/b.ts', 'src/x.ts', 'src/deep/b.tsx', 'test/a.ts', 'src/[x].ts', 'lib/c.ts'],
			// A trailing slash is everything under the folder.
			'src/': ['src/a.ts', 'src/b.ts', 'src/x.ts', 'src/deep/b.tsx', 'src/a.js', 'src/[x].ts'],
			// A class is one character out of a set, with `!` read as the glob negation and not as
			// itself - so `[x]` names `x.ts`, and a file whose name really has brackets in it is
			// not what a class matches.
			'src/[!a].ts': ['src/b.ts', 'src/x.ts'],
			'src/[x].ts': ['src/x.ts'],
			'**/*.{ts,{js,jsx}}': ['a.ts', 'src/a.ts', 'src/b.ts', 'src/x.ts', 'src/a.js', 'test/a.ts', 'src/[x].ts', 'lib/c.ts'],
		});
	});

	test('a glob that is not a pattern is taken as a name', () => {
		// An unclosed bracket is a bracket in a file name, not a class that failed to parse.
		assert.deepStrictEqual({
			bracket: globMatcher('notes/[draft.md').test('notes/[draft.md'),
			other: globMatcher('notes/[draft.md').test('notes/draft.md'),
			empty: globMatcher('').test('anything.ts'),
		}, { bracket: true, other: false, empty: false });
	});
});
