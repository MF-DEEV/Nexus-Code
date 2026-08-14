/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Reaching the Blueprint extension. Both extensions declare extensionKind "ui", so they share one
// extension host and this hands over a real object reference rather than a JSON copy.

import * as vscode from 'vscode';
import { NexusBlueprintApi, NexusBlueprintExports } from './api/nexusBlueprint';

/** The identity the extension host knows it by: publisher + name, lowercased. */
const BLUEPRINT_EXTENSION_ID = 'nexus-code.nexus-blueprint';

export type BlueprintUnavailable = 'disabled' | 'incompatible' | 'failed';

let cached: NexusBlueprintApi | undefined;

/**
 * The Blueprint API, activating the extension if needed.
 *
 * Never reads `.exports` directly: it throws - not returns undefined - while the extension is
 * inactive, and inactive is the normal state, since the Blueprint only activates when its canvas
 * is opened or one of its commands runs.
 */
export async function getBlueprintApi(): Promise<NexusBlueprintApi | BlueprintUnavailable> {
	if (cached) {
		return cached;
	}

	const extension = vscode.extensions.getExtension<NexusBlueprintExports>(BLUEPRINT_EXTENSION_ID);
	if (!extension) {
		return 'disabled'; // the user can disable a built-in extension, and then this is silent
	}

	try {
		const exports = await extension.activate();
		cached = exports.getAPI(1);
		return cached;
	} catch (error) {
		// getAPI throws for a version it does not implement; activate() can fail outright.
		return error instanceof Error && /API version/i.test(error.message) ? 'incompatible' : 'failed';
	}
}

export function describeBlueprintUnavailable(reason: BlueprintUnavailable): string {
	switch (reason) {
		case 'disabled':
			return 'The Nexus Blueprint extension is disabled, so a function cannot be changed on its graph.';
		case 'incompatible':
			return 'The Nexus Blueprint extension speaks a different API version than this panel expects.';
		default:
			return 'The Nexus Blueprint extension failed to start.';
	}
}

/** Test seam: the cached reference would otherwise outlive a window reload in tests. */
export function resetBlueprintApiCache(): void {
	cached = undefined;
}
