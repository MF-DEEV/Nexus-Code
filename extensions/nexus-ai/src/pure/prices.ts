/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What a model costs to ask, where anybody knows.
//
// Three sources, and the order between them is the whole of this file's design:
//
//   1. What the backend itself said. Claude Code prints `total_cost_usd` for the run it just did,
//      and OpenRouter publishes an exact price per model on the same `/models` call the picker
//      already makes. Neither is an estimate and neither goes stale.
//   2. What the reader wrote in `nexusAi.usage.prices`. A company gateway, a local vLLM, a model
//      released after this build - all of those are somebody else's price and nothing here could
//      know it.
//   3. This table, which is a published list price read on a date that is written down beside it.
//
// A number that came from (3) is *an estimate about a bill nobody here can see*, so it says so
// wherever it is drawn, and a model this table has never heard of gets **no number at all** rather
// than a plausible one - the failure this whole feature exists to prevent is a reader believing a
// figure. `priceFor` returning undefined is a supported answer and every caller draws it.
//
// Everything here is pure.

/** What one million tokens costs, in US dollars. */
export interface ModelPrice {
	readonly inputPerMTok: number;
	readonly outputPerMTok: number;
	/**
	 * A prompt token the service had already read. Left out where a service has no cache or does
	 * not report one - never defaulted to the input rate, since that would silently overcharge the
	 * estimate on exactly the wires (OpenAI, Anthropic) that cache automatically.
	 */
	readonly cachedInputPerMTok?: number;
	/** A prompt token written into the cache. Anthropic bills this above the plain input rate. */
	readonly cacheWritePerMTok?: number;
}

/** A price with its provenance, because a number's provenance decides how it may be worded. */
export interface PricedAt {
	readonly price: ModelPrice;
	/** Who said so. `table` is this file's own list; `service` is what the backend published. */
	readonly from: 'table' | 'reader' | 'service';
	/**
	 * When it was read, as `YYYY-MM-DD`, for a price that came from a service.
	 *
	 * A service's price is exact on the day it is read and a claim about somebody else's billing on
	 * every day after that - and this one is read when a connection is made and then kept, because
	 * putting a connection back on startup is deliberately offline. So it is dated, for the same
	 * reason the table is: a number about money with no date on it is one nobody can check.
	 */
	readonly readOn?: string;
}

/**
 * When the table below was read from the vendors' own pricing pages.
 *
 * Written into the words the panel draws, because "an estimate" is a weaker claim than "the list
 * price on 24 June 2026" and the second is the one somebody can check.
 */
export const PRICES_READ_ON = '2026-06-24';

/**
 * Anthropic's published multipliers over the input rate. Documented rather than per-model: they
 * are the same for every model on that wire, and writing them out four times is four places to get
 * one of them wrong.
 */
const ANTHROPIC_CACHE_WRITE = 1.25;
const ANTHROPIC_CACHE_READ = 0.1;

function anthropic(input: number, output: number): ModelPrice {
	return {
		inputPerMTok: input,
		outputPerMTok: output,
		cacheWritePerMTok: round(input * ANTHROPIC_CACHE_WRITE),
		cachedInputPerMTok: round(input * ANTHROPIC_CACHE_READ),
	};
}

function round(dollars: number): number {
	return Math.round(dollars * 10000) / 10000;
}

/**
 * List prices, per service, keyed by the longest model-id prefix that names them.
 *
 * A prefix and not an exact id, because these ids carry dated snapshots (`claude-haiku-4-5-2025…`)
 * and vendors add them without warning. Longest match wins, so a family rate never shadows a
 * specific one. Only services whose prices this file could actually read are here: OpenRouter has
 * no entry at all because it publishes its own, per model, on the wire.
 */
