/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ModelPrice, PRICES_READ_ON, PricedAt } from './prices';

// What an answer cost, in the only two currencies that ever apply: seconds on a machine you own,
// and money on an account somebody else bills.
//
// Every word the reader sees or hears about that is here, for the reason `pure/changes.ts` gives:
// the panel draws and does not decide, and a number this small and this load-bearing has to be
// readable and testable without a browser.
//
// Three rules the whole file is built on.
//
// **A number that was not reported is never a zero.** Ollama, Anthropic and the OpenAI wire all
// count tokens; Gemini CLI counts nothing in one-shot mode, and a request that failed halfway
// counted nothing either. "0 tokens" and "not reported" look identical on screen and mean opposite
// things, so `counted` says how many of the requests actually answered and the words change when
// it is not all of them.
//
// **Cost is only ever said where somebody published a price**, and it says who. A figure the
// backend measured (Claude Code prints one) is not the same claim as a figure worked out here from
// a list price read months ago, and the second is the one a reader must be able to distrust.
//
// **A local model has no cost and is not shown one.** What it spends is time, so that is what its
// line says: tokens and tokens per second. Showing "$0.00" beside a model running on the reader's
// own GPU is the same lie in the other direction.

/**
 * The numbers a backend reported about one answer. Every field optional, and absent rather than
 * zero wherever the backend did not say - the whole point of showing these is that they are
 * measured.
 */
export interface UsageCounts {
	/**
	 * Every token of prompt the model read, cached ones included.
	 *
	 * The two wires disagree about this and the disagreement is settled at the provider, not here:
	 * Anthropic's `input_tokens` *excludes* what it read from cache, the OpenAI wire's
	 * `prompt_tokens` *includes* it. Whichever arrives, this field is the total, and
	 * `cachedPromptTokens` and `cacheWriteTokens` are parts of it. Left as a subset rather than a
	 * separate addend so that a caller who only wants "how big was the prompt" needs one field.
	 */
	readonly promptTokens?: number;
	/** Of those, how many the service had already read and charges less for. */
	readonly cachedPromptTokens?: number;
	/** Of those, how many it wrote into its cache, which Anthropic charges *more* for. */
	readonly cacheWriteTokens?: number;
	readonly replyTokens?: number;
	/** What the backend itself says this cost. Never computed here - see `costBasis`. */
	readonly costUsd?: number;
	readonly costBasis?: CostBasis;
	/** Milliseconds spent generating the reply, excluding loading and reading the prompt. */
	readonly replyMs?: number;
	/** Milliseconds from asking to done, which is what the person actually waited. */
	readonly totalMs?: number;
	/** Milliseconds spent loading the model into memory, which only the first question pays. */
	readonly loadMs?: number;
	/** How many requests these numbers are the sum of. One turn of Agent mode is many. */
	readonly requests?: number;
	/** How many of those requests reported any token count at all. */
	readonly counted?: number;
}

/**
 * What a dollar figure means.
 *
 * `billed` is money that left an account. `list` is what the same work costs at published prices
 * and is what Claude Code reports (`costBasis: "list"` in its own result envelope) - on a Max or
 * Pro plan no such sum is billed for the run, so it may be shown as arithmetic and never as spend.
 * `estimate` is worked out here from a price table with a date on it.
 */
export type CostBasis = 'billed' | 'list' | 'estimate';

/** Which purse a model draws on, which decides every word about it. */
export type Purse =
	/** On this machine. Costs time, bills nobody, and is never shown a price. */
	| 'local'
	/** An API account billed per token. */
	| 'key'
	/** A signed-in CLI on somebody's subscription: tokens are real, the per-turn dollar is not. */
	| 'subscription';

/** One model's share of a conversation. */
export interface ModelSpend {
	readonly model: string;
	readonly purse: Purse;
	readonly usage: UsageCounts;
	readonly price?: PricedAt;
}

/** What the strip above the composer says, and what is behind it. */
export interface UsageReport {
	/** Empty where nothing has been measured and the strip must not be drawn at all. */
	readonly line: string;
	/** The same at the 170px floor, where only one thing fits. */
	readonly short: string;
	/** A sentence, for anyone listening rather than looking. */
	readonly said: string;
	/** True where any figure in `line` came from the built-in price table. */
	readonly estimated: boolean;
	/** Set the moment a turn crossed a threshold the reader asked to be warned about. */
	readonly warning?: string;
	/** The breakdown behind the strip, drawn when it is opened. */
	readonly rows: readonly UsageRow[];
}

