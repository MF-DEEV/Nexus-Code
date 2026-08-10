/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Nexus Code — v1 dependency analyzer: fast textual import scanner for JS/TS.
// Extracts import/export-from/require/dynamic-import specifiers with regexes and
// resolves relative specifiers against the set of discovered workspace files
// (extension probing + index files), without hitting the filesystem per candidate.
// Known limitations (fine for v1): no tsconfig path aliases, no package deps.

import * as vscode from 'vscode';
import { DependencyAnalyzer, DependencyGraph, GraphEdge, GraphNode } from './dependencyAnalyzer';
import { extractSpecifiers, resolveRelative } from '../pure/resolve';

const SOURCE_GLOB = '**/*.{ts,tsx,js,jsx,mjs,cjs}';

export class ImportScanAnalyzer implements DependencyAnalyzer {

	readonly id = 'import-scan';

	async analyze(token: vscode.CancellationToken): Promise<DependencyGraph> {
		const configuration = vscode.workspace.getConfiguration('nexusGraph');
		const maxFiles = configuration.get<number>('maxFiles', 2000);
		const exclude = configuration.get<string>('exclude', '**/{node_modules,out,dist,build,.build,.git,coverage,.next,.vscode-test}/**');

		const uris = await vscode.workspace.findFiles(SOURCE_GLOB, exclude, maxFiles + 1);
		const truncated = uris.length > maxFiles;
		const scanUris = truncated ? uris.slice(0, maxFiles) : uris;

		const relPathByUri = new Map<vscode.Uri, string>();
		const knownFiles = new Set<string>();
		for (const uri of scanUris) {
			const relPath = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/');
			relPathByUri.set(uri, relPath);
			knownFiles.add(relPath);
		}

		const decoder = new TextDecoder();
		const edgeKeys = new Set<string>();
		const edges: GraphEdge[] = [];

		for (const [uri, fromPath] of relPathByUri) {
			if (token.isCancellationRequested) {
				break;
			}
			let content: string;
			try {
				content = decoder.decode(await vscode.workspace.fs.readFile(uri));
			} catch {
				continue; // unreadable file — skip
			}
			for (const specifier of extractSpecifiers(content)) {
				const target = resolveRelative(fromPath, specifier, knownFiles);
				if (target && target !== fromPath) {
					const key = `${fromPath}|${target}`;
					if (!edgeKeys.has(key)) {
						edgeKeys.add(key);
						edges.push({ source: fromPath, target });
					}
				}
			}
		}

		const nodes: GraphNode[] = [...knownFiles].map(relPath => ({
			id: relPath,
			label: relPath.split('/').pop() ?? relPath,
			folder: relPath.includes('/') ? relPath.slice(0, relPath.indexOf('/')) : '.',
		}));

		return { nodes, edges, truncated };
	}
}
