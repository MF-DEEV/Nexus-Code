/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Which server a tool belongs to, carried in its name.
//
// The same argument `qualify` in `cloud.ts` makes about models: two servers both offering `search`
// means a model that answered `search` has answered about nothing, and the panel has to guess.
// Guessing here runs a tool on the wrong server, so it is not done - the server is written into
// the name and split back out of it.
//
// The separator is a double underscore because the tool name has to survive the wires: they accept
// `^[a-zA-Z0-9_-]{1,64}$`, which rules out the `/` and `.` used elsewhere in this product. Sixty
// four characters is also a real limit rather than a generous one - a server named after a repo
// plus a tool named after an operation passes it easily - so a name that would not fit is shortened
// on the server half and given a hash of the whole, because two shortened names that collide are
// the same failure as two unqualified ones.

export const SEPARATOR = '__';

/** The most characters a tool name may run to on the wires that take one. */
export const NAME_LIMIT = 64;

const SAFE = /[^a-zA-Z0-9_-]/g;

/** What may be used as a server id here. A server whose id would not split back is refused. */
export function usableServerId(server: string): boolean {
	return server.length > 0 && !server.includes(SEPARATOR);
}

function tidy(part: string): string {
	return part.replace(SAFE, '_');
}

/**
 * A short, stable mark for a name that had to be shortened. Not a cryptographic hash and not
 * pretending to be one - it exists so two names shortened to the same stem stay different.
 */
function mark(text: string): string {
	let hash = 0x811c9dc5;
	for (let at = 0; at < text.length; at++) {
		hash ^= text.charCodeAt(at);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash.toString(36).padStart(7, '0').slice(-4);
}

/** `filesystem` + `read_file` becomes `filesystem__read_file`. */
export function qualifyTool(server: string, tool: string): string {
	const full = `${tidy(server)}${SEPARATOR}${tidy(tool)}`;
	return full.length <= NAME_LIMIT ? full : fitToolName(server, tool);
}

/**
 * The same name, shortened to fit. The tool half is kept whole wherever it can be, because that is
 * the half the model reasons about; the server half is what gives way, and the mark of the full
 * name is what keeps two shortened ones apart.
 */
export function fitToolName(server: string, tool: string): string {
	const cleanServer = tidy(server);
	const cleanTool = tidy(tool);
	const suffix = `${SEPARATOR}${mark(`${cleanServer}${SEPARATOR}${cleanTool}`)}`;
	const room = NAME_LIMIT - suffix.length - SEPARATOR.length;
	const toolRoom = Math.min(cleanTool.length, Math.max(1, room - 1));
	const serverRoom = Math.max(1, room - toolRoom);
	return `${cleanServer.slice(0, serverRoom)}${SEPARATOR}${cleanTool.slice(0, toolRoom)}${suffix}`;
}

/**
 * The same name, made different from another server's.
 *
 * `tidy` folds everything outside `[a-zA-Z0-9_-]` to an underscore, and a server id is
 * `${collection}.${name}`, so two servers named `github mcp` and `github.mcp` in one mcp.json
 * qualify to exactly the same thing - and `fitToolName` does not separate them either, because its
 * mark is taken of the *tidied* name and so is equally the same. This one marks the raw id, which
 * is the only thing about them that still differs.
 */
export function distinctToolName(server: string, tool: string): string {
	const suffix = `${SEPARATOR}${mark(server)}`;
	const full = `${tidy(server)}${SEPARATOR}${tidy(tool)}${suffix}`;
	return full.length <= NAME_LIMIT ? full : `${fitToolName(server, tool).slice(0, NAME_LIMIT - suffix.length)}${suffix}`;
}

export interface SplitName {
	readonly server: string;
	readonly tool: string;
}

/**
 * The server and the tool back out of a qualified name.
 *
 * Split on the *first* separator, because a tool name may contain one and a server id may not -
 * that asymmetry is what `usableServerId` exists to hold. A name with no separator is not
 * qualified and has no server, which the caller resolves against what is offered rather than
 * guessing here.
 */
export function splitToolName(name: string): SplitName {
	const at = name.indexOf(SEPARATOR);
	if (at <= 0) {
		return { server: '', tool: name };
	}
	return { server: name.slice(0, at), tool: name.slice(at + SEPARATOR.length) };
}
