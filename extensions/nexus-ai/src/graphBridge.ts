/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Reaching the dependency graph extension. Both extensions declare extensionKind "ui", so they
// share one extension host and this hands over a real object reference rather than a JSON copy.

import * as vscode from 'vscode';
import { NexusGraphApi, NexusGraphExports } from './api/nexusGraph';

/** The identity the extension host knows it by: publisher + name, lowercased. */
const GRAPH_EXTENSION_ID = 'nexus-code.nexus-graph';

export type GraphUnavailable = 'disabled' | 'incompatible' | 'failed';

let cached: NexusGraphApi | undefined;

/**
 * The graph API, activating the extension if needed.
 *
 * Never reads `.exports` directly: it throws — not returns undefined — while the extension is
 * inactive, and inactive is the normal state, since the graph only activates when its view is
 * opened, a debug session starts, or one of its commands runs. Resolved lazily per request so
 * that merely opening the chat panel does not trigger a workspace-wide import scan.
 */
export async function getGraphApi(): Promise<NexusGraphApi | GraphUnavailable> {
	if (cached) {
		return cached;
	}

	const extension = vscode.extensions.getExtension<NexusGraphExports>(GRAPH_EXTENSION_ID);
	if (!extension) {
		return 'disabled'; // the user can disable a built-in extension, and then this is silent
	}

	try {
		const exports = await extension.activate();
		const api = exports.getAPI(1);
		cached = api;
		return api;
	} catch (error) {
		// getAPI throws for a version it does not implement; activate() can fail outright.
		return error instanceof Error && /API version/i.test(error.message) ? 'incompatible' : 'failed';
	}
}

export function describeGraphUnavailable(reason: GraphUnavailable): string {
	switch (reason) {
		case 'disabled':
			return 'The Nexus Graph extension is disabled, so the dependency graph cannot be filtered.';
		case 'incompatible':
			return 'The Nexus Graph extension speaks a different API version than this panel expects.';
		default:
			return 'The Nexus Graph extension failed to start.';
	}
}

/** Test seam: the cached reference would otherwise outlive a window reload in tests. */
export function resetGraphApiCache(): void {
	cached = undefined;
}
