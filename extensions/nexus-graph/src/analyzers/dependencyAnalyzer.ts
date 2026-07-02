/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Nexus Code — dependency analyzer abstraction.
// Implementations produce a file-level dependency graph for the current workspace.
// The rest of the extension talks only to DependencyAnalyzer, so richer analyzers
// (TypeScript Compiler API with tsconfig path aliases, tree-sitter for other
// languages) can be swapped in without touching the view layer.

import * as vscode from 'vscode';

export interface GraphNode {
	/** Workspace-relative path with forward slashes — stable node identity. */
	readonly id: string;
	/** Basename shown as the node label. */
	readonly label: string;
	/** Top-level folder, used for grouping/coloring. */
	readonly folder: string;
}

export interface GraphEdge {
	readonly source: string;
	readonly target: string;
}

export interface DependencyGraph {
	readonly nodes: GraphNode[];
	readonly edges: GraphEdge[];
	/** True when the workspace had more source files than the configured limit. */
	readonly truncated: boolean;
}

export interface DependencyAnalyzer {
	readonly id: string;
	analyze(token: vscode.CancellationToken): Promise<DependencyGraph>;
}