const TABLE: Readonly<Record<string, ReadonlyArray<readonly [string, ModelPrice]>>> = {
	anthropic: [
		['claude-fable-5', anthropic(10, 50)],
		['claude-mythos-5', anthropic(10, 50)],
		['claude-opus-5', anthropic(5, 25)],
		['claude-opus-4-8', anthropic(5, 25)],
		['claude-opus-4-7', anthropic(5, 25)],
		['claude-opus-4-6', anthropic(5, 25)],
		['claude-sonnet-5', anthropic(2, 10)],
		['claude-sonnet-4-6', anthropic(3, 15)],
		['claude-haiku-4-5', anthropic(1, 5)],
	],
	openai: [
		['gpt-5.6-sol', { inputPerMTok: 10, outputPerMTok: 50, cachedInputPerMTok: 1 }],
		['gpt-5.6-terra', { inputPerMTok: 1.25, outputPerMTok: 10, cachedInputPerMTok: 0.125 }],
		['gpt-5.6-luna', { inputPerMTok: 0.25, outputPerMTok: 2, cachedInputPerMTok: 0.025 }],
	],
	google: [
		['gemini-3.1-pro', { inputPerMTok: 2, outputPerMTok: 12, cachedInputPerMTok: 0.2 }],
		['gemini-2.5-pro', { inputPerMTok: 1.25, outputPerMTok: 10, cachedInputPerMTok: 0.31 }],
		['gemini-2.5-flash', { inputPerMTok: 0.3, outputPerMTok: 2.5, cachedInputPerMTok: 0.075 }],
	],
	deepseek: [
		['deepseek-chat', { inputPerMTok: 0.28, outputPerMTok: 0.42, cachedInputPerMTok: 0.028 }],
		['deepseek-reasoner', { inputPerMTok: 0.28, outputPerMTok: 0.42, cachedInputPerMTok: 0.028 }],
	],
	mistral: [
		['mistral-large', { inputPerMTok: 2, outputPerMTok: 6 }],
		['codestral', { inputPerMTok: 0.3, outputPerMTok: 0.9 }],
	],
	xai: [
		['grok-4', { inputPerMTok: 3, outputPerMTok: 15, cachedInputPerMTok: 0.75 }],
		['grok-code-fast', { inputPerMTok: 0.2, outputPerMTok: 1.5, cachedInputPerMTok: 0.02 }],
	],
	groq: [
		['llama-3.3-70b', { inputPerMTok: 0.59, outputPerMTok: 0.79 }],
		['qwen/qwen3-32b', { inputPerMTok: 0.29, outputPerMTok: 0.59 }],
	],
};

/**
 * What the reader wrote in the setting, as it arrives: a JSON object off `workspace.getConfiguration`.
 * Keys are `service/model-prefix` (or a bare `model-prefix`, which then matches on any service).
 */
export type PriceOverrides = Readonly<Record<string, unknown>>;

/**
 * The price for one model, or nothing.
 *
 * `service` is the connected service's id (`anthropic`, `openrouter`, …) and is undefined for a
 * model on this machine - which is the case that must never produce a number, since a local model
 * bills nobody. `live` is what the backend published for this exact model, and outranks everything.
 */
export function priceFor(
	service: string | undefined,
	model: string,
	options?: { readonly overrides?: PriceOverrides; readonly live?: ModelPrice; readonly liveReadOn?: string },
): PricedAt | undefined {
	if (!service) {
		return undefined;
	}
	const written = fromOverrides(service, model, options?.overrides);
	if (written) {
		return { price: written, from: 'reader' };
	}
	if (options?.live) {
		return { price: options.live, from: 'service', ...(options.liveReadOn ? { readOn: options.liveReadOn } : {}) };
	}
	// `Object.hasOwn`, not a bare index: `TABLE['constructor']` is a function, and `longestMatch`
	// then throws on it. Unreachable today - every id here came through `serviceOf` and a closed
	// list - and one line to make it unreachable by construction rather than by an argument.
	const rows = Object.hasOwn(TABLE, service) ? TABLE[service] : undefined;
	const found = rows && longestMatch(rows, model);
	return found ? { price: found, from: 'table' } : undefined;
}

/**
 * The reader's own prices. Read ahead of a live price on purpose: somebody who has written a number
 * down has a reason - a negotiated rate, a gateway that resells at its own price - and a client that
 * quietly preferred the vendor's list over what they wrote would be unexplainable from the outside.
 */
