/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Drawing a ring round a few nodes and giving it a name.
//
// This is the one thing on the canvas that is not in the file and never will be: a note about the
// shape of a function rather than about any line of it. So it lives where the node positions live -
// in workspace state, keyed by what a node is rather than by the id it happens to have today -
// and the file is untouched by it.
//
// A group is its members, not a rectangle. Where it is and how big it is are worked out from the
// nodes it holds every time the canvas is drawn, which means it cannot come loose from them: no
// dragging a box off its contents, no contents drifting out of a box, and nothing to resize.

/** Bumped when the shape of what is stored changes, so an older reading is dropped rather than read. */
export const GROUPS_VERSION = 1;

export interface Group {
	/** What the ring says. Empty is allowed - a ring round something says a little on its own. */
	readonly title: string;
	/** The nodes it holds, by the key that survives the file changing under them. */
	readonly members: readonly string[];
}

/** What was remembered, if it was remembered in this shape. Anything else is not read. */
export function groupsFrom(stored: unknown): Group[] {
	if (typeof stored !== 'object' || stored === null) {
		return [];
	}
	const record = stored as { version?: unknown; groups?: unknown };
	if (record.version !== GROUPS_VERSION || !Array.isArray(record.groups)) {
		return [];
	}
	return record.groups
		.filter((one): one is { title: unknown; members: unknown } => typeof one === 'object' && one !== null)
		.map(one => ({
			title: typeof one.title === 'string' ? one.title : '',
			members: Array.isArray(one.members) ? one.members.filter((key): key is string => typeof key === 'string') : [],
		}))
		.filter(group => group.members.length > 0);
}

/**
 * The groups still worth keeping once the file has been read again. A group whose nodes have all
 * gone is a ring round nothing, and one left holding a single node is a ring round one thing -
 * neither is what anybody drew, and both would sit there until somebody cleared them by hand.
 */
export function prune(groups: readonly Group[], present: ReadonlySet<string>): Group[] {
	return groups
		.map(group => ({ title: group.title, members: group.members.filter(key => present.has(key)) }))
		.filter(group => group.members.length > 1);
}
