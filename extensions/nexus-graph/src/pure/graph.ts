/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The graph data model. Free of vscode so both the analyzer and the query layer can share it
// and the query layer stays unit testable.

/** Which syntax produced an edge. `mod` and `use` are Rust's module declaration and use path. */
export type EdgeKind = 'import' | 'export-from' | 'require' | 'dynamic' | 'mod' | 'use';

export interface GraphNode {
	/** Workspace-relative path with forward slashes — stable node identity. */
	readonly id: string;
	/** Basename shown as the node label. */
	readonly label: string;
	/** Top-level folder, used for grouping/coloring. */
	readonly folder: string;
	/** A Go package is one node for its whole directory; everything else is a file. Absent means file. */
	readonly kind?: 'file' | 'package';
	/** The files a package node stands for, sorted. Only set on packages. */
	readonly files?: readonly string[];
}

export interface GraphEdge {
	readonly source: string;
	readonly target: string;
	readonly kind: EdgeKind;
	/** The specifier as written in the source, e.g. './repo'. */
	readonly specifier: string;
	/** True when every import behind this edge is for types alone (`import type`, `if TYPE_CHECKING:`). */
	readonly typeOnly?: boolean;
}

export interface DependencyGraph {
	readonly nodes: GraphNode[];
	readonly edges: GraphEdge[];
	/** True when the workspace had more source files than the configured limit. */
	readonly truncated: boolean;
	/** How many source files the limit left out; 0 when nothing was. */
	readonly skippedFiles?: number;
}
