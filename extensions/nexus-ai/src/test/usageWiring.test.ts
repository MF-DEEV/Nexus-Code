/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

// The join between what a request counted and what the reader is shown.
//
// Everything about *what to say* is in `pure/usage.ts` and tested there without a browser. What is
// left is three facts that live only in the text: that both tool loops add their steps up rather
// than keeping the last one, that the panel is handed words and works nothing out for itself, and
// that the strip reaches for ids the markup actually has. None of the three type-checks - the loops
// are ordinary assignments, and the panel is a separate compilation that neither side checks.

const ROOT = path.join(__dirname, '..', '..');

function read(...parts: string[]): string {
	return fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
}

suite('Nexus AI - counting what a turn used', () => {

	// The bug this exists to stop: one turn of Agent mode is a dozen requests, each carrying the
	// whole history and every tool result so far, and the last of them is the cheapest. Keeping the
	// last step's numbers reported a fraction of what the expensive mode actually spent - which is
	// worse than reporting nothing, because it is believable.
	test('both loops add their steps up rather than keeping the last one', () => {
		const agent = read('src', 'agent', 'agentSession.ts');
		const panel = read('src', 'chatViewProvider.ts');
		assert.deepStrictEqual({
			agentAdds: agent.includes('stats = addUsage(stats, counted ?? NOTHING_COUNTED);'),
			agentAddsItsLastWord: agent.includes('stats = addUsage(stats, last.stats);'),
			panelAdds: /stats = addUsage\(stats, await this\.provider\.chat\(/.test(panel),
			// The shape that was there before, and the one thing that must not come back.
			neitherReplaces: !/stats = await this\.provider\.chat\(/.test(agent + panel),
		}, { agentAdds: true, agentAddsItsLastWord: true, panelAdds: true, neitherReplaces: true });
	});

	// A step that ends in a tool call is **aborted** the moment the call is whole, so that nothing the
	// model writes after it is ever read. An aborted request throws, and its counts went with it:
	// measured against `qwen2.5-coder:7b` on a two-file project, a run of three requests reported one.
	// So the counts come off the wire as they arrive, and a request that reported nothing is still a
	// request - which is what makes the line say "at least" rather than a total that is not one.
	test('a step cut short still counts as a request, whether or not it counted anything', () => {
		const agent = read('src', 'agent', 'agentSession.ts');
		assert.deepStrictEqual({
			readsTheWire: agent.includes('onUsage: one => { counted = one; },'),
			// Not the same thing as a request that reported zero, and named so it cannot become one.
			hasAWordForNothing: agent.includes('const NOTHING_COUNTED: UsageCounts = { requests: 1, counted: 0 };'),
			// Every path out of the request: cut, stopped, and failed.
			countsEveryPath: (agent.match(/addUsage\(stats, counted \?\? NOTHING_COUNTED\)/g) ?? []).length >= 3,
		}, { readsTheWire: true, hasAWordForNothing: true, countsEveryPath: true });
	});

	// A run of a dozen requests is the one place where a total that arrives only at the end arrives
	// too late to act on, so the panel is told after every one of them.
	test('a long run reports what it has spent while it is still spending it', () => {
		const agent = read('src', 'agent', 'agentSession.ts');
		const panel = read('src', 'chatViewProvider.ts');
		assert.deepStrictEqual({
			agentOffersIt: agent.includes('readonly onUsage?: (usage: UsageCounts) => void;'),
			agentCallsIt: (agent.match(/hooks\.onUsage\?\.\(stats\);/g) ?? []).length >= 4,
			panelListens: panel.includes('onUsage: usage => this.noteUsage(usage, run)'),
			panelCountsItsOwnLoop: panel.includes('this.noteUsage(stats, run);'),
			// And every one of them carries the run it belongs to. A run abandoned mid-flight unwinds
			// a microtask after `chat()` has synchronously built the next question's stream, so an
			// unguarded write puts one model's tokens on another model's answer.
			guardedByTheRun: panel.includes('if (run !== this.run || !this.stream) {'),
		}, { agentOffersIt: true, agentCallsIt: true, panelListens: true, panelCountsItsOwnLoop: true, guardedByTheRun: true });
	});

	// Whether an answer may be shown a price at all is the most consequential judgement in this
	// feature. It is made once, in pure code that can be read and tested; a second answer in the
	// webview would be one nobody could check and one that would drift.
	test('the panel draws the words and works out no number of its own', () => {
		const drawn = read('media', 'main.js');
		const strip = /function drawUsage\([\s\S]*?\n\t\}/.exec(drawn)?.[0] ?? '';
		assert.ok(strip.length > 0, 'the strip is drawn somewhere');
		assert.deepStrictEqual({
			// No price is written down here and no dollar figure is worked out here. `took()` still
			// formats a duration for the trail, which is why this names money rather than arithmetic.
			noMoneyMaths: !/PerMTok|1_000_000|1e6|\$\$\{|'\$'/.test(drawn),
			// The old shape: the panel worked out tokens per second from two raw fields. Whatever
			// replaces it must not go back to reading the numbers.
			noRawCounts: !/replyTokens|promptTokens|costUsd/.test(drawn),
			readsWhatItIsGiven: strip.includes('usage.line') && strip.includes('usage.rows'),
		}, { noMoneyMaths: true, noRawCounts: true, readsWhatItIsGiven: true });
	});

	// `short` is a *different sentence*, not a truncation of the long one, so it has to be drawn and
	// switched. Left computed and never drawn - which is how it shipped first - the money silently
	// falls off the right of a narrow panel and nothing anywhere says it did.
	test('the narrow form of the line is drawn, and switched by the panel\'s own width', () => {
		const drawn = read('media', 'main.js');
		const styles = read('media', 'main.css');
		const floor = /@container panel \(max-width: 210px\) \{[\s\S]*?\n\}/.exec(styles)?.[0] ?? '';
		assert.deepStrictEqual({
			bothAreWritten: drawn.includes(`$('usage-line').textContent = usage.line;`) && drawn.includes(`$('usage-short').textContent = usage.short;`),
			theWideOneGoes: /#usage-line \{\s*display: none;/.test(floor),
			theNarrowOneArrives: /#usage-short \{\s*display: block;/.test(floor),
		}, { bothAreWritten: true, theWideOneGoes: true, theNarrowOneArrives: true });
	});

	test('every element the strip reaches for is one the markup has', () => {
		const drawn = read('media', 'main.js');
		const markup = read('media', 'panel.html');
		const wanted = [...new Set([...drawn.matchAll(/\$\('(usage[a-z-]*)'\)/g)].map(one => one[1]))];
		assert.ok(wanted.length >= 5, wanted.join(', '));
		assert.deepStrictEqual(wanted.filter(one => !markup.includes(`id="${one}"`)), []);
	});

	// The strip is a total for the conversation, so it has to be right after every one of the things
	// that change what the conversation is - including the ones that empty it.
	test('the strip is redrawn by everything that changes what the conversation is', () => {
		const panel = read('src', 'chatViewProvider.ts');
		const after = (marker: string): boolean => {
			const at = panel.indexOf(marker);
			return at >= 0 && panel.indexOf('this.sendUsage();', at) - at < 900;
		};
		assert.deepStrictEqual({
			whenAnAnswerLands: after(`type: 'done'`),
			whenTheViewIsRebuilt: after('this.sendIconFont();'),
			whenTheConversationIsEmptied: after(`this.post({ type: 'cleared' });`),
			whenAnEarlierOneIsOpened: after('void this.refreshChanges().then(()'),
			// A setting is the one thing that can take it off the screen with no question asked, so
			// it is the one thing that has to redraw without one.
			whenTheSettingChanges: panel.includes(`change.affectsConfiguration('nexusAi.usage')`),
		}, {
			whenAnAnswerLands: true,
			whenTheViewIsRebuilt: true,
			whenTheConversationIsEmptied: true,
			whenAnEarlierOneIsOpened: true,
			whenTheSettingChanges: true,
		});
	});

	// A published price is read on the `/models` call, and then has four hops to survive before the
	// panel can use it. It survived none of them at first: `cloudConnections` mapped the list to
	// names, so `ModelInfo.price` was set by the provider and dropped one line later, and the whole
	// live-price path was unreachable in a running window while every test of it passed.
	test('a price the service published survives every hop to the panel', () => {
		const wire = read('src', 'providers', 'openAiProvider.ts');
		const connections = read('src', 'cloudConnections.ts');
		const panel = read('src', 'chatViewProvider.ts');
		assert.deepStrictEqual({
			readOffTheList: wire.includes('const price = openRouterPrice(one.pricing);'),
			keptWhenListing: connections.includes('prices = Object.fromEntries(listed.filter(one => one.price).map(one => [one.name, one.price!]));'),
			// Reconnecting on startup is deliberately offline, so what was read has to be written down
			// or the whole path works only in the session where the key was typed.
			written: connections.includes('await this.remember(service, { baseUrl, models: live, prices, pricesReadOn: today() });'),
			readBack: connections.includes('this.priced.set(service, { prices: connection.prices, readOn: connection.pricesReadOn });'),
			putOnTheModel: connections.includes('...(price ? { price, priceReadOn: priced!.readOn } : {}),'),
			usedByThePanel: panel.includes('live: listed?.price,') && panel.includes('liveReadOn: listed?.priceReadOn,'),
		}, {
			readOffTheList: true,
			keptWhenListing: true,
			written: true,
			readBack: true,
			putOnTheModel: true,
			usedByThePanel: true,
		});
	});

	test('every setting the code reads is one the manifest declares', () => {
		const panel = read('src', 'chatViewProvider.ts');
		const manifest = JSON.parse(read('package.json')) as { contributes: { configuration: { properties: Record<string, unknown> } } };
		const declared = new Set(Object.keys(manifest.contributes.configuration.properties));
		const read_ = [...new Set([...panel.matchAll(/get<[^>]*>\('(usage\.[a-zA-Z.]+)'/g)].map(one => `nexusAi.${one[1]}`))];
		assert.ok(read_.length >= 4, read_.join(', '));
		assert.deepStrictEqual(read_.filter(one => !declared.has(one)), []);
	});
});
