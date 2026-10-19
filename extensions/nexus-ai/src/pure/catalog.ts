/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { faceOf, ModelPurpose } from './models';

export interface CatalogVariant {
	readonly tag: string;
	readonly size?: string;
	readonly context?: string;
}

export interface CatalogEntry {
	readonly name: string;
	readonly description: string;
	readonly family: string;
	readonly purpose: ModelPurpose;
	readonly capabilities: readonly string[];
	readonly sizes: readonly string[];
	readonly pulls?: number;
	readonly updated?: string;
	readonly chats: boolean;
}

export type CatalogFilter = 'all' | 'code' | 'reasoning' | 'vision' | 'tools' | 'embedding';

const CAPABILITIES = new Set(['tools', 'vision', 'thinking', 'embedding', 'cloud', 'audio', 'code']);

const SIZE_TOKEN = /^\d+(?:\.\d+)?(?:x\d+(?:\.\d+)?)?[bm]$/i;

const NAMED_ENTITIES: Record<string, string> = {
	amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', nbsp: ' ', mdash: '\u2014', ndash: '\u2013', hellip: '\u2026',
};

export function decodeEntities(text: string): string {
	return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, code: string) => {
		if (code.startsWith('#')) {
			const point = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
			return Number.isFinite(point) && point > 0 ? String.fromCodePoint(point) : whole;
		}
		return NAMED_ENTITIES[code.toLowerCase()] ?? whole;
	});
}