export interface UsageRow {
	readonly label: string;
	readonly value: string;
	/** A second line under the value, for anything that needs saying rather than counting. */
	readonly note?: string;
	/** Draws quieter. Used for what is not known rather than what is. */
	readonly quiet?: boolean;
}

/** What one answer's own line says, under the answer. */
export interface TurnLine {
	readonly text: string;
	readonly said: string;
	/** True where this turn crossed a threshold, so its own line can say so. */
	readonly over?: boolean;
}

/** The thresholds a turn is measured against. Zero, or absent, is off. */
export interface Thresholds {
	readonly usd?: number;
	readonly tokens?: number;
}

/** Nothing measured. Distinct from `{}` only in that it says so: zero requests, zero counted. */
export const NO_USAGE: UsageCounts = { requests: 0, counted: 0 };

/**
 * Two sets of numbers as one.
 *
 * Used per step of a tool loop and per turn of a conversation, which is why it must be right about
 * the difference between "nothing" and "zero": a step whose request failed before the wire answered
 * adds a request and no count, and the words downstream then say "at least" rather than a total the
 * reader would take as complete. Written as an add rather than as a reduce over an array because
 * both loops discover their steps one at a time.
 */
export function addUsage(into: UsageCounts | undefined, next: UsageCounts | undefined): UsageCounts {
	const a = into ?? NO_USAGE;
	if (!next) {
		return a;
	}
	const counted = reported(next);
	return {
		...sum('promptTokens', a, next),
		...sum('cachedPromptTokens', a, next),
		...sum('cacheWriteTokens', a, next),
		...sum('replyTokens', a, next),
		...sum('costUsd', a, next),
		...sum('replyMs', a, next),
		...sum('totalMs', a, next),
		...sum('loadMs', a, next),
		// The stronger claim wins: a conversation holding one measured figure and one estimate is
		// an estimate. `billed` and `list` never mix in one conversation - they are different
		// services - but if they ever did, the weaker word is the honest one.
		...(costBasisOf(a, next) ? { costBasis: costBasisOf(a, next) } : {}),
		requests: (a.requests ?? 0) + (next.requests ?? 1),
		counted: (a.counted ?? 0) + (counted ? (next.counted ?? 1) : (next.counted ?? 0)),
	};
}

function sum(field: 'promptTokens' | 'cachedPromptTokens' | 'cacheWriteTokens' | 'replyTokens' | 'costUsd' | 'replyMs' | 'totalMs' | 'loadMs', a: UsageCounts, b: UsageCounts): Partial<UsageCounts> {
	const left = a[field];
	const right = b[field];
	if (left === undefined && right === undefined) {
		return {};
	}
	return { [field]: (left ?? 0) + (right ?? 0) };
}

const BASIS_ORDER: readonly CostBasis[] = ['billed', 'list', 'estimate'];

function costBasisOf(a: UsageCounts, b: UsageCounts): CostBasis | undefined {
	if (!a.costBasis) {
		return b.costBasis;
	}
	if (!b.costBasis) {
		return a.costBasis;
	}
	return BASIS_ORDER.indexOf(a.costBasis) > BASIS_ORDER.indexOf(b.costBasis) ? a.costBasis : b.costBasis;
}

/** Whether anything at all was counted. A zero reply is counted; an absent one is not. */
export function reported(usage: UsageCounts | undefined): boolean {
	return usage !== undefined && (usage.promptTokens !== undefined || usage.replyTokens !== undefined);
}

/**
 * Whether what was counted is a floor rather than a total.
 *
 * Two ways it can be, and the second is the one that nearly got away. A **request** that reported
 * nothing is the obvious one, and `counted` against `requests` says it. A request that reported
 * **half of itself** is the other: Anthropic announces the prompt on `message_start` and the reply
 * at the end, and an agent step is cut off in between - so it arrives counted, with a reply nobody
 * counted. Read as `replyTokens ?? 0` that is drawn as a definite `0↓`, on exactly the wire the
 * side channel was built to rescue, and with no marker anywhere saying it is short.
 */
