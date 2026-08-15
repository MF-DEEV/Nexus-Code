/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CatalogEntry, CatalogFilter, CatalogVariant, recommendedTag, searchCatalog } from './catalog';

export interface LibraryEntry {
	readonly name: string;
	readonly description: string;
	readonly family: string;
	readonly purpose: string;
	readonly capabilities: readonly string[];
	readonly sizes: readonly string[];
	readonly pulls?: number;
	readonly updated?: string;
	readonly chats: boolean;
	readonly recommended: string;
	readonly installed: readonly string[];
	readonly variants?: readonly CatalogVariant[];
}

export interface LibraryProgress {
	readonly model: string;
	readonly status: string;
	readonly completed?: number;
	readonly total?: number;
}

export interface LibrarySettled {
	readonly model: string;
	readonly error?: string;
	readonly cancelled?: boolean;
}

export interface LibraryState {
	readonly loading: boolean;
	readonly note: string;
	readonly query: string;
	readonly filter: CatalogFilter;
	readonly total: number;
	readonly entries: readonly LibraryEntry[];
	readonly chosen: string;
	readonly pulling?: LibraryProgress;
	readonly settled?: LibrarySettled;
}

export interface LibraryInput {
	readonly entries: readonly CatalogEntry[];
	readonly source: 'site' | 'cache' | 'bundled';
	readonly error?: string;
	readonly loading: boolean;
	readonly query: string;
	readonly filter: CatalogFilter;
	readonly installed: readonly string[];
	readonly variants: ReadonlyMap<string, readonly CatalogVariant[]>;
	readonly chosen: string;
	readonly pulling?: LibraryProgress;
	readonly settled?: LibrarySettled;
}

export function installedTagsOf(name: string, installed: readonly string[]): string[] {
	return installed.filter(one => one === name || one.startsWith(`${name}:`));
}

export function noteFor(input: Pick<LibraryInput, 'entries' | 'source' | 'error' | 'loading'>): string {
	if (input.loading && input.entries.length === 0) {
		return 'Asking ollama.com what it has…';
	}
	const count = `${input.entries.length} model${input.entries.length === 1 ? '' : 's'}`;
	switch (input.source) {
		case 'site':
			return `${count} from ollama.com`;
		case 'cache':
			return input.error
				? `${count} from the last time ollama.com answered — ${input.error}`
				: `${count} from ollama.com`;
		case 'bundled':
			return input.error
				? `${count} Nexus Code knows of — ollama.com could not be reached (${input.error})`
				: `${count} Nexus Code knows of — browsing online is off`;
	}
}

export function libraryState(input: LibraryInput): LibraryState {
	return {
		loading: input.loading,
		note: noteFor(input),
		query: input.query,
		filter: input.filter,
		total: input.entries.length,
		chosen: input.chosen,
		pulling: input.pulling,
		settled: input.settled,
		entries: searchCatalog(input.entries, input.query, input.filter).map(entry => ({
			name: entry.name,
			description: entry.description,
			family: entry.family,
			purpose: entry.purpose,
			capabilities: entry.capabilities,
			sizes: entry.sizes,
			pulls: entry.pulls,
			updated: entry.updated,
			chats: entry.chats,
			recommended: recommendedTag(entry),
			installed: installedTagsOf(entry.name, input.installed),
			variants: input.variants.get(entry.name),
		})),
	};
}
