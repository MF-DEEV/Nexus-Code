/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { parseJsonc } from '../jsonc';
import { createJavaScriptResolver, pnpmWorkspacePackages } from '../languages/javascriptResolve';
import { Project, RawImport } from '../languages/types';

function project(files: string[], configs: Record<string, unknown>): Project {
	return {
		files: new Set(files),
		configs: new Map(Object.entries(configs).map(([id, value]) => [id, typeof value === 'string' ? value : JSON.stringify(value)])),
		extracted: new Map(),
	};
}

function resolveAll(target: Project, from: string, specifiers: Record<string, string>): Record<string, string | undefined> {
	const resolve = createJavaScriptResolver(target);
	const result: Record<string, string | undefined> = {};
	for (const [name, specifier] of Object.entries(specifiers)) {
		const raw: RawImport = { specifier, kind: 'import', typeOnly: false };
		result[name] = resolve(from, raw)[0];
	}
	return result;
}

suite('Nexus Graph - resolving JavaScript and TypeScript imports', () => {

	test('a Next.js alias resolves through jsconfig/tsconfig paths, comments and trailing commas included', () => {
		const target = project(['src/components/Button.tsx', 'src/app/page.tsx', 'src/lib/db.ts'], {
			'tsconfig.json': `{
				// Next writes this one
				"compilerOptions": {
					"paths": { "@/*": ["./src/*"], },
				},
			}`,
		});

		assert.deepStrictEqual(resolveAll(target, 'src/app/page.tsx', {
			alias: '@/components/Button',
			aliasToDirectoryFile: '@/lib/db',
			npmPackage: 'react',
			nodeBuiltin: 'node:fs',
		}), {
			alias: 'src/components/Button.tsx',
			aliasToDirectoryFile: 'src/lib/db.ts',
			npmPackage: undefined,
			nodeBuiltin: undefined,
		});
	});

	test('Vite keeps its aliases in tsconfig.app.json beside a tsconfig.json of references', () => {
		const target = project(['web/src/main.ts', 'web/src/ui/Card.vue.ts'], {
			'web/tsconfig.json': { files: [], references: [{ path: './tsconfig.app.json' }] },
			'web/tsconfig.app.json': { compilerOptions: { baseUrl: '.', paths: { '~/*': ['src/*'] } } },
		});

		assert.deepStrictEqual(resolveAll(target, 'web/src/main.ts', { alias: '~/ui/Card.vue' }), { alias: 'web/src/ui/Card.vue.ts' });
	});

	test('paths and baseUrl are inherited through extends, and paths resolve against the baseUrl', () => {
		const target = project(['packages/app/src/feature/a.ts', 'packages/app/src/shared/b.ts', 'packages/app/src/c.ts'], {
			'tsconfig.base.json': { compilerOptions: { paths: { '@shared/*': ['shared/*'] } } },
			'packages/app/tsconfig.json': { extends: '../../tsconfig.base', compilerOptions: { baseUrl: 'src' } },
		});

		assert.deepStrictEqual(resolveAll(target, 'packages/app/src/feature/a.ts', {
			// the child's baseUrl governs the paths it inherited, as TypeScript has it
			inheritedPaths: '@shared/b',
			baseUrlBare: 'shared/b',
			baseUrlTop: 'c',
		}), {
			inheritedPaths: 'packages/app/src/shared/b.ts',
			baseUrlBare: 'packages/app/src/shared/b.ts',
			baseUrlTop: 'packages/app/src/c.ts',
		});
	});

	test('the exact pattern beats a wildcard, and the longer prefix beats the shorter', () => {
		const target = project(['src/app.ts', 'src/config/index.ts', 'src/special.ts', 'lib/x.ts'], {
			'tsconfig.json': { compilerOptions: { paths: { '@/*': ['./lib/*'], '@/config/*': ['./src/config/*'], 'config': ['./src/special.ts'], '*': ['./src/*'] } } },
		});

		assert.deepStrictEqual(resolveAll(target, 'src/app.ts', {
			longerPrefix: '@/config/index',
			shorterPrefix: '@/x',
			exact: 'config',
			catchAll: 'app',
		}), {
			longerPrefix: 'src/config/index.ts',
			shorterPrefix: 'lib/x.ts',
			exact: 'src/special.ts',
			catchAll: 'src/app.ts',
		});
	});

	test('a package of the workspace resolves to its source, wherever its package.json points', () => {
		const target = project([
			'apps/web/src/page.ts',
			'packages/ui/src/index.ts', 'packages/ui/src/button.ts',
			'packages/core/src/index.ts',
			'packages/plain/index.js', 'packages/plain/util.js',
			'packages/sourced/lib/entry.ts',
			'packages/hidden/index.ts',
			'tools/gulp/index.ts',
		], {
			'package.json': { private: true, workspaces: ['apps/*', 'packages/*', '!packages/hidden'] },
			'packages/hidden/package.json': { name: 'hidden' },
			'tools/gulp/package.json': { name: 'gulp' },
			'packages/ui/package.json': { name: '@acme/ui', exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' }, './button': './dist/button.js' } },
			'packages/core/package.json': { name: '@acme/core', main: 'dist/index.js' },
			'packages/plain/package.json': { name: 'plain' },
			'packages/sourced/package.json': { name: 'sourced', exports: { '.': { source: './lib/entry.ts', default: './dist/entry.js' } } },
		});

		assert.deepStrictEqual(resolveAll(target, 'apps/web/src/page.ts', {
			exportsCondition: '@acme/ui',
			exportsSubpath: '@acme/ui/button',
			mainInDist: '@acme/core',
			noEntryAtAll: 'plain',
			subpathWithoutExports: 'plain/util',
			sourceCondition: 'sourced',
			unknownScope: '@other/ui',
			// a folder that is no declared member does not stand in for the npm package of its name
			notAMember: 'gulp',
			negatedMember: 'hidden',
		}), {
			exportsCondition: 'packages/ui/src/index.ts',
			exportsSubpath: 'packages/ui/src/button.ts',
			mainInDist: 'packages/core/src/index.ts',
			noEntryAtAll: 'packages/plain/index.js',
			subpathWithoutExports: 'packages/plain/util.js',
			sourceCondition: 'packages/sourced/lib/entry.ts',
			unknownScope: undefined,
			notAMember: undefined,
			negatedMember: undefined,
		});
	});

	test('pnpm declares its members in pnpm-workspace.yaml, and copies of a repository each keep their own', () => {
		const files = ['app/src/main.ts', 'libs/ui/src/index.ts', 'copy/app/src/main.ts', 'copy/libs/ui/src/index.ts'];
		const workspace = `packages:\n  - 'app'\n  - "libs/*" # all of them\nonlyBuiltDependencies: []\n`;
		const target = project(files, {
			'pnpm-workspace.yaml': workspace,
			'libs/ui/package.json': { name: '@acme/ui' },
			'copy/pnpm-workspace.yaml': workspace,
			'copy/libs/ui/package.json': { name: '@acme/ui' },
		});

		assert.deepStrictEqual({
			original: resolveAll(target, 'app/src/main.ts', { ui: '@acme/ui' }).ui,
			copy: resolveAll(target, 'copy/app/src/main.ts', { ui: '@acme/ui' }).ui,
		}, {
			original: 'libs/ui/src/index.ts',
			copy: 'copy/libs/ui/src/index.ts',
		});
	});

	test('a # import resolves through the nearest package.json imports, to a file or to a package', () => {
		const target = project(['pkg/src/main.ts', 'pkg/src/internal/log.ts', 'pkg/src/db.ts', 'shared/src/index.ts'], {
			'package.json': { workspaces: ['pkg', 'shared'] },
			'pkg/package.json': { name: 'pkg', imports: { '#internal/*': './src/internal/*.js', '#db': { node: './dist/db.js' }, '#shared': 'shared' } },
			'shared/package.json': { name: 'shared' },
		});

		assert.deepStrictEqual(resolveAll(target, 'pkg/src/main.ts', {
			pattern: '#internal/log',
			conditionInDist: '#db',
			toPackage: '#shared',
			undeclared: '#nope',
		}), {
			pattern: 'pkg/src/internal/log.ts',
			conditionInDist: 'pkg/src/db.ts',
			toPackage: 'shared/src/index.ts',
			undeclared: undefined,
		});
	});

	test('JSONC loses its comments and trailing commas but not the slashes inside strings', () => {
		assert.deepStrictEqual(parseJsonc(`{
			/* block */ "a": "http://x", // line
			"b": [1, 2, /* last */ ],
			"c": "\\"//not a comment",
		}`), { a: 'http://x', b: [1, 2], c: '"//not a comment' });
		assert.strictEqual(parseJsonc('not json'), undefined);
	});

	test('pnpm-workspace.yaml lists its members indented, at column 0, or in flow style', () => {
		assert.deepStrictEqual({
			indented: pnpmWorkspacePackages(`packages:\n  - 'apps/*'\n  - libs/*\ncatalog:\n  react: ^19`),
			columnZero: pnpmWorkspacePackages(`packages:\n- packages/*\n- apps/*\n# done\nonlyBuiltDependencies: []`),
			flow: pnpmWorkspacePackages(`packages: ['packages/*', "apps/*"]`),
		}, {
			indented: ['apps/*', 'libs/*'],
			columnZero: ['packages/*', 'apps/*'],
			flow: ['packages/*', 'apps/*'],
		});
	});
});