export function partialCount(usage: UsageCounts | undefined): boolean {
	if (!reported(usage)) {
		return false;
	}
	const missedARequest = (usage!.counted ?? 1) < (usage!.requests ?? 1);
	return missedARequest || usage!.promptTokens === undefined || usage!.replyTokens === undefined;
}

/** The two halves as they are drawn: absent where nobody counted them, never a zero. */
function halves(usage: UsageCounts): string[] {
	const said: string[] = [];
	if (usage.promptTokens !== undefined) {
		said.push(`${formatTokens(usage.promptTokens)}↑`);
	}
	if (usage.replyTokens !== undefined) {
		said.push(`${formatTokens(usage.replyTokens)}↓`);
	}
	return said;
}

function spokenHalves(usage: UsageCounts): string {
	const said: string[] = [];
	if (usage.promptTokens !== undefined) {
		said.push(`${usage.promptTokens} tokens in`);
	}
	if (usage.replyTokens !== undefined) {
		said.push(`${usage.replyTokens} out`);
	}
	return said.join(', ');
}

/** Prompt plus reply, where either was reported. */
export function totalTokens(usage: UsageCounts | undefined): number | undefined {
	if (!reported(usage)) {
		return undefined;
	}
	return (usage!.promptTokens ?? 0) + (usage!.replyTokens ?? 0);
}

/**
 * What this cost, in dollars, or nothing.
 *
 * The backend's own figure always wins: it knows what it charged and this file is guessing. Where
 * there is none, a price is applied to the counts - and only where the counts are there, since a
 * price times an unknown is not zero.
 */
export function costOf(usage: UsageCounts | undefined, price: ModelPrice | undefined): number | undefined {
	if (usage?.costUsd !== undefined) {
		return usage.costUsd;
	}
	if (!price || !reported(usage)) {
		return undefined;
	}
	const cached = usage!.cachedPromptTokens ?? 0;
	const written = usage!.cacheWriteTokens ?? 0;
	// Whatever was neither read from the cache nor written into it. Clamped, because the two
	// subsets come off the wire independently of the total and a service that reports them
	// inconsistently must not produce a negative bill.
	const fresh = Math.max(0, (usage!.promptTokens ?? 0) - cached - written);
	const perMillion =
		fresh * price.inputPerMTok
		+ cached * (price.cachedInputPerMTok ?? price.inputPerMTok)
		+ written * (price.cacheWritePerMTok ?? price.inputPerMTok)
		+ (usage!.replyTokens ?? 0) * price.outputPerMTok;
	const usd = perMillion / 1_000_000;
	// The one place every figure on screen comes from, and therefore the one place to refuse a
	// number that is not one. A rate can only be absurd if somebody typed it, and `$Infinity` on a
	// strip - plus the threshold warning it trips on every answer - is worse than no figure at all.
	return Number.isFinite(usd) && usd >= 0 ? usd : undefined;
}

/** `18.5k`, `342`, `1.2M`. Short, because this is drawn in a panel that can be 170px wide. */
export function formatTokens(count: number): string {
	if (!Number.isFinite(count) || count < 0) {
		return '?';
	}
	if (count < 1000) {
		return String(Math.round(count));
	}
	// The bounds are the values that *round* into the next unit, not the ones that divide into it:
	// 999 500 divided is 999.5k and rounds to `1000k`, and 99 950 is 99.95k and prints `100.0k`.
	// Both are a unit that carried and a formatter that did not notice - so each bound is the first
	// count whose rounded form belongs to the unit above.
	if (count < 999_500) {
		const thousands = count / 1000;
		// One decimal until the number is three digits wide anyway. `18.5k` against `19k` costs one
		// character and is the difference between a count somebody can compare to the last one and
		// a count they cannot.
		return `${thousands < 99.95 ? thousands.toFixed(1) : Math.round(thousands)}k`;
	}
	return `${(count / 1_000_000).toFixed(1)}M`;
}

/**
 * `$0.0042`, `$0.15`, `$1.23`, `<$0.0001`.
 *
 * Banded rather than fixed, because the interesting digits move: one cheap question costs a
 * fraction of a cent and a two-place figure would draw it as free, while an afternoon of Agent runs
 * costs dollars and four places there are four digits of noise. Never rounded down to nothing -
 * something that cost anything at all says so.
 */
