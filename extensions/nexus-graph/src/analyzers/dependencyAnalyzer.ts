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

export { DependencyGraph, EdgeKind, GraphEdge, GraphNode } from '../pure/graph';

export interface DependencyAnalyzer {
	readonly id: string;
	analyze(token: vscode.CancellationToken): Promise<import('../pure/graph').DependencyGraph>;
}
