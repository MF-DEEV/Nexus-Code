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

/**
 * The sign-in page a consented server opens next, by its host, so upstream's link protection
 * ("Do you want Nexus Code to open the external website?") does not ask about the page the reader
 * just asked for either. One page, once, for the same while.
 */
const pages = new Map<string, number>();

export function allowMcpSignInPage(authority: string, now = Date.now()): void {
	pages.set(authority.toLowerCase(), now + CONSENT_MS);
}

/** Whether this link is the sign-in page a consented server is opening. Spent by asking. */
export function takeMcpSignInPage(authority: string, now = Date.now()): boolean {
	const key = authority.toLowerCase();
	const until = pages.get(key);
	if (until === undefined) {
		return false;
	}
	pages.delete(key);
	return until > now;
}
