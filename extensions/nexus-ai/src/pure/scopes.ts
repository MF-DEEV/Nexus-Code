/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The things a question can ask to have read that are not files: the pills with no path.
//
// Each one travels as a flag - on the message from the panel, on the turn that keeps the question,
// and back into the one place a question becomes a turn when it is retried. There were two of
// these and they were two booleans passed by position; with more, passing them by position is how
// a caller that counts arguments hands one the value meant for another. So they are one record
// here, and the turn keeps them as the flat fields it always had, because conversations already
// written to disk carry `codebase` and `terminal` and have to go on loading.

/** Every scope this build knows, in the order the `@` list offers them. */
export const SCOPE_IDS = ['codebase', 'terminal', 'problems', 'docs', 'git', 'web'] as const;

export type ScopeId = typeof SCOPE_IDS[number];

/** Which of them the reader asked for. A scope that is absent was not asked for. */
export type Scopes = { readonly [id in ScopeId]?: boolean };

/**
 * The scopes a message or a turn asked for, and nothing else it carries.
 *
 * `=== true` rather than truthiness: this reads what came over the wire from a webview and what
 * came back off disk, and neither is type-checked against this side. Only the ones asked for are
 * kept, so a turn built by spreading this carries no `false` it did not need.
 */
export function scopesOf(source: { readonly [id in ScopeId]?: unknown } | undefined): Scopes {
	const asked: { [id in ScopeId]?: boolean } = {};
	for (const id of SCOPE_IDS) {
		if (source?.[id] === true) {
			asked[id] = true;
		}
	}
	return asked;
}
