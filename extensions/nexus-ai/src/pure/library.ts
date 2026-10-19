/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CatalogEntry, CatalogFilter, CatalogVariant, recommendedTag, searchCatalog, STARTING_POINTS, startingPoints } from './catalog';
import { CLOUD_SERVICES, CloudConnectionState, isModelService, qualify, serviceOf } from './cloud';
import { contextLabel } from './models';

/** Which half of the library is on screen. The local one, because that is what this editor is. */
export type LibraryTab = 'local' | 'cloud';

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
	/** One of the models a newcomer is pointed at: its card is framed, labelled and drawn first. */
	readonly suggested: boolean;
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

/** One model a connected service can answer with, as the card lists it. */
export interface LibraryCloudModel {
	/** Qualified, so clicking it needs no second lookup: `anthropic/claude-opus-5`. */
	readonly name: string;
	readonly title: string;
	readonly blurb: string;
	readonly context: string;
	readonly chosen: boolean;
}

/** One card in the Cloud tab: a service, whether it is on, and what it offers if it is. */
export interface LibraryService {
	readonly id: string;
	readonly title: string;
	readonly family: string;
	/** `key` wants a credential typed into the card; `cli` wants a program on this machine. */
	readonly kind: string;
	readonly blurb: string;
	/** What the empty key field should say, or for a command service, the command it looks for. */
	readonly hint: string;
	/** Where to go and get a key. Said in words: a card cannot open a browser for you. */
	readonly where: string;
	readonly baseUrl: string;
	/** True where the reader may point it somewhere else. */
	readonly openBaseUrl: boolean;
	readonly connected: boolean;
	readonly busy: boolean;
	readonly detail: string;
	readonly error: string;
	readonly models: readonly LibraryCloudModel[];
}

export interface LibraryState {
	readonly loading: boolean;
	readonly note: string;
	readonly query: string;
	readonly filter: CatalogFilter;
	readonly tab: string;
	readonly total: number;
	readonly entries: readonly LibraryEntry[];
	readonly services: readonly LibraryService[];
	readonly chosen: string;
	readonly pulling?: LibraryProgress;
	readonly settled?: LibrarySettled;
	/** The card at the top of On This Machine: the model next edit runs on, and what has become of it. */
	readonly nextEdit?: LibraryNextEdit;
}

/** What the next-edit card shows. Absent where nothing is known yet about what is installed. */
export interface LibraryNextEdit {
	/** Exactly what Install pulls. */
	readonly model: string;
	readonly size: string;
	readonly installed: boolean;
	/** Installed and answering: not switched off with `nexusAi.nextEdit.useInstalledModel`. */
	readonly on: boolean;
}

export interface LibraryInput {
	readonly entries: readonly CatalogEntry[];
	readonly source: 'site' | 'cache' | 'bundled';
	readonly error?: string;
	readonly loading: boolean;
	readonly query: string;
	readonly filter: CatalogFilter;
	readonly tab: LibraryTab;
	readonly installed: readonly string[];
	readonly variants: ReadonlyMap<string, readonly CatalogVariant[]>;
	readonly connections: readonly CloudConnectionState[];
	readonly chosen: string;
	readonly pulling?: LibraryProgress;
	readonly settled?: LibrarySettled;
	readonly nextEdit?: LibraryNextEdit;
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

/**
 * The Cloud tab's cards: every service there is, in the order the catalogue names them, each
 * carrying whatever has become of it.
 *
 * Every service is listed whether or not it is connected, because the card *is* how it is
 * connected - a tab that showed only what is already on would open empty and say nothing about how
 * to change that. A service with no state yet reads as one that has never been touched, which is
 * exactly what it is.
 */
export function servicesFor(connections: readonly CloudConnectionState[], chosen: string): LibraryService[] {
	return CLOUD_SERVICES.map(service => {
		const state = connections.find(one => one.service === service.id);
		const models = state?.models ?? service.models;
		return {
			id: service.id,
			title: service.title,
			family: service.family,
			kind: service.kind,
			blurb: service.blurb,
			hint: service.kind === 'cli' ? service.command : service.keyHint,
			where: service.keyUrl,
			baseUrl: state?.baseUrl || service.baseUrl,
			openBaseUrl: service.openBaseUrl,
			connected: state?.connected ?? false,
			busy: state?.busy ?? false,
			detail: state?.detail ?? '',
			error: state?.error ?? '',
			models: models.map(model => {
				const name = qualify(service.id, model.id);
				return {
					name,
					title: model.title,
					blurb: model.blurb,
					context: contextLabel(model.contextTokens) ?? '',
					chosen: name === chosen,
				};
			}),
		};
	});
}

/**
 * What the Cloud tab says along the bottom. The count is of services rather than of models: how
 * many places can answer is the thing a reader is deciding about there, and the models follow from
 * it. Nothing connected says so plainly rather than showing a zero, because zero is the state this
 * editor is designed around and not a shortfall.
 */
export function cloudNote(connections: readonly CloudConnectionState[]): string {
	// Counted apart: a search engine answers no question, so having one connected leaves "every
	// question is answered on this machine" exactly as true as it was.
	const answering = CLOUD_SERVICES.filter(isModelService).length;
	const on = connections.filter(one => one.connected && isModelService(serviceOf(one.service))).length;
	const searching = connections.some(one => one.connected && serviceOf(one.service)?.kind === 'search')
		? ' Web search is connected, for @web and the agent.'
		: '';
	if (on === 0) {
		return `Nothing connected — every question is answered on this machine. ${answering} services can be connected.${searching}`;
	}
	return `${on} of ${answering} services connected.${searching}`;
}

export function libraryState(input: LibraryInput): LibraryState {
	// Picked from the whole catalogue rather than from what a search left, so the marked cards stay
	// the same ones however the list is narrowed, and drawn first, in the order they are recommended:
	// somebody opening this for the first time should not have to scroll to find where to start.
	const suggested = startingPoints(input.entries, STARTING_POINTS);
	const shown = searchCatalog(input.entries, input.query, input.filter);
	const ordered = [...suggested.filter(entry => shown.includes(entry)), ...shown.filter(entry => !suggested.includes(entry))];
	return {
		loading: input.loading,
		note: input.tab === 'cloud' ? cloudNote(input.connections) : noteFor(input),
		query: input.query,
		filter: input.filter,
		tab: input.tab,
		total: input.entries.length,
		services: servicesFor(input.connections, input.chosen),
		chosen: input.chosen,
		pulling: input.pulling,
		settled: input.settled,
		nextEdit: input.nextEdit,
		entries: ordered.map(entry => ({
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
			suggested: suggested.includes(entry),
			installed: installedTagsOf(entry.name, input.installed),
			variants: input.variants.get(entry.name),
		})),
	};
}
