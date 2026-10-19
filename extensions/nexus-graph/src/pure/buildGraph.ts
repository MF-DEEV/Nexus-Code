/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// From what was read out of each file to the graph: every import resolved by its language, edges
// merged per pair of nodes. Runs over the whole workspace on every change, so it touches no disk.

import { DependencyGraph, GraphEdge, GraphNode } from './graph';
import { languageOf } from './languages';
import { baseOf, LanguageSupport, Project, Resolver } from './languages/types';

export interface BuildOptions {
	readonly truncated: boolean;
	readonly skippedFiles: number;
}

/** The node a source file is drawn as: itself, or its package for a language that has them. */
export function nodeIdOfPath(path: string): string {
	return languageOf(path)?.nodeOf?.(path) ?? path;
}

export function buildGraph(project: Project, options: BuildOptions): DependencyGraph {
	const membersByNode = new Map<string, string[]>();
	const packageNodes = new Set<string>();
	for (const path of project.files) {
		const language = languageOf(path);
		const nodeId = language?.nodeOf?.(path) ?? path;
		if (language?.nodeOf) {
			packageNodes.add(nodeId);
		}
		const members = membersByNode.get(nodeId);
		if (members) {
			members.push(path);
		} else {
			membersByNode.set(nodeId, [path]);
		}
	}

	const resolvers = new Map<LanguageSupport, Resolver>();
	const edgeByKey = new Map<string, GraphEdge>();
	for (const [path, extracted] of project.extracted) {
		const language = languageOf(path);
		if (!language || !project.files.has(path)) {
			continue;
		}
		let resolve = resolvers.get(language);
		if (!resolve) {
			resolve = language.createResolver(project);
			resolvers.set(language, resolve);
		}
		const source = nodeIdOfPath(path);
		for (const raw of extracted.imports) {
			for (const targetPath of resolve(path, raw)) {
				const target = nodeIdOfPath(targetPath);
				if (target === source || !membersByNode.has(target)) {
					continue;
				}
				const key = `${source}|${target}`;
				const existing = edgeByKey.get(key);
				if (!existing) {
					edgeByKey.set(key, { source, target, kind: raw.kind, specifier: raw.specifier, typeOnly: raw.typeOnly });
				} else if (existing.typeOnly && !raw.typeOnly) {
					edgeByKey.set(key, { ...existing, typeOnly: false });
				}
			}
		}
	}

	const nodes: GraphNode[] = [...membersByNode.keys()].sort().map(id => {
		const node: GraphNode = {
			id,
			label: baseOf(id),
			folder: id.includes('/') ? id.slice(0, id.indexOf('/')) : '.',
		};
		return packageNodes.has(id) ? { ...node, kind: 'package', files: membersByNode.get(id)!.sort() } : node;
	});

	return { nodes, edges: [...edgeByKey.values()], truncated: options.truncated, skippedFiles: options.skippedFiles };
}

/**
 * The file that opens for a node: the file itself, or for a package the file named after its
 * directory, then `doc.go`, then the first that is not a test.
 */
export function entryFileOf(node: GraphNode): string {
	const files = node.files;
	if (!files || files.length === 0) {
		return node.id;
	}
	const named = (name: string) => files.find(file => baseOf(file) === name);
	return named(`${baseOf(node.id)}.go`) ?? named('doc.go') ?? files.find(file => !/_test\.go$/.test(file)) ?? files[0];
}