function fromOverrides(service: string, model: string, overrides: PriceOverrides | undefined): ModelPrice | undefined {
	if (!overrides) {
		return undefined;
	}
	const qualified: (readonly [string, ModelPrice])[] = [];
	const bare: (readonly [string, ModelPrice])[] = [];
	for (const [key, value] of Object.entries(overrides)) {
		const price = readPrice(value);
		// `''` is a prefix of every model id, so an empty key - which is what a half-finished edit of
		// settings.json leaves behind - would price every model on every service at whatever was
		// typed, and outrank both the service and the table while doing it.
		if (!price || key === '') {
			continue;
		}
		// Every key is tried against the model id as written, and a key beginning `<this service>/`
		// is tried again with that prefix taken off. Both, because a slash means two different
		// things here and neither reading may be lost: `anthropic/claude-opus-5` names a service and
		// a model on the Anthropic account, and names a *model* on OpenRouter, where every id is
		// `maker/model`. Reading a slash as a service alone silently prices nothing on OpenRouter,
		// which is the one service where writing a price down is most likely to be necessary.
		bare.push([key, price]);
		const slash = key.indexOf('/');
		if (slash > 0 && key.slice(0, slash) === service) {
			qualified.push([key.slice(slash + 1), price]);
		}
	}
	// A key naming the service beats one that does not, whatever their lengths: `groq/llama` is a
	// statement about this service and `llama` is a statement about a name.
	return longestMatch(qualified, model) ?? longestMatch(bare, model);
}

/** One entry of the setting, checked rather than trusted: this is hand-written JSON. */
function readPrice(value: unknown): ModelPrice | undefined {
	if (!value || typeof value !== 'object') {
		return undefined;
	}
	const row = value as Record<string, unknown>;
	const input = number(row['input']);
	const output = number(row['output']);
	if (input === undefined || output === undefined) {
		return undefined;
	}
	const cached = number(row['cachedInput']);
	const write = number(row['cacheWrite']);
	return {
		inputPerMTok: input,
		outputPerMTok: output,
		...(cached === undefined ? {} : { cachedInputPerMTok: cached }),
		...(write === undefined ? {} : { cacheWritePerMTok: write }),
	};
}

/**
 * One rate off the setting. Finite, not negative, and not absurd.
 *
 * The ceiling is a dollar a token - a thousand times the dearest model anybody sells - and it is
 * there because this number is multiplied by a token count: `1e308` passes every other guard and
 * comes out of the arithmetic as `Infinity`, which is then drawn on the strip as `$Infinity` and
 * trips the threshold warning on every answer.
 */
function number(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1_000_000 ? value : undefined;
}

/** The entry whose key is the longest prefix of `model`. Ties cannot happen: keys are unique. */
function longestMatch(rows: ReadonlyArray<readonly [string, ModelPrice]>, model: string): ModelPrice | undefined {
	let best: ModelPrice | undefined;
	let length = -1;
	for (const [prefix, price] of rows) {
		if (model.startsWith(prefix) && prefix.length > length) {
			best = price;
			length = prefix.length;
		}
	}
	return best;
}

/** Every service this table has a price for, for the settings description and for a test. */
export function pricedServices(): readonly string[] {
	return Object.keys(TABLE);
}

/**
 * OpenRouter's own prices, off the `/models` response it already answers with.
 *
 * Per *token* and as strings, which is how that API spells them - so `"0.00001"` is $10/MTok. A
 * field that will not parse contributes nothing rather than a zero: a model priced at zero is a
 * real thing on that service (the free tiers) and must stay distinguishable from one whose price
 * did not arrive.
 */
export function openRouterPrice(pricing: unknown): ModelPrice | undefined {
	if (!pricing || typeof pricing !== 'object') {
		return undefined;
	}
	const row = pricing as Record<string, unknown>;
	const input = perMillion(row['prompt']);
	const output = perMillion(row['completion']);
	if (input === undefined || output === undefined) {
		return undefined;
	}
	const cached = perMillion(row['input_cache_read']);
	const write = perMillion(row['input_cache_write']);
	return {
		inputPerMTok: input,
		outputPerMTok: output,
		...(cached === undefined ? {} : { cachedInputPerMTok: cached }),
		...(write === undefined ? {} : { cacheWritePerMTok: write }),
	};
}

function perMillion(value: unknown): number | undefined {
	const asNumber = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN;
	return Number.isFinite(asNumber) && asNumber >= 0 ? asNumber * 1_000_000 : undefined;
}