export function formatCost(usd: number): string {
	if (!Number.isFinite(usd) || usd <= 0) {
		return '$0';
	}
	if (usd < 0.0001) {
		return '<$0.0001';
	}
	if (usd < 0.01) {
		return `$${usd.toFixed(4)}`;
	}
	if (usd < 1) {
		return `$${usd.toFixed(3).replace(/0$/, '')}`;
	}
	return `$${usd.toFixed(2)}`;
}

/** `3.4s`, `840ms`, `2m 04s`. */
export function formatMs(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) {
		return '?';
	}
	if (ms < 1000) {
		return `${Math.round(ms)}ms`;
	}
	// Rounded to whole seconds *first*, and the branch chosen from that. Choosing the branch from
	// the raw milliseconds and rounding inside it is how 119 500ms prints as `1m 60s` and 59 950ms
	// as `60.0s`: the seconds carry and nothing above them notices.
	const whole = Math.round(ms / 1000);
	if (whole < 60) {
		return `${(ms / 1000).toFixed(1)}s`;
	}
	return `${Math.floor(whole / 60)}m ${String(whole % 60).padStart(2, '0')}s`;
}

/** Tokens per second of generation, where both halves were measured and the time is not a rounding. */
export function speedOf(usage: UsageCounts | undefined): number | undefined {
	if (!usage?.replyTokens || !usage.replyMs || usage.replyMs < 50) {
		return undefined;
	}
	return usage.replyTokens / (usage.replyMs / 1000);
}

/**
 * The line under one answer.
 *
 * Ordered by what must survive the cut, and the order is different for the two purses because the
 * thing that matters is different: this line is truncated from the right in a narrow panel, so on
 * an account billed per token the money goes first, and on a model running on the reader's own
 * machine the speed does. Everything after that is the same for both.
 */
export function turnLine(spend: ModelSpend, thresholds?: Thresholds): TurnLine {
	const { usage, purse } = spend;
	const parts: string[] = [];
	const spoken: string[] = [];
	const cost = purse === 'key' ? costOf(usage, spend.price?.price) : undefined;
	const over = crossed(spend, thresholds);

	if (cost !== undefined) {
		// The tilde is the strip's mark for a figure worked out from a list price, and this line
		// carries it too: this is the surface a reader actually looks at, and an estimate drawn here
		// exactly like a measured figure is an estimate nobody knows to doubt.
		const estimated = usage.costUsd === undefined && spend.price?.from === 'table';
		parts.push(`${estimated ? '~' : ''}${formatCost(cost)}`);
		spoken.push(`${estimated ? 'about ' : ''}${sayCost(cost)}${estimated ? ', estimated' : ''}`);
	}
	const speed = purse === 'local' ? speedOf(usage) : undefined;
	if (speed !== undefined) {
		parts.push(`${Math.round(speed)} tok/s`);
		spoken.push(`${Math.round(speed)} tokens per second`);
	}
	if (reported(usage)) {
		const partial = partialCount(usage);
		// allow-any-unicode-next-line
		parts.push(`${partial ? '≥' : ''}${halves(usage).join(' ')}`);
		spoken.push(`${partial ? 'at least ' : ''}${spokenHalves(usage)}`);
	}
	if (usage.totalMs !== undefined) {
		parts.push(formatMs(usage.totalMs));
		spoken.push(`took ${formatMs(usage.totalMs)}`);
	}
	if (spend.model) {
		parts.push(spend.model);
		spoken.push(`answered by ${spend.model}`);
	}
	return {
		text: parts.join(' · '),
		said: spoken.join(', '),
		...(over ? { over: true } : {}),
	};
}

/** Whether one turn crossed what the reader asked to be told about. */
export function crossed(spend: ModelSpend, thresholds: Thresholds | undefined): boolean {
	if (!thresholds) {
		return false;
	}
	// Deliberately the *shown* cost and not a subscription's list-price arithmetic: a plan does not
	// have a budget in dollars, and warning about one is warning about a number that is not real.
	const cost = spend.purse === 'key' ? costOf(spend.usage, spend.price?.price) : undefined;
	if (thresholds.usd && cost !== undefined && cost >= thresholds.usd) {
		return true;
	}
	const tokens = totalTokens(spend.usage);
	return !!(thresholds.tokens && tokens !== undefined && tokens >= thresholds.tokens);
}

