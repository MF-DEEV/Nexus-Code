/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { buildGraph, entryFileOf } from '../buildGraph';
import { globMatcher } from '../glob';
import { languageOf } from '../languages';
import { ExtractedFile } from '../languages/types';

function graphOf(sources: Record<string, string>, configs: Record<string, string> = {}, folders?: string[]) {
	const extracted = new Map<string, ExtractedFile>();
	for (const [path, content] of Object.entries(sources)) {
		extracted.set(path, languageOf(path)!.extract(content, path));
	}
	return buildGraph(
		{ files: new Set(Object.keys(sources)), configs: new Map(Object.entries(configs)), extracted, folders },
		{ truncated: false, skippedFiles: 0 },
	);
}

suite('Nexus Graph - building the graph', () => {

	test('one edge per pair, which is type-only only when every import behind it is', () => {
		const graph = graphOf({
			'src/a.ts': `import type { T } from './types'; import { v } from './types'; import type { U } from './only-types';`,
			'src/types.ts': '',
			'src/only-types.ts': `export type U = string;`,
		});

		assert.deepStrictEqual(graph.edges.map(edge => `${edge.source} -> ${edge.target}${edge.typeOnly ? ' (types)' : ''}`), [
			'src/a.ts -> src/types.ts',
			'src/a.ts -> src/only-types.ts (types)',
		]);
	});

	test('two workspace folders with the same file stay two nodes, each importing its own', () => {
		// ids carry the folder's name in a multi-root workspace, so relative imports stay inside it
		const graph = graphOf({
			'web/src/index.ts': `import './util';`,
			'web/src/util.ts': '',
			'api/src/index.ts': `import './util';`,
			'api/src/util.ts': '',
		});

		assert.deepStrictEqual({
			nodes: graph.nodes.map(node => `${node.id} in ${node.folder}`),
			edges: graph.edges.map(edge => `${edge.source} -> ${edge.target}`),
		}, {
			nodes: ['api/src/index.ts in api', 'api/src/util.ts in api', 'web/src/index.ts in web', 'web/src/util.ts in web'],
			edges: ['web/src/index.ts -> web/src/util.ts', 'api/src/index.ts -> api/src/util.ts'],
		});
	});

	test('a relative import or a Python module path never climbs out of its own workspace folder', () => {
		const graph = graphOf({
			'api/src/index.ts': `import '../../web/src/util'; import './local';`,
			'api/src/local.ts': '',
			'web/src/util.ts': '',
			'api/app.py': 'import web.src.mod\nfrom .. import outside\nimport helpers',
			'api/helpers.py': '',
			'web/src/mod.py': '',
			'outside.py': '',
		}, {}, ['api', 'web']);

		assert.deepStrictEqual(graph.edges.map(edge => `${edge.source} -> ${edge.target}`), [
			'api/src/index.ts -> api/src/local.ts',
			'api/app.py -> api/helpers.py',
		]);
	});

	test('an alias resolves through the tsconfig found beside the files', () => {
		const graph = graphOf(
			{ 'src/app/page.tsx': `import Button from '@/components/Button';`, 'src/components/Button.tsx': '' },
			{ 'tsconfig.json': `{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }` },
		);

		assert.deepStrictEqual(graph.edges.map(edge => `${edge.source} -> ${edge.target}`), ['src/app/page.tsx -> src/components/Button.tsx']);
	});

	test('a package node opens the file named after it, then doc.go, then the first that is not a test', () => {
		const node = (files: string[]) => entryFileOf({ id: 'internal/store', label: 'store', folder: 'internal', kind: 'package', files });

		assert.deepStrictEqual({
			named: node(['internal/store/a.go', 'internal/store/store.go']),
			doc: node(['internal/store/a_test.go', 'internal/store/doc.go', 'internal/store/z.go']),
			firstNonTest: node(['internal/store/a_test.go', 'internal/store/b.go']),
			file: entryFileOf({ id: 'src/a.ts', label: 'a.ts', folder: 'src' }),
		}, {
			named: 'internal/store/store.go',
			doc: 'internal/store/doc.go',
			firstNonTest: 'internal/store/b.go',
			file: 'src/a.ts',
		});
	});

	test('the exclude glob drops what the default setting names, at any depth, and keeps the rest', () => {
		const excluded = globMatcher('**/{node_modules,out,dist,.git}/**');
		const typed = globMatcher('src/**/*.d.ts');
		const nested = globMatcher('{**/{node_modules,dist}/**,**/*.gen.ts}');

		assert.deepStrictEqual({
			topLevel: excluded('node_modules/react/index.js'),
			nested: excluded('packages/ui/dist/index.js'),
			lookalike: excluded('src/outline/a.ts'),
			source: excluded('src/a.ts'),
			star: typed('src/deep/x.d.ts'),
			starMisses: typed('lib/x.d.ts'),
			nestedFirst: nested('node_modules/a.ts'),
			nestedSecond: nested('src/x.gen.ts'),
			nestedNeither: nested('src/x.ts'),
		}, {
			topLevel: true,
			nested: true,
			lookalike: false,
			source: false,
			star: true,
			starMisses: false,
			nestedFirst: true,
			nestedSecond: true,
			nestedNeither: false,
		});
	});
});
