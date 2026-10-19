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
import { resolveRelative } from '../pure/resolve';
import { extractJavaScript } from '../pure/languages/javascript';

const SOURCE_GLOB = '**/*.{ts,tsx,js,jsx,mjs,cjs}';

/** How many files to read at once. Each read is an RPC, so serial reads dominate the analysis. */
const READ_CONCURRENCY = 64;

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
		const edgeByKey = new Map<string, GraphEdge>();

		// Every read crosses the extension host boundary, so reading one file at a time makes a
		// large workspace take tens of seconds. Batched, the same work is a fraction of that.
		const entries = [...relPathByUri];
		for (let start = 0; start < entries.length; start += READ_CONCURRENCY) {
			if (token.isCancellationRequested) {
				break;
			}
			const batch = entries.slice(start, start + READ_CONCURRENCY);
			const contents = await Promise.all(batch.map(async ([uri]) => {
				try {
					return decoder.decode(await vscode.workspace.fs.readFile(uri));
				} catch {
					return undefined; // unreadable file — skip
				}
			}));

			for (let index = 0; index < batch.length; index++) {
				const content = contents[index];
				if (content === undefined) {
					continue;
				}
				const fromPath = batch[index][1];
				for (const { specifier, kind, typeOnly } of extractJavaScript(content).imports) {
					const target = specifier.startsWith('.') ? resolveRelative(fromPath, specifier, knownFiles) : undefined;
					if (target && target !== fromPath) {
						const key = `${fromPath}|${target}`;
						const existing = edgeByKey.get(key);
						if (!existing) {
							edgeByKey.set(key, { source: fromPath, target, kind, specifier, typeOnly });
						} else if (existing.typeOnly && !typeOnly) {
							edgeByKey.set(key, { ...existing, typeOnly: false });
						}
					}
				}
			}
		}

		const nodes: GraphNode[] = [...knownFiles].map(relPath => ({
			id: relPath,
			label: relPath.split('/').pop() ?? relPath,
			folder: relPath.includes('/') ? relPath.slice(0, relPath.indexOf('/')) : '.',
		}));

		return { nodes, edges: [...edgeByKey.values()], truncated };
	}
}