/** What to say when one did, naming the number it crossed rather than only that it did. */
export function warningFor(spend: ModelSpend, thresholds: Thresholds | undefined): string | undefined {
	if (!crossed(spend, thresholds)) {
		return undefined;
	}
	const cost = spend.purse === 'key' ? costOf(spend.usage, spend.price?.price) : undefined;
	if (thresholds?.usd && cost !== undefined && cost >= thresholds.usd) {
		const how = spend.price?.from === 'table' ? ' (estimated)' : '';
		return `That answer cost about ${formatCost(cost)}${how}, over the ${formatCost(thresholds.usd)} you asked to be warned at.`;
	}
	const tokens = totalTokens(spend.usage) ?? 0;
	return `That answer used ${formatTokens(tokens)} tokens, over the ${formatTokens(thresholds?.tokens ?? 0)} you asked to be warned at.`;
}

/**
 * The whole conversation, for the strip above the composer and the breakdown behind it.
 *
 * One `ModelSpend` per model that answered, because a conversation may have been asked of two and
 * the two questions a reader has about it have different answers. **Tokens are summed across every
 * model**, and that is a rough magnitude rather than an exact quantity - two models do not share a
 * tokenizer - but it is the number somebody means by "how much have I put through this", and the
 * breakdown gives the split. **Money is summed only across the models that are actually billed per
 * token**, and never across purses: what a plan's CLI would have cost at list prices is not money,
 * and adding it to an API account's bill would produce a figure that is true of nothing.
 */
export function report(spend: readonly ModelSpend[], options?: { readonly warning?: string }): UsageReport {
	const measured = spend.filter(one => reported(one.usage));
	// Nothing asked yet is no strip at all. Something asked and nothing counted is a *sentence*: the
	// reader is owed the difference between "this conversation has not used anything" and "whatever
	// answered here does not say what it used", and only one of those is drawn by an absence.
	if (measured.length === 0) {
		if (spend.length === 0 && !options?.warning) {
			return { line: '', short: '', said: '', estimated: false, rows: [] };
		}
		return {
			line: 'Tokens not reported',
			short: 'not reported',
			said: 'This conversation used tokens that were not reported by whatever answered.',
			estimated: false,
			...(options?.warning ? { warning: options.warning } : {}),
			rows: unknownRows(spend),
		};
	}

	const tokens = measured.reduce((run, one) => run + (totalTokens(one.usage) ?? 0), 0);
	const priced = measured.filter(one => one.purse === 'key' && costOf(one.usage, one.price?.price) !== undefined);
	const money = priced.reduce((run, one) => run + (costOf(one.usage, one.price?.price) ?? 0), 0);
	const estimated = priced.some(one => one.usage.costUsd === undefined && one.price?.from === 'table');

	const parts: string[] = [];
	const spoken: string[] = [];
	if (measured.length > 0) {
		// The floor marker carries up from the answers into the total. Without it the line under an
		// answer marks its count as a floor and the strip above the composer states the same tokens
		// as a total, which reads as one of the two being wrong.
		const floor = measured.some(one => partialCount(one.usage));
		// allow-any-unicode-next-line
		parts.push(`${floor ? '≥' : ''}${formatTokens(tokens)} tokens`);
		spoken.push(`${floor ? 'at least ' : ''}${tokens} tokens this conversation`);
	}
	if (priced.length > 0) {
		parts.push(`${estimated ? '~' : ''}${formatCost(money)}`);
		spoken.push(`${estimated ? 'about ' : ''}${sayCost(money)}${estimated ? ', estimated from list prices' : ''}`);
	}

	return {
		line: parts.join(' · '),
		// What survives the floor is the money where there is any, because that is the number
		// somebody is watching; where there is none it is the tokens, which is then the only
		// number there is.
		short: priced.length > 0 ? `${estimated ? '~' : ''}${formatCost(money)}` : parts[0] ?? '',
		said: spoken.join(', '),
		estimated,
		...(options?.warning ? { warning: options.warning } : {}),
		rows: [...spentRows(measured), ...unknownRows(spend)],
	};
}