export function textOf(html: string): string {
	return decodeEntities(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

export function readPulls(written: string): number | undefined {
	const match = /^([\d.,]+)\s*([kmb])?$/i.exec(written.trim());
	if (!match) {
		return undefined;
	}
	const count = Number(match[1].replace(/,/g, ''));
	if (!Number.isFinite(count)) {
		return undefined;
	}
	const scale = { k: 1e3, m: 1e6, b: 1e9 }[(match[2] ?? '').toLowerCase()] ?? 1;
	return Math.round(count * scale);
}

export function parametersOfTag(tag: string): number | undefined {
	const match = /^(\d+(?:\.\d+)?)(?:x(\d+(?:\.\d+)?))?([bm])$/i.exec(tag.trim());
	if (!match) {
		return undefined;
	}
	const count = Number(match[1]) * (match[2] ? Number(match[2]) : 1);
	return match[3].toLowerCase() === 'm' ? count / 1000 : count;
}

function entryFrom(name: string, description: string, capabilities: readonly string[], sizes: readonly string[], pulls?: number, updated?: string): CatalogEntry {
	const face = faceOf({ name });
	const purpose: ModelPurpose = capabilities.includes('embedding') ? 'embedding'
		: capabilities.includes('vision') ? 'vision'
			: capabilities.includes('thinking') ? 'reasoning'
				: face.purpose;
	return {
		name,
		description,
		family: face.family,
		purpose,
		capabilities,
		sizes,
		pulls,
		updated,
		chats: purpose !== 'embedding',
	};
}

export function parseCatalog(html: string): CatalogEntry[] {
	const links = [...html.matchAll(/<a\s[^>]*href="\/library\/([^"/?#:]+)"/g)];
	const found = new Map<string, CatalogEntry>();

	for (let index = 0; index < links.length; index++) {
		const name = decodeEntities(links[index][1]);
		if (found.has(name)) {
			continue;
		}
		const start = links[index].index ?? 0;
		const card = html.slice(start, links[index + 1]?.index ?? html.length);

		const description = textOf(/<p[^>]*>([\s\S]*?)<\/p>/.exec(card)?.[1] ?? '');
		const statsAt = card.search(/<p[^>]*>(?:(?!<\/p>)[\s\S])*?(?:&nbsp;|\s)Pulls/i);
		const badges = statsAt >= 0 ? card.slice(0, statsAt) : card;
		const capabilities: string[] = [];
		const sizes: string[] = [];
		for (const badge of badges.matchAll(/<span[^>]*>([^<]{1,24})<\/span>/g)) {
			const token = textOf(badge[1]).toLowerCase();
			if (SIZE_TOKEN.test(token)) {
				if (!sizes.includes(token)) {
					sizes.push(token);
				}
			} else if (CAPABILITIES.has(token) && !capabilities.includes(token)) {
				capabilities.push(token);
			}
		}

		const pulls = /([\d.,]+\s*[kmb]?)\s*<\/span>\s*<span[^>]*>(?:&nbsp;|\s)*Pulls/i.exec(card);
		const updated = /<span[^>]*>\s*([^<>]*?\bago)\s*<\/span>/i.exec(card);

		found.set(name, entryFrom(
			name,
			description,
			capabilities,
			sizes,
			pulls ? readPulls(textOf(pulls[1])) : undefined,
			updated ? textOf(updated[1]) : undefined,
		));
	}

	return [...found.values()];
}

export function parseVariants(html: string): CatalogVariant[] {
	const links = [...html.matchAll(/href="\/library\/[^"?#]+:([^"?#]+)"/g)];
	const found = new Map<string, CatalogVariant>();

	for (let index = 0; index < links.length; index++) {
		const tag = decodeEntities(links[index][1]);
		if (found.has(tag)) {
			continue;
		}
		const row = html.slice(links[index].index ?? 0, links[index + 1]?.index ?? html.length);
		const measured = /[•·]\s*([\d.]+\s*[KMGT]B)\s*[•·]\s*([\d.]+\s*[KM])\s+context window/i.exec(row);
		if (measured) {
			found.set(tag, { tag, size: normaliseSize(measured[1]), context: measured[2].replace(/\s+/g, '').toUpperCase() });
		}
	}

	return [...found.values()];
}

function normaliseSize(written: string): string {
	const match = /^([\d.]+)\s*([KMGT]B)$/i.exec(written.trim());
	return match ? `${match[1]} ${match[2].toUpperCase()}` : written.trim();
}

export function recommendedTag(entry: CatalogEntry): string {
	const sized = entry.sizes
		.map(tag => ({ tag, parameters: parametersOfTag(tag) }))
		.filter((one): one is { tag: string; parameters: number } => one.parameters !== undefined)
		.sort((left, right) => left.parameters - right.parameters);
	if (sized.length === 0) {
		return 'latest';
	}
	const comfortable = sized.filter(one => one.parameters <= 9);
	return (comfortable.length > 0 ? comfortable[comfortable.length - 1] : sized[0]).tag;
}

export function matchesFilter(entry: CatalogEntry, filter: CatalogFilter): boolean {
	switch (filter) {
		case 'all':
			return true;
		case 'tools':
		case 'vision':
			return entry.capabilities.includes(filter);
		case 'embedding':
			return entry.purpose === 'embedding';
		case 'reasoning':
			return entry.purpose === 'reasoning' || entry.capabilities.includes('thinking');
		case 'code':
			return entry.purpose === 'code';
	}
}

export function searchCatalog(entries: readonly CatalogEntry[], query: string, filter: CatalogFilter = 'all'): CatalogEntry[] {
	const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	return entries.filter(entry => {
		if (!matchesFilter(entry, filter)) {
			return false;
		}
		const haystack = `${entry.name} ${entry.description} ${entry.capabilities.join(' ')} ${entry.sizes.join(' ')}`.toLowerCase();
		return words.every(word => haystack.includes(word));
	});
}

/** How many models are offered as a place to start: the picker's chips and the library's marked cards. */
export const STARTING_POINTS = 4;

/**
 * The models somebody new to local models is pointed at, best first: ones that chat and come in a
 * size an ordinary laptop runs, with the two most pulled code models ahead of the rest, since this
 * is an editor. The picker offers these up front and the library marks the same ones, so the two
 * never recommend different things.
 */
export function startingPoints(entries: readonly CatalogEntry[], count: number): CatalogEntry[] {
	const fits = entries.filter(entry => entry.chats && entry.sizes.some(tag => (parametersOfTag(tag) ?? Infinity) <= 9));
	const coders = fits.filter(entry => entry.purpose === 'code').slice(0, 2);
	return [...coders, ...fits.filter(entry => !coders.includes(entry))].slice(0, count);
}

export function popularModels(entries: readonly CatalogEntry[], count: number): { model: string; family: string }[] {
	return startingPoints(entries, count)
		.map(entry => ({ model: `${entry.name}:${recommendedTag(entry)}`, family: entry.family }));
}

const BUNDLED: readonly { name: string; description: string; capabilities: string[]; sizes: string[] }[] = [
	{ name: 'qwen2.5-coder', description: 'The latest series of code-specific Qwen models, with improvements in code generation, reasoning and fixing.', capabilities: ['tools'], sizes: ['0.5b', '1.5b', '3b', '7b', '14b', '32b'] },
	{ name: 'llama3.2', description: 'Meta\'s Llama 3.2 goes small with 1B and 3B models.', capabilities: ['tools'], sizes: ['1b', '3b'] },
	{ name: 'deepseek-r1', description: 'A family of open reasoning models with performance approaching leading models.', capabilities: ['tools', 'thinking'], sizes: ['1.5b', '7b', '8b', '14b', '32b', '70b'] },
	{ name: 'qwen3', description: 'The latest generation of Qwen models, with both thinking and non-thinking modes.', capabilities: ['tools', 'thinking'], sizes: ['0.6b', '1.7b', '4b', '8b', '14b', '32b'] },
	{ name: 'gemma3', description: 'The current, most capable model that runs on a single GPU.', capabilities: ['vision'], sizes: ['270m', '1b', '4b', '12b', '27b'] },
	{ name: 'mistral', description: 'The 7B model released by Mistral AI, updated to version 0.3.', capabilities: ['tools'], sizes: ['7b'] },
	{ name: 'phi4', description: 'Microsoft\'s 14B parameter, state-of-the-art open model.', capabilities: [], sizes: ['14b'] },
	{ name: 'llama3.1', description: 'Llama 3.1 is a state-of-the-art model from Meta available in 8B, 70B and 405B parameter sizes.', capabilities: ['tools'], sizes: ['8b', '70b', '405b'] },
	{ name: 'codellama', description: 'A large language model that can use text prompts to generate and discuss code.', capabilities: [], sizes: ['7b', '13b', '34b', '70b'] },
	{ name: 'codegemma', description: 'Powerful, lightweight models for code completion and generation.', capabilities: [], sizes: ['2b', '7b'] },
	{ name: 'starcoder2', description: 'The next generation of transparently trained open code models.', capabilities: [], sizes: ['3b', '7b', '15b'] },
	{ name: 'deepseek-coder-v2', description: 'An open mixture-of-experts code model with performance comparable to GPT4-Turbo.', capabilities: [], sizes: ['16b', '236b'] },
	{ name: 'granite-code', description: 'A family of open foundation models by IBM for code intelligence.', capabilities: [], sizes: ['3b', '8b', '20b', '34b'] },
	{ name: 'llava', description: 'A multimodal model combining a vision encoder and Vicuna for visual and language understanding.', capabilities: ['vision'], sizes: ['7b', '13b', '34b'] },
	{ name: 'nomic-embed-text', description: 'A high-performing open embedding model with a large token context window.', capabilities: ['embedding'], sizes: [] },
	{ name: 'smollm2', description: 'A family of compact language models trained on a large, curated dataset.', capabilities: ['tools'], sizes: ['135m', '360m', '1.7b'] },
];

export const BUNDLED_CATALOG: readonly CatalogEntry[] = BUNDLED.map(one =>
	entryFrom(one.name, one.description, one.capabilities, one.sizes));
