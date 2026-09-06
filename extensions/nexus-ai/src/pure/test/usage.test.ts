/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { ModelPrice, priceFor } from '../prices';
import {
	addUsage, costOf, crossed, formatCost, formatMs, formatTokens, ModelSpend, NO_USAGE, report,
	reported, speedOf, totalTokens, turnLine, UsageCounts, warningFor,
} from '../usage';

const ANTHROPIC: ModelPrice = { inputPerMTok: 5, outputPerMTok: 25, cachedInputPerMTok: 0.5, cacheWritePerMTok: 6.25 };

function spend(over: Partial<ModelSpend> & { usage: UsageCounts }): ModelSpend {
	return { model: 'anthropic/claude-opus-5', purse: 'key', price: { price: ANTHROPIC, from: 'table' }, ...over };
}

suite('Nexus AI - what an answer used', () => {

	suite('nothing counted is never a zero', () => {

		test('a backend that reported no counts has not reported zero of them', () => {
			assert.strictEqual(reported({ totalMs: 400 }), false);
			assert.strictEqual(totalTokens({ totalMs: 400 }), undefined);
		});

		test('a reply of genuinely zero tokens is a count', () => {
			assert.strictEqual(reported({ replyTokens: 0 }), true);
			assert.strictEqual(totalTokens({ promptTokens: 12, replyTokens: 0 }), 12);
		});

		test('a model that counted nothing gets its own row saying so, never a row of zeroes', () => {
			const said = report([spend({ model: 'gemini-cli/pro', purse: 'subscription', price: undefined, usage: { requests: 1, counted: 0 } })]);
			// Said, not left blank: an absence is how the panel draws a conversation nobody has asked
			// anything in yet, and "whatever answered does not say" is a different fact.
			assert.strictEqual(said.line, 'Tokens not reported');
			assert.deepStrictEqual(said.rows.map(one => [one.label, one.value]), [['gemini-cli/pro', 'not reported']]);
			assert.ok(said.rows[0].note!.includes('does not report tokens'));
		});

		test('a conversation nobody has asked anything in draws no strip at all', () => {
			assert.deepStrictEqual(report([]), { line: '', short: '', said: '', estimated: false, rows: [] });
		});

		// A turn refused before a request was ever made - a picture handed to a model that cannot see,
		// Agent mode handed a signed-in CLI - must not book a request that never happened, or the
		// conversation grows a `≥` and a sentence about missing counts that are not missing.
		test('a turn that never reached the wire is not a request that reported nothing', () => {
			const run = addUsage({ promptTokens: 1000, replyTokens: 100, requests: 1, counted: 1 }, NO_USAGE);
			assert.deepStrictEqual([run.requests, run.counted], [1, 1]);
			assert.ok(!turnLine(spend({ usage: run })).text.includes('≥'));
		});

		// The failure this whole rule exists to stop, on the one wire where it is most likely: Anthropic
		// announces the prompt on `message_start` and the reply at the end, and an agent step is cut
		// off in between. The request *is* counted, so a marker keyed on requests alone stays silent
		// while `replyTokens ?? 0` draws a definite `0↓` for a reply the model demonstrably wrote.
		test('a request that counted half of itself is a floor, and the half nobody counted is not a zero', () => {
			const half = { promptTokens: 9000, cachedPromptTokens: 5000, requests: 1, counted: 1 };
			const said = turnLine(spend({ usage: half }));
			assert.ok(!said.text.includes('0↓'), said.text);
			assert.ok(said.text.includes('≥9.0k↑'), said.text);
			assert.ok(!said.said.includes('0 out'), said.said);

			// And the total above the composer carries the same marker, or the two disagree about the
			// same tokens.
			assert.ok(report([spend({ usage: half })]).line.startsWith('≥9.0k tokens'), report([spend({ usage: half })]).line);

			const row = report([spend({ usage: half })]).rows[0];
			assert.ok(row.value.includes('≥9.0k in') && !row.value.includes('0 out'), row.value);
			assert.ok(row.note!.includes('The reply was not counted'), row.note);
		});

		test('a turn some of whose requests went uncounted says so rather than reporting a total', () => {
			const partial = addUsage(addUsage(undefined, { promptTokens: 100, replyTokens: 10, requests: 1, counted: 1 }), { requests: 1, counted: 0 });
			assert.deepStrictEqual([partial.requests, partial.counted], [2, 1]);
			assert.ok(turnLine(spend({ usage: partial })).text.includes('≥'));
		});
	});

	suite('adding up the steps of one turn', () => {

		test('a dozen requests are the sum of a dozen requests, not the last of them', () => {
			let run: UsageCounts | undefined;
			for (let step = 0; step < 3; step++) {
				run = addUsage(run, { promptTokens: 1000 * (step + 1), replyTokens: 50, requests: 1, counted: 1 });
			}
			assert.deepStrictEqual(
				[run!.promptTokens, run!.replyTokens, run!.requests, run!.counted],
				[6000, 150, 3, 3]);
		});

		test('adding nothing changes nothing', () => {
			const one = { promptTokens: 5, requests: 1, counted: 1 };
			assert.deepStrictEqual(addUsage(one, undefined), one);
		});

		test('the weaker claim about what a cost is wins', () => {
			const mixed = addUsage({ costUsd: 1, costBasis: 'billed' }, { costUsd: 2, costBasis: 'estimate' });
			assert.deepStrictEqual([mixed.costUsd, mixed.costBasis], [3, 'estimate']);
		});

		test('cache subsets add up as their own fields and stay subsets of the prompt', () => {
			const run = addUsage(
				{ promptTokens: 1000, cachedPromptTokens: 900, requests: 1, counted: 1 },
				{ promptTokens: 1200, cachedPromptTokens: 1100, cacheWriteTokens: 40, requests: 1, counted: 1 });
			assert.deepStrictEqual([run.promptTokens, run.cachedPromptTokens, run.cacheWriteTokens], [2200, 2000, 40]);
		});
	});

	suite('what it cost', () => {

		test('a cache hit is charged at the cache rate and the rest at the input rate', () => {
			// 100 fresh at $5, 900 cached at $0.50, 40 written at $6.25, 200 out at $25.
			const usd = costOf({ promptTokens: 1040, cachedPromptTokens: 900, cacheWriteTokens: 40, replyTokens: 200 }, ANTHROPIC);
			assert.strictEqual(usd, (100 * 5 + 900 * 0.5 + 40 * 6.25 + 200 * 25) / 1e6);
		});

		test('subsets bigger than the total they came from do not make a negative bill', () => {
			assert.strictEqual(costOf({ promptTokens: 10, cachedPromptTokens: 999 }, ANTHROPIC), 999 * 0.5 / 1e6);
		});

		test('what the backend measured beats anything worked out here', () => {
			assert.strictEqual(costOf({ promptTokens: 1e6, replyTokens: 1e6, costUsd: 0.04 }, ANTHROPIC), 0.04);
		});

		test('no price is no number, never a zero', () => {
			assert.strictEqual(costOf({ promptTokens: 1000, replyTokens: 100 }, undefined), undefined);
		});

		test('a price against counts nobody reported is still no number', () => {
			assert.strictEqual(costOf({ totalMs: 900 }, ANTHROPIC), undefined);
		});
	});

	suite('the line under one answer', () => {

		test('a model on this machine is shown its speed and never a price', () => {
			const said = turnLine({
				model: 'qwen2.5-coder:7b',
				purse: 'local',
				usage: { promptTokens: 5120, replyTokens: 342, replyMs: 2000, totalMs: 3400, requests: 1, counted: 1 },
			});
			assert.strictEqual(said.text, '171 tok/s · 5.1k↑ 342↓ · 3.4s · qwen2.5-coder:7b');
			assert.ok(!said.text.includes('$'));
		});

		test('an account billed per token puts the money first, because the line is cut from the right', () => {
			const said = turnLine(spend({ usage: { promptTokens: 18500, replyTokens: 342, replyMs: 2000, totalMs: 3400, requests: 1, counted: 1 } }));
			// The tilde: this figure came from the built-in price table, and the surface a reader
			// actually looks at has to say so as plainly as the strip does.
			assert.ok(said.text.startsWith('~$'), said.text);
			assert.ok(said.text.includes('18.5k↑ 342↓'), said.text);
		});

		test('a subscription is shown its tokens and no dollar figure at all', () => {
			const said = turnLine({
				model: 'claude-cli/sonnet',
				purse: 'subscription',
				usage: { promptTokens: 30943, replyTokens: 557, costUsd: 0.0397, costBasis: 'list', requests: 1, counted: 1 },
			});
			assert.ok(!said.text.includes('$'), said.text);
			assert.ok(said.text.includes('30.9k↑'), said.text);
		});

		test('what is said aloud is a sentence, not the punctuation on screen', () => {
			const said = turnLine(spend({ usage: { promptTokens: 100, replyTokens: 10, totalMs: 1200, requests: 1, counted: 1 } }));
			assert.ok(!said.said.includes('↑'));
			assert.ok(said.said.includes('100 tokens in, 10 out'), said.said);
		});

		test('a speed is not claimed off a measurement too short to be one', () => {
			assert.strictEqual(speedOf({ replyTokens: 3, replyMs: 4 }), undefined);
		});
	});

	suite('the strip above the composer', () => {

		test('nothing measured draws no strip - not an empty one, and not a zero', () => {
			assert.strictEqual(report([]).line, '');
		});

		test('a conversation on one account says its tokens and its estimated cost', () => {
			const said = report([spend({ usage: { promptTokens: 24000, replyTokens: 1200, requests: 2, counted: 2 } })]);
			assert.strictEqual(said.line, '25.2k tokens · ~$0.15');
			assert.strictEqual(said.estimated, true);
		});

		test('an estimate is marked as one and a measured figure is not', () => {
			const measured = report([spend({ price: undefined, usage: { promptTokens: 100, replyTokens: 10, costUsd: 0.5, requests: 1, counted: 1 } })]);
			assert.strictEqual(measured.estimated, false);
			assert.strictEqual(measured.line, '110 tokens · $0.50');
		});

		test('what survives the 170px floor is the money where there is any', () => {
			assert.strictEqual(report([spend({ usage: { promptTokens: 24000, replyTokens: 1200, requests: 1, counted: 1 } })]).short, '~$0.15');
		});

		test('and is the token count where there is none', () => {
			const local = report([{ model: 'qwen2.5-coder:7b', purse: 'local', usage: { promptTokens: 5000, replyTokens: 100, requests: 1, counted: 1 } }]);
			assert.strictEqual(local.short, '5.1k tokens');
		});

		test('two models are two rows, because their tokens do not add up to anything', () => {
			const said = report([
				spend({ usage: { promptTokens: 1000, replyTokens: 100, requests: 1, counted: 1 } }),
				{ model: 'qwen2.5-coder:7b', purse: 'local', usage: { promptTokens: 4000, replyTokens: 200, requests: 1, counted: 1 } },
			]);
			assert.deepStrictEqual(said.rows.map(one => one.label), ['anthropic/claude-opus-5', 'qwen2.5-coder:7b']);
			assert.ok(said.rows[1].note!.includes('costs time rather than money'));
		});

		test('a model with no published price says so and says what to do about it', () => {
			const said = report([spend({ price: undefined, usage: { promptTokens: 100, replyTokens: 10, requests: 1, counted: 1 } })]);
			assert.ok(said.rows[0].note!.includes('nexusAi.usage.prices'), said.rows[0].note);
			assert.strictEqual(said.line, '110 tokens');
		});

		test('a subscription row says the plan pays for it, and what list prices would have been', () => {
			const said = report([{
				model: 'claude-cli/sonnet',
				purse: 'subscription',
				usage: { promptTokens: 30943, replyTokens: 557, costUsd: 0.0397565, costBasis: 'list', requests: 1, counted: 1 },
			}]);
			assert.ok(said.rows[0].note!.includes('no per-token charge'), said.rows[0].note);
			assert.ok(said.rows[0].note!.includes('$0.04'), said.rows[0].note);
			assert.strictEqual(said.line, '31.5k tokens');
		});
	});

	suite('warning about a turn that went over', () => {

		test('a threshold of zero never fires', () => {
			assert.strictEqual(crossed(spend({ usage: { promptTokens: 1e6, replyTokens: 1e6, requests: 1, counted: 1 } }), { usd: 0, tokens: 0 }), false);
		});

		test('an expensive turn on a billed account crosses, and the sentence names the number', () => {
			const one = spend({ usage: { promptTokens: 300000, replyTokens: 20000, requests: 12, counted: 12 } });
			assert.strictEqual(crossed(one, { usd: 1 }), true);
			assert.ok(warningFor(one, { usd: 1 })!.includes('over the $1.00'), warningFor(one, { usd: 1 }));
		});

		test('a subscription is never warned about in dollars, because it is not charged in them', () => {
			const one: ModelSpend = {
				model: 'claude-cli/opus',
				purse: 'subscription',
				usage: { promptTokens: 900000, replyTokens: 50000, costUsd: 12, costBasis: 'list', requests: 20, counted: 20 },
			};
			assert.strictEqual(crossed(one, { usd: 1 }), false);
			assert.strictEqual(crossed(one, { tokens: 500000 }), true);
		});

		test('a local model can still cross a token threshold, because waiting costs something', () => {
			const one: ModelSpend = { model: 'qwen2.5-coder:7b', purse: 'local', usage: { promptTokens: 60000, replyTokens: 400, requests: 1, counted: 1 } };
			assert.strictEqual(crossed(one, { usd: 1, tokens: 50000 }), true);
		});
	});

	suite('the numbers as words', () => {

		test('tokens', () => {
			assert.deepStrictEqual(
				[342, 1000, 18543, 124500, 2400000].map(formatTokens),
				['342', '1.0k', '18.5k', '125k', '2.4M']);
		});

		test('money, four places under a cent, and never rounded down to free', () => {
			assert.deepStrictEqual(
				[0, 0.00001, 0.0042, 0.045, 0.15, 1.239].map(formatCost),
				['$0', '<$0.0001', '$0.0042', '$0.045', '$0.15', '$1.24']);
		});

		test('time', () => {
			assert.deepStrictEqual([840, 3400, 124000].map(formatMs), ['840ms', '3.4s', '2m 04s']);
		});

		// Every unit that can round up has to carry into the one above it. Each of these printed a
		// number that does not exist.
		test('a unit that rounds up carries, rather than printing a number nobody writes', () => {
			assert.deepStrictEqual([59_950, 119_500, 119_999, 3_599_500].map(formatMs), ['1m 00s', '2m 00s', '2m 00s', '60m 00s']);
			assert.deepStrictEqual([99_949, 99_950, 999_499, 999_500].map(formatTokens), ['99.9k', '100k', '999k', '1.0M']);
		});

		test('a cost too small to write out is still not read aloud as nothing', () => {
			// 30 tokens on the cheapest model there is: three hundredths of a cent, which the drawn
			// form has always refused to round down to `$0` and the spoken one used to call `0.00 cents`.
			const tiny = turnLine(spend({
				price: { price: { inputPerMTok: 1, outputPerMTok: 5 }, from: 'table' },
				usage: { promptTokens: 20, replyTokens: 2, requests: 1, counted: 1 },
			}));
			assert.ok(tiny.text.includes('<$0.0001'), tiny.text);
			assert.ok(tiny.said.includes('under a hundredth of a cent'), tiny.said);
			assert.notStrictEqual(tiny.said, turnLine(spend({ usage: {} })).said);
		});
	});

	suite('which price applies', () => {

		test('a model on this machine has no price and cannot be given one', () => {
			assert.strictEqual(priceFor(undefined, 'qwen2.5-coder:7b'), undefined);
		});

		test('the longest matching prefix wins, so a dated snapshot is still priced', () => {
			assert.strictEqual(priceFor('anthropic', 'claude-haiku-4-5-20251001')!.price.inputPerMTok, 1);
			assert.strictEqual(priceFor('anthropic', 'claude-opus-5')!.price.outputPerMTok, 25);
		});

		test('a model nothing here knows gets no price rather than a plausible one', () => {
			assert.strictEqual(priceFor('anthropic', 'claude-something-new'), undefined);
			assert.strictEqual(priceFor('openrouter', 'anthropic/claude-sonnet-4.5'), undefined);
		});

		test('what the reader wrote outranks the table and what the service published', () => {
			const written = priceFor('anthropic', 'claude-opus-5', {
				overrides: { 'anthropic/claude-opus-5': { input: 1, output: 2 } },
				live: { inputPerMTok: 9, outputPerMTok: 9 },
			});
			assert.deepStrictEqual([written!.from, written!.price.inputPerMTok], ['reader', 1]);
		});

		test('what the service published outranks the table', () => {
			const live = priceFor('anthropic', 'claude-opus-5', { live: { inputPerMTok: 9, outputPerMTok: 9 } });
			assert.deepStrictEqual([live!.from, live!.price.inputPerMTok], ['service', 9]);
		});

		// Each of these is a plausible edit of settings.json, and each of them used to price every
		// model in the panel with a number nobody could account for.
		test('a hand-written price that is not a price is refused rather than believed', () => {
			const of = (overrides: Record<string, unknown>) => priceFor('anthropic', 'claude-opus-5', { overrides });
			// An empty key is a prefix of every model id on every service, and outranks the table.
			assert.strictEqual(of({ '': { input: 999, output: 999 } })!.from, 'table');
			// A rate that overflows the arithmetic draws `$Infinity` and trips the warning every turn.
			assert.strictEqual(of({ 'claude': { input: 1e308, output: 1e308 } })!.from, 'table');
			assert.strictEqual(of({ 'claude': { input: -1, output: 1 } })!.from, 'table');
		});

		test('a service id that happens to be a property of every object does not throw', () => {
			for (const id of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
				assert.strictEqual(priceFor(id, 'claude-opus-5'), undefined, id);
			}
		});

		test('a figure that is not a number is no figure at all', () => {
			assert.strictEqual(costOf({ promptTokens: 1e308, replyTokens: 1e308, requests: 1, counted: 1 }, { inputPerMTok: 1e308, outputPerMTok: 1e308 }), undefined);
			assert.deepStrictEqual([formatTokens(NaN), formatMs(NaN), formatCost(NaN)], ['?', '?', '$0']);
		});

		test('an override entry missing a rate is ignored rather than half-applied', () => {
			assert.strictEqual(priceFor('anthropic', 'claude-opus-5', { overrides: { 'anthropic/claude-opus-5': { input: 1 } } })!.from, 'table');
			assert.strictEqual(priceFor('anthropic', 'claude-opus-5', { overrides: { 'anthropic/claude-opus-5': 'cheap' } })!.from, 'table');
		});

		test('a bare key matches any service, and a key naming this one beats it', () => {
			assert.strictEqual(priceFor('groq', 'llama-3.3-70b-versatile', { overrides: { 'llama': { input: 7, output: 7 } } })!.price.inputPerMTok, 7);
			assert.strictEqual(priceFor('groq', 'llama-3.3-70b-versatile', {
				overrides: { 'llama-3.3-70b-versatile': { input: 7, output: 7 }, 'groq/llama': { input: 3, output: 3 } },
			})!.price.inputPerMTok, 3);
		});

		test('an OpenRouter model id is not read as a service prefix of its own', () => {
			// `anthropic/claude-…` is a *model* on OpenRouter. A key like that is about the model.
			const found = priceFor('openrouter', 'anthropic/claude-sonnet-4.5', {
				overrides: { 'anthropic/claude-sonnet-4.5': { input: 3, output: 15 } },
			});
			assert.deepStrictEqual([found!.from, found!.price.outputPerMTok], ['reader', 15]);
		});
	});
});
