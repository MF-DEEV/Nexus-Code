/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The graph data model. Free of vscode so both the analyzer and the query layer can share it
// and the query layer stays unit testable.

/** Which syntax produced an edge. */
export type EdgeKind = 'import' | 'export-from' | 'require' | 'dynamic';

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
	readonly kind: EdgeKind;
	/** The specifier as written in the source, e.g. './repo'. */
	readonly specifier: string;
}

export interface DependencyGraph {
	readonly nodes: GraphNode[];
	readonly edges: GraphEdge[];
	/** True when the workspace had more source files than the configured limit. */
	readonly truncated: boolean;
}
