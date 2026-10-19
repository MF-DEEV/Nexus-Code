/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Nexus Code — dependency analyzer abstraction.
// Implementations produce a dependency graph for the current workspace and say when it went stale.
// The rest of the extension talks only to DependencyAnalyzer.

import * as vscode from 'vscode';

export { DependencyGraph, EdgeKind, GraphEdge, GraphNode } from '../pure/graph';

export interface DependencyAnalyzer {
	readonly id: string;
	/** Fires when the workspace changed in a way the last graph does not show. */
	readonly onDidInvalidate: vscode.Event<void>;
	/** `full` finds every file again rather than trusting what is known. */
	analyze(token: vscode.CancellationToken, options?: { full?: boolean }): Promise<import('../pure/graph').DependencyGraph>;
	/** The node a file is drawn as. Undefined outside the workspace. */
	nodeIdOf(uri: vscode.Uri): string | undefined;
	/** The file behind a node-style path. */
	uriOf(path: string): vscode.Uri | undefined;
}