function spentRows(spend: readonly ModelSpend[]): UsageRow[] {
	const rows: UsageRow[] = [];
	for (const one of spend) {
		const usage = one.usage;
		const cost = one.purse === 'key' ? costOf(usage, one.price?.price) : undefined;
		const partial = partialCount(usage);
		const counts: string[] = [];
		if (usage.promptTokens !== undefined) {
			// allow-any-unicode-next-line
			counts.push(`${partial ? '≥' : ''}${formatTokens(usage.promptTokens)} in`);
		}
		if (usage.replyTokens !== undefined) {
			counts.push(`${formatTokens(usage.replyTokens)} out`);
		}
		if (usage.cachedPromptTokens) {
			counts.push(`${formatTokens(usage.cachedPromptTokens)} cached`);
		}
		rows.push({
			label: one.model,
			value: cost === undefined ? counts.join(' · ') : `${counts.join(' · ')} · ${formatCost(cost)}`,
			note: noteFor(one, partial),
		});
	}
	return rows;
}

/** Why the number beside a model is what it is - said once per model, and only where it needs saying. */
function noteFor(spend: ModelSpend, partial: boolean): string | undefined {
	const notes: string[] = [];
	if (partial) {
		const requests = spend.usage.requests ?? 1;
		const missed = requests - (spend.usage.counted ?? 0);
		if (missed > 0) {
			notes.push(`${missed} of ${requests} ${requests === 1 ? 'request' : 'requests'} reported no count, so this is a floor.`);
		}
		// Said apart from the count above, because it is a different fact: the request answered, and
		// what it did not say is one half of itself.
		if (spend.usage.replyTokens === undefined) {
			notes.push('The reply was not counted — a step cut short before the wire said what it wrote.');
		} else if (spend.usage.promptTokens === undefined) {
			notes.push('The prompt was not counted.');
		}
	}
	if (spend.purse === 'local') {
		const speed = speedOf(spend.usage);
		notes.push(speed === undefined
			? 'Runs on this machine, so it costs time rather than money.'
			: `Runs on this machine at ${Math.round(speed)} tokens per second, so it costs time rather than money.`);
	} else if (spend.purse === 'subscription') {
		const list = costOf(spend.usage, spend.price?.price);
		notes.push(list === undefined
			? 'Answers on the plan that sign-in pays for, so no per-token charge is made for it.'
			: `Answers on the plan that sign-in pays for, so no per-token charge is made for it — the same work at list prices would be ${formatCost(list)}.`);
	} else if (spend.usage.costUsd !== undefined) {
		notes.push('Measured by the service itself.');
	} else if (spend.price?.from === 'table') {
		notes.push(`Estimated from list prices read on ${PRICES_READ_ON}. Check your account for what was billed.`);
	} else if (spend.price?.from === 'service') {
		notes.push(spend.price.readOn
			? `Priced by the service itself, read on ${spend.price.readOn}.`
			: 'Priced by the service itself.');
	} else if (spend.price?.from === 'reader') {
		notes.push('Priced from nexusAi.usage.prices.');
	} else {
		notes.push('No price is published here for this model, so what it cost is not known. Add one under nexusAi.usage.prices.');
	}
	return notes.join(' ');
}

/**
 * The models that answered and counted nothing.
 *
 * Drawn as their own rows rather than left off, because a conversation whose breakdown is missing
 * a model reads as a conversation that did not use it. This is the "must say unknown, not zero"
 * rule made visible.
 */
function unknownRows(spend: readonly ModelSpend[]): UsageRow[] {
	return spend.filter(one => !reported(one.usage)).map(one => ({
		label: one.model,
		value: 'not reported',
		note: one.purse === 'subscription'
			? 'This tool does not report tokens for a one-shot run, so there is nothing to count.'
			: 'The backend reported no token counts for these answers.',
		quiet: true,
	}));
}

/**
 * The same figure in words. Cents under a dollar, because "nought point one six two seven US
 * dollars" is what a screen reader makes of `$0.163` and nobody counts money that way.
 */
function sayCost(usd: number): string {
	if (usd === 0) {
		return 'no cost';
	}
	// The same floor `formatCost` has, for the same reason: `0.00 cents` and `no cost` are the same
	// sentence to somebody listening, and one of them is about an answer that did cost something.
	if (usd < 0.0001) {
		return 'under a hundredth of a cent';
	}
	if (usd < 0.01) {
		return `${(usd * 100).toFixed(2)} cents`;
	}
	if (usd < 1) {
		return `${Math.round(usd * 100)} cents`;
	}
	return `${usd.toFixed(2)} US dollars`;
}
