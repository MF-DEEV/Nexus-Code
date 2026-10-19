/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { buildGraph } from '../buildGraph';
import { extractGo, goModulePath } from '../languages/go';
import { languageOf } from '../languages';
import { ExtractedFile } from '../languages/types';
import { buildViewModel, DEFAULT_VIEW_REQUEST } from '../view';

suite('Nexus Graph - Go imports', () => {

	test('reads single imports and blocks, with aliases, dots and blanks, and nothing in a comment or a string', () => {
		const source = [
			'package main',
			'',
			'import "fmt"',
			'import store "example.com/app/internal/store"',
			'import (',
			'\t"os"',
			'\t. "example.com/app/internal/dsl" // dot import',
			'\t_ "example.com/app/internal/driver"',
			'\t// "example.com/app/commented"',
			'\traw `example.com/app/raw`',
			')',
			'',
			'var s = "import \\"example.com/app/in_string\\""',
			'/* import "example.com/app/block" */',
			'type T struct { F string `json:"import"` }',
		].join('\n');

		assert.deepStrictEqual(extractGo(source).imports.map(raw => raw.specifier), [
			'fmt',
			'example.com/app/internal/store',
			'os',
			'example.com/app/internal/dsl',
			'example.com/app/internal/driver',
			'example.com/app/raw',
		]);
		assert.strictEqual(goModulePath('// comment\nmodule example.com/app\n\ngo 1.22\n'), 'example.com/app');
	});

	test('a package is one node for its directory, and an import under a go.mod names it', () => {
		const sources: Record<string, string> = {
			'cmd/server/main.go': 'package main\nimport (\n"example.com/app/internal/store"\n"github.com/lib/pq"\n)',
			'internal/store/store.go': 'package store\nimport "example.com/app/internal/model"',
			'internal/store/store_test.go': 'package store\nimport "testing"',
			'internal/model/user.go': 'package model',
			'internal/model/order.go': 'package model\nimport "example.com/app/internal/store"',
			'tools/gen/main.go': 'package main\nimport "example.com/tools/lib"',
			'tools/lib/lib.go': 'package lib',
		};
		const extracted = new Map<string, ExtractedFile>(Object.entries(sources).map(([path, content]) => [path, languageOf(path)!.extract(content, path)]));
		const graph = buildGraph({
			files: new Set(Object.keys(sources)),
			configs: new Map([['go.mod', 'module example.com/app\n'], ['tools/go.mod', 'module example.com/tools\n']]),
			extracted,
		}, { truncated: false, skippedFiles: 0 });

		assert.deepStrictEqual({
			nodes: graph.nodes.map(node => `${node.id} (${node.kind ?? 'file'}: ${node.files?.length ?? 1})`),
			edges: graph.edges.map(edge => `${edge.source} -> ${edge.target}`).sort(),
		}, {
			nodes: [
				'cmd/server (package: 1)',
				'internal/model (package: 2)',
				'internal/store (package: 2)',
				'tools/gen (package: 1)',
				'tools/lib (package: 1)',
			],
			edges: [
				'cmd/server -> internal/store',
				'internal/model -> internal/store',
				'internal/store -> internal/model',
				'tools/gen -> tools/lib',
			],
		});
	});

	test('a folder of too many packages collapses a package with packages below it into one box, not two of one id', () => {
		const sources: Record<string, string> = {
			'pkg/api/api.go': 'package api\nimport "example.com/m/pkg/auth"',
			'pkg/auth/auth.go': 'package auth\nimport "example.com/m/pkg/auth/jwt"',
			'pkg/auth/jwt/jwt.go': 'package jwt\nimport "example.com/m/pkg/db"',
			'pkg/db/db.go': 'package db',
		};
		const extracted = new Map<string, ExtractedFile>(Object.entries(sources).map(([path, content]) => [path, languageOf(path)!.extract(content, path)]));
		const graph = buildGraph({ files: new Set(Object.keys(sources)), configs: new Map([['go.mod', 'module example.com/m\n']]), extracted }, { truncated: false, skippedFiles: 0 });
		const model = buildViewModel(graph, { ...DEFAULT_VIEW_REQUEST, scope: 'pkg', maxDrawn: 2 });

		assert.deepStrictEqual(model.nodes.map(node => `${node.id}${node.kind === 'module' ? ` (${node.fileCount})` : ''}`).sort(), ['pkg/api', 'pkg/auth (2)', 'pkg/db']);
	});

	test('in the root scope a package named like a top-level folder joins that folder\'s chip', () => {
		const sources: Record<string, string> = {
			'main.go': 'package main\nimport "example.com/m/a"',
			'a/a.go': 'package a\nimport "example.com/m/a/b"',
			'a/b/b.go': 'package b',
		};
		const extracted = new Map<string, ExtractedFile>(Object.entries(sources).map(([path, content]) => [path, languageOf(path)!.extract(content, path)]));
		const graph = buildGraph({ files: new Set(Object.keys(sources)), configs: new Map([['go.mod', 'module example.com/m\n']]), extracted }, { truncated: false, skippedFiles: 0 });
		const model = buildViewModel(graph, { ...DEFAULT_VIEW_REQUEST, scope: '.', showDetached: true });

		assert.deepStrictEqual({
			nodes: model.nodes.map(node => `${node.id}${node.kind === 'module' ? ` (${node.fileCount})` : ''}`).sort(),
			edges: model.edges.map(edge => `${edge.source} -> ${edge.target}`),
		}, { nodes: ['(root)', 'a (2)'], edges: ['(root) -> a'] });
	});
});
