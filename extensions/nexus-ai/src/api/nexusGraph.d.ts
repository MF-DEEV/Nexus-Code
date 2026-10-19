/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The contract nexus-graph exposes to other built-in extensions through its activate() return
// value. Both extensions declare extensionKind "ui", so they share one extension host and this
// hands over real object references rather than a JSON round trip.
//
// This file is duplicated in extensions/nexus-ai/src/api; build/nexus/check-api-copies.ts fails
// the build if the two drift apart.

import type { Event, Uri } from 'vscode';

export type EdgeKind = 'import' | 'export-from' | 'require' | 'dynamic' | 'mod' | 'use';

export interface GraphNodeDto {
	readonly id: string;
	readonly label: string;
	readonly folder: string;
	/** A Go package is one node for its directory; absent means a file. */
	readonly kind?: 'file' | 'package';
	/** The files a package node stands for. */
	readonly files?: readonly string[];
}

export interface GraphEdgeDto {
	readonly source: string;
	readonly target: string;
	readonly kind: EdgeKind;
	readonly specifier: string;
	/** Every import behind the edge is for types alone. */
	readonly typeOnly?: boolean;
}

export interface DependencyGraphDto {
	readonly nodes: readonly GraphNodeDto[];
	readonly edges: readonly GraphEdgeDto[];
	readonly truncated: boolean;
	readonly skippedFiles?: number;
}

export interface GraphFilterDto {
	/** Substring terms matched against node ids. Never node ids from outside the graph. */
	readonly include: readonly string[];
	readonly exclude?: readonly string[];
	readonly expand?: { readonly dependencies?: number; readonly dependents?: number };
	readonly label: string;
}

/** Why a filter was not applied. A refused filter leaves the view untouched. */
export type FilterRefusalDto = 'no-terms' | 'no-matches' | 'over-match';

export interface NexusGraphApi {
	readonly apiVersion: 1;
	/** The current graph, analysing the workspace if it has not been analysed yet. */
	getGraph(options?: { refresh?: boolean }): Promise<DependencyGraphDto>;
	/** Dims everything outside the filter. Returns the refusal when the filter was meaningless. */
	applyFilter(filter: GraphFilterDto): Promise<{ matched: number; refused?: FilterRefusalDto }>;
	clearFilter(): Promise<void>;
	revealNode(id: string): Promise<void>;
	/**
	 * The node a file is drawn as, when the graph has one for it: the file's own id, prefixed by its
	 * folder's name in a multi-root workspace, or its package for a Go file. Compute ids this way,
	 * never from `asRelativePath`.
	 */
	nodeIdOf(uri: Uri): string | undefined;
	readonly onDidChangeGraph: Event<void>;
}

export interface NexusGraphExports {
	/** Throws for an unknown version rather than handing back a shape the caller cannot read. */
	getAPI(version: 1): NexusGraphApi;
}
