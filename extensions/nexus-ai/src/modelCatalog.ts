/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { BUNDLED_CATALOG, CatalogEntry, CatalogVariant, parseCatalog, parseVariants, popularModels } from './pure/catalog';

const LIBRARY_URL = 'https://ollama.com/library?sort=popular';
const SEARCH_URL = 'https://ollama.com/search?q=';
const CACHED_ENTRIES = 'nexusAi.catalog.entries';
const CACHED_VARIANTS = 'nexusAi.catalog.variants';
const CACHED_AT = 'nexusAi.catalog.at';
const FRESH_MS = 12 * 60 * 60 * 1000;
const PLAUSIBLE = 20;

export type CatalogSource = 'site' | 'cache' | 'bundled';

export interface CatalogAnswer {
	readonly entries: readonly CatalogEntry[];
	readonly source: CatalogSource;
	readonly error?: string;
}

export interface CatalogStore {
	get<T>(key: string): T | undefined;
	get<T>(key: string, fallback: T): T;
	update(key: string, value: unknown): Thenable<void>;
}

function tagsUrl(name: string): string {
	return `https://ollama.com/library/${encodeURIComponent(name)}/tags`;
}

export class ModelCatalog {

	private inFlight: Promise<CatalogAnswer> | undefined;
	private last: CatalogAnswer | undefined;
	private readonly variantsByName = new Map<string, readonly CatalogVariant[]>();

	constructor(
		private readonly memento: CatalogStore,
		private readonly allowedOnline: () => boolean = () => true,
		private readonly fetchImpl: typeof fetch = fetch,
		private readonly timeoutMs = 10000,
		private readonly now: () => number = Date.now,
	) { }

	private get online(): boolean {
		return this.allowedOnline();
	}

	private cached(): readonly CatalogEntry[] | undefined {
		const stored = this.memento.get<CatalogEntry[]>(CACHED_ENTRIES);
		return stored && stored.length >= PLAUSIBLE ? stored : undefined;
	}

	async entries(refresh = false): Promise<CatalogAnswer> {
		if (!this.online) {
			return { entries: BUNDLED_CATALOG, source: 'bundled' };
		}
		const cached = this.cached();
		const at = this.memento.get<number>(CACHED_AT) ?? 0;
		if (!refresh && cached && this.now() - at < FRESH_MS) {
			return this.remember({ entries: cached, source: 'cache' });
		}
		this.inFlight ??= this.download().finally(() => { this.inFlight = undefined; });
		return this.inFlight;
	}

	private remember(answer: CatalogAnswer): CatalogAnswer {
		this.last = answer;
		return answer;
	}

	loaded(): readonly CatalogEntry[] {
		const known = this.last?.entries ?? this.cached();
		return known && known.length > 0 ? known : BUNDLED_CATALOG;
	}

	popular(count: number): { model: string; family: string; size?: string }[] {
		return popularModels(this.loaded(), count).map(one => ({ ...one, size: this.sizeOf(one.model) }));
	}

	private sizeOf(model: string): string | undefined {
		const colon = model.lastIndexOf(':');
		const name = colon > 0 ? model.slice(0, colon) : model;
		const tag = colon > 0 ? model.slice(colon + 1) : 'latest';
		return this.knownVariants(name)?.find(one => one.tag === tag)?.size;
	}

	private async download(): Promise<CatalogAnswer> {
		try {
			const entries = parseCatalog(await this.read(LIBRARY_URL));
			if (entries.length < PLAUSIBLE) {
				throw new Error(`ollama.com listed ${entries.length} models`);
			}
			await this.memento.update(CACHED_ENTRIES, entries);
			await this.memento.update(CACHED_AT, this.now());
			return this.remember({ entries, source: 'site' });
		} catch (error) {
			const why = error instanceof Error ? error.message : String(error);
			const cached = this.cached();
			return this.remember(cached
				? { entries: cached, source: 'cache', error: why }
				: { entries: BUNDLED_CATALOG, source: 'bundled', error: why });
		}
	}

	knownVariants(name: string): readonly CatalogVariant[] | undefined {
		if (this.variantsByName.size === 0) {
			for (const [known, variants] of Object.entries(this.memento.get<Record<string, CatalogVariant[]>>(CACHED_VARIANTS, {}))) {
				this.variantsByName.set(known, variants);
			}
		}
		return this.variantsByName.get(name);
	}

	async variants(name: string): Promise<readonly CatalogVariant[]> {
		const known = this.knownVariants(name);
		if (known) {
			return known;
		}
		if (!this.online) {
			return [];
		}
		try {
			const found = parseVariants(await this.read(tagsUrl(name)));
			this.variantsByName.set(name, found);
			await this.memento.update(CACHED_VARIANTS, Object.fromEntries(this.variantsByName));
			return found;
		} catch {
			return [];
		}
	}

	async search(query: string): Promise<readonly CatalogEntry[]> {
		if (!this.online || !query.trim()) {
			return [];
		}
		try {
			return parseCatalog(await this.read(SEARCH_URL + encodeURIComponent(query.trim())));
		} catch {
			return [];
		}
	}

	private async read(url: string): Promise<string> {
		const response = await this.fetchImpl(url, {
			signal: AbortSignal.timeout(this.timeoutMs),
			headers: { 'Accept': 'text/html' },
		});
		if (!response.ok) {
			throw new Error(`HTTP ${response.status}`);
		}
		return response.text();
	}
}
