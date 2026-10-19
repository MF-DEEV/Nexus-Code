/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// NEXUS PATCH

/**
 * The servers the reader has just asked to connect, from the MCP window: Connect in the catalogue,
 * Sign In or Try Again on a server's card.
 *
 * Upstream asks "The MCP Server Definition 'x' wants to authenticate to y" before it opens the
 * browser, which is right for a server that starts on its own - and a second question about the
 * click the reader just made, for one they asked for by name. That click is the consent, so the
 * sign-in it leads to goes straight to the browser. Taken once, and only for a while: a server
 * that asks again later, unprompted, is asked about as upstream asks.
 */
const consented = new Map<string, number>();

/** How long a click stands as consent: long enough for a server to start and ask, no longer. */
const CONSENT_MS = 2 * 60 * 1000;

export function consentToMcpSignIn(serverDefinitionId: string, now = Date.now()): void {
	consented.set(serverDefinitionId, now + CONSENT_MS);
}

/** Whether the reader asked for this server's sign-in just now. Spent by asking. */
export function takeMcpSignInConsent(serverDefinitionId: string, now = Date.now()): boolean {
	const until = consented.get(serverDefinitionId);
	consented.delete(serverDefinitionId);
	return until !== undefined && until > now;
}
