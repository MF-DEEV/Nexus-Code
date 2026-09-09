/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { detectInstall, ignoredFilesFrom, includePatterns, MOST_INCLUDED_BYTES, MOST_INCLUDED_FILES, planInclude } from '../includePlan';

/** What `git ls-files --others --ignored --exclude-standard -z` lists for a small project, split. */
const IGNORED: readonly string[] = [
	'.env',
	'.env.local',
	'.npmrc',
	'certs/dev.pem',
	'config/dev.local.json',
	'config/prod.local.json',
	'local.env',
	'node_modules/pkg/.env',
	'node_modules/pkg/index.js',
	'out/main.js',
	'sub/.npmrc',
	// A nested repository: git lists its folder with a trailing slash and never looks inside.
	'.claude/worktrees/other/',
];

function chosen(worktreeInclude: string | undefined, setting: readonly string[], listing = IGNORED): string[] {
	return planInclude(listing, includePatterns(worktreeInclude, setting)).files;
}

suite('Nexus AI - which gitignored files a worktree is given', () => {

	test('a .worktreeinclude line is a gitignore line and reaches any depth', () => {
		assert.deepStrictEqual(chosen('.env\ncerts/\n', []), ['.env', 'certs/dev.pem', 'node_modules/pkg/.env']);
	});

	test('a setting glob is read as the editor reads it, from the root unless it says **', () => {
		assert.deepStrictEqual(
			chosen(undefined, ['.env', '**/.npmrc', 'config/*.local.json', '{.env.local,local.env}']),
			['.env', '.env.local', '.npmrc', 'config/dev.local.json', 'config/prod.local.json', 'local.env', 'sub/.npmrc']);
	});

	test('**/name in either source is a name at a segment boundary, not a name ending', () => {
		assert.deepStrictEqual(
			[chosen('**/.env\n', []), chosen(undefined, ['**/.env'])],
			[['.env', 'node_modules/pkg/.env'], ['.env', 'node_modules/pkg/.env']]);
	});

	test('both sources are read, and a comment, a blank line or a negation in either adds nothing', () => {
		assert.deepStrictEqual(
			chosen('# secrets\n\n.env\n!.env.local\n', ['!.npmrc', '', '  ', 'certs/']),
			['.env', 'certs/dev.pem', 'node_modules/pkg/.env']);
	});

	test('a nested repository and an empty entry are not files, and nothing is copied unasked', () => {
		assert.deepStrictEqual(
			[chosen('.claude/\n', [], ['', '.claude/worktrees/other/', '.claude/settings.local.json']), planInclude(IGNORED, [])],
			[['.claude/settings.local.json'], { files: [] }]);
	});

	test('a backslash in a path or a setting glob is a separator', () => {
		assert.deepStrictEqual(
			[chosen('certs/\n', [], ['certs\\dev.pem', '.\\certs\\ca.pem']), chosen(undefined, ['config\\*.local.json', '**\\.npmrc'])],
			[['certs/dev.pem', 'certs/ca.pem'], ['.npmrc', 'config/dev.local.json', 'config/prod.local.json', 'sub/.npmrc']]);
	});

	test('copying stops at the cap and says where, and exactly at the cap is not over it', () => {
		const patterns = includePatterns('*.pem\n', []);
		const listing = ['a.pem', 'b.pem', 'c.pem', 'd.pem', 'e.txt'];
		assert.deepStrictEqual(
			[planInclude(listing, patterns, 3), planInclude(listing, patterns, 4), MOST_INCLUDED_FILES, MOST_INCLUDED_BYTES],
			[{ files: ['a.pem', 'b.pem', 'c.pem'], stoppedAt: 3 }, { files: ['a.pem', 'b.pem', 'c.pem', 'd.pem'] }, 5000, 209715200]);
	});

	test('an unanchored pattern is given a head the engine slides rather than backtracks, and says the same thing', () => {
		const [fromFile, fromSetting, anchored] = includePatterns('.env\n', ['**/*.local.json', 'config/*.json']);
		const paths = ['.env', 'a/.env', 'a/b/.env', 'x.env', '.env.local', 'a/.env/b', 'x.local.json', 'a/b.local.json', 'config/x.json', 'a/config/x.json'];
		assert.deepStrictEqual(
			[fromFile.source, fromSetting.source, anchored.source, paths.filter(one => fromFile.test(one)), paths.filter(one => fromSetting.test(one))],
			[
				'(?:^|\\/)\\.env(?:\\/|$)',
				'(?:^|\\/)[^/]*\\.local\\.json$',
				'^config\\/[^/]*\\.json$',
				['.env', 'a/.env', 'a/b/.env', 'a/.env/b'],
				['x.local.json', 'a/b.local.json'],
			]);
	});

	test('the NUL-separated listing is split into paths and the trailing empty dropped', () => {
		assert.deepStrictEqual(ignoredFilesFrom('.env\0certs/dev.pem\0\0'), ['.env', 'certs/dev.pem']);
	});

	test('the install command follows the lockfile, in order of precedence', () => {
		const cases: [readonly string[], { command: string; lockfile: string } | undefined][] = [
			[['pnpm-lock.yaml', 'yarn.lock', 'package-lock.json', 'package.json'], { command: 'pnpm install --frozen-lockfile', lockfile: 'pnpm-lock.yaml' }],
			[['yarn.lock', 'bun.lockb', 'package-lock.json', 'package.json'], { command: 'yarn install --frozen-lockfile', lockfile: 'yarn.lock' }],
			[['bun.lockb', 'package-lock.json', 'package.json'], { command: 'bun install', lockfile: 'bun.lockb' }],
			[['bun.lock', 'npm-shrinkwrap.json', 'package.json'], { command: 'bun install', lockfile: 'bun.lock' }],
			[['package-lock.json', 'package.json', 'uv.lock'], { command: 'npm ci', lockfile: 'package-lock.json' }],
			[['npm-shrinkwrap.json', 'package.json'], { command: 'npm ci', lockfile: 'npm-shrinkwrap.json' }],
			[['package.json', 'uv.lock', 'requirements.txt'], { command: 'npm install', lockfile: 'package.json' }],
			[['uv.lock', 'poetry.lock', 'requirements.txt'], { command: 'uv sync', lockfile: 'uv.lock' }],
			[['poetry.lock', 'Pipfile.lock', 'requirements.txt'], { command: 'poetry install', lockfile: 'poetry.lock' }],
			[['Pipfile.lock', 'requirements.txt'], { command: 'pipenv sync', lockfile: 'Pipfile.lock' }],
			[['requirements.txt', 'Cargo.lock'], { command: 'pip install -r requirements.txt', lockfile: 'requirements.txt' }],
			[['Cargo.lock', 'go.sum'], { command: 'cargo build', lockfile: 'Cargo.lock' }],
			[['go.sum', 'Gemfile.lock'], { command: 'go mod download', lockfile: 'go.sum' }],
			[['Gemfile.lock', 'composer.lock'], { command: 'bundle install', lockfile: 'Gemfile.lock' }],
			[['composer.lock'], { command: 'composer install', lockfile: 'composer.lock' }],
			// Spelled as the disk spells it, matched without case.
			[['cargo.lock'], { command: 'cargo build', lockfile: 'cargo.lock' }],
			[['README.md', 'src', 'Makefile'], undefined],
			[[], undefined],
		];
		assert.deepStrictEqual(cases.map(([names]) => detectInstall(names)), cases.map(([, want]) => want));
	});
});
