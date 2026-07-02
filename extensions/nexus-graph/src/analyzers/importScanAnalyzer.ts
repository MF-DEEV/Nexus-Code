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

const SOURCE_GLOB = '**/*.{ts,tsx,js,jsx,mjs,cjs}';
const RESOLVE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'];

const IMPORT_PATTERNS = [
	/\bimport\s+(?:[^'"()]*?from\s+)?['"]([^'"\n]+)['"]/g,   // import x from '...'; import '...'
	/\bexport\s+[^'"()\n]*?from\s+['"]([^'"\n]+)['"]/g,      // export { x } from '...'
	/\brequire\(\s*['"]([^'"\n]+)['"]\s*\)/g,                 // require('...')
	/\bimport\(\s*['"]([^'"\n]+)['"]\s*\)/g,                  // import('...')
];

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

function extractSpecifiers(content: string): string[] {
	const specifiers: string[] = [];
	for (const pattern of IMPORT_PATTERNS) {
		pattern.lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = pattern.exec(content)) !== null) {
			if (match[1].startsWith('.')) { // only relative specifiers resolve to workspace files
				specifiers.push(match[1]);
			}
		}
	}
	return specifiers;
}

/** Resolves a relative specifier against the set of known files. Returns undefined when unresolved. */
function resolveRelative(fromPath: string, specifier: string, knownFiles: Set<string>): string | undefined {
	const fromDir = fromPath.includes('/') ? fromPath.slice(0, fromPath.lastIndexOf('/')) : '';
	const base = normalizePath(fromDir === '' ? specifier : `${fromDir}/${specifier}`);
	if (base === undefined) {
		return undefined;
	}

	const candidates: string[] = [base];
	for (const extension of RESOLVE_EXTENSIONS) {
		candidates.push(base + extension);
	}
	// ESM-style '.js' specifiers frequently point at '.ts'/'.tsx' sources
	if (/\.(js|mjs|cjs)$/.test(base)) {
		const stem = base.replace(/\.(js|mjs|cjs)$/, '');
		candidates.push(`${stem}.ts`, `${stem}.tsx`);
	}
	for (const extension of RESOLVE_EXTENSIONS) {
		candidates.push(`${base}/index${extension}`);
	}

	for (const candidate of candidates) {
		if (knownFiles.has(candidate)) {
			return candidate;
		}
	}
	return undefined;
}

/** Collapses './' and '../' segments in a posix-style path. Returns undefined when escaping the workspace root. */
function normalizePath(rawPath: string): string | undefined {
	const output: string[] = [];
	for (const segment of rawPath.split('/')) {
		if (segment === '' || segment === '.') {
			continue;
		}
		if (segment === '..') {
			if (output.length === 0) {
				return undefined;
			}
			output.pop();
		} else {
			output.push(segment);
		}
	}
	return output.join('/');
}
