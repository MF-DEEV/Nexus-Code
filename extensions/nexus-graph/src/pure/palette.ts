/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

export const FOLDER_SLOT_COUNT = 4;

export const NEUTRAL_SLOT = -1;

export interface FolderTally {
	readonly folder: string;
	readonly count: number;
}

export function assignFolderSlots(tallies: readonly FolderTally[]): Map<string, number> {
	const ranked = [...tallies].sort((a, b) => b.count - a.count || a.folder.localeCompare(b.folder));
	const slots = new Map<string, number>();
	for (let index = 0; index < ranked.length; index++) {
		slots.set(ranked[index].folder, index < FOLDER_SLOT_COUNT ? index : NEUTRAL_SLOT);
	}
	return slots;
}

export function tallyFolders(entries: readonly { readonly folder: string }[]): FolderTally[] {
	const counts = new Map<string, number>();
	for (const entry of entries) {
		counts.set(entry.folder, (counts.get(entry.folder) ?? 0) + 1);
	}
	return [...counts.entries()]
		.map(([folder, count]) => ({ folder, count }))
		.sort((a, b) => b.count - a.count || a.folder.localeCompare(b.folder));
}
