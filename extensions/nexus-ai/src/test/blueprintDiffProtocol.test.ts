/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { describeDiffRefusal, drawableAsGraph } from '../pure/blueprintChange';

// Showing a change as a difference in the graph, and the one rule it must never break.
//
// A change has one place it is answered. The graph is a way of looking at one, so its yes and its
// no have to go back through the very calls the card's own buttons make - and the moment the change
// is answered anywhere, every drawing of it has to stop offering to answer it again. Neither of
// those is something the type checker can see: both are orderings and both would fail as a second
// dialog offering to apply something that has already been applied.

const ROOT = join(__dirname, '../../../..');

function read(...parts: string[]): string {
	return readFileSync(join(ROOT, ...parts), 'utf8');
}

const API = 'extensions/nexus-ai/src/api/nexusBlueprint.d.ts';
const PROVIDER = 'extensions/nexus-ai/src/chatViewProvider.ts';
const PANEL = 'extensions/nexus-ai/media/main.js';

/** The body of `showEditGraph`, which is where every rule in this file is either kept or broken. */
function showEditGraph(): string {
	const source = read(PROVIDER);
	const start = source.indexOf('private async showEditGraph(');
	assert.ok(start >= 0, 'showEditGraph is not where this test looks for it');
	const end = source.indexOf('\n\t}', start);
	return source.slice(start, end);
}

suite('Nexus AI - a change seen as a difference in the graph', () => {

	// The two extensions share a type and not a runtime, so the Blueprint's reasons arrive here as
	// bare words. A reason with no sentence for it reaches a card as nothing at all: the button is
	// pressed, the drawing does not appear, and the card says why in silence.
	test('every reason the Blueprint can give is one the card has words for', () => {
		const api = read(API);
		const start = api.indexOf('export type BlueprintDiffOutcome =');
		const declared = [...api.slice(start, api.indexOf(';', start)).matchAll(/'(\w+)'/g)]
			.map(one => one[1])
			.filter(one => one !== 'shown');
		assert.ok(declared.length >= 4, 'the outcomes are no longer a union of string literals');
		assert.deepStrictEqual(
			declared.map(reason => describeDiffRefusal(reason as Exclude<Parameters<typeof describeDiffRefusal>[0], never>).length > 0),
			declared.map(() => true));
	});

	test('the button the card draws is a message the extension answers', () => {
		const provider = read(PROVIDER);
		const panel = read(PANEL);
		assert.deepStrictEqual({
			drawn: panel.includes(`graph.dataset.edit = 'graph';`),
			sent: panel.includes(`graph: 'showEditGraph'`),
			declared: provider.includes(`| { type: 'showEditGraph'; index: number; block: number }`),
			answered: provider.includes(`case 'showEditGraph':`),
			// Only where there could be a graph at all, and that is decided on this side: the panel
			// draws and never works out for itself whether a path is one a Blueprint can read.
			gated: panel.includes('status.graphable'),
			given: provider.includes('graphable: drawableAsGraph('),
		}, {
			drawn: true, sent: true, declared: true, answered: true, gated: true, given: true,
		});
	});

	// A proposal drawn in the file is already in the buffer, so reading the document for the "before"
	// reads the after and shows the difference backwards - or, as it did in a running window, finds
	// nothing to place and refuses with "the lines it asked to change are not in the file". Which of
	// the two readings the buffer holds is a fact only this side has, so this side says both.
	test('the reading to compare against is said, never assumed to be what is in the buffer', () => {
		const body = showEditGraph();
		assert.deepStrictEqual({
			asksTheReview: body.includes('this.inlineReview.idFor(index, at)'),
			turnsTheBlockRound: body.includes('search: found.edit.replace, replace: found.edit.search'),
			saysBoth: /before: inFile \? other : text,\s*after: inFile \? text : other,/.test(body),
		}, {
			asksTheReview: true, turnsTheBlockRound: true, saysBoth: true,
		});
	});

	// The whole of the rule. The drawing may not apply anything, discard anything, or write to a
	// file: it hands the answer back to the card, and the card does what it has always done.
	test('answering in the drawing goes through the card and nowhere else', () => {
		const body = showEditGraph();
		assert.deepStrictEqual({
			yes: body.includes('this.settleOne(index, at)'),
			no: body.includes('this.dropOne(index, at)'),
			appliesNothingItself: !body.includes('edits.apply(') && !body.includes('workspace.applyEdit('),
			// The file as it would read is worked out here and written nowhere at all.
			writesNothing: !body.includes('applyEdit') && body.includes('placed.replacement'),
		}, {
			yes: true, no: true, appliesNothingItself: true, writesNothing: true,
		});
	});

	// A card answered from its own buttons, from Accept all, or from the widget in the file leaves a
	// drawing on the canvas offering to answer it a second time. `markEdit` is the one place every
	// one of those goes through, which makes it the one place this can be closed from.
	test('a change answered anywhere takes its own drawing down', () => {
		const provider = read(PROVIDER);
		const start = provider.indexOf('private markEdit(');
		const body = provider.slice(start, provider.indexOf('\n\t}', start));
		assert.deepStrictEqual({
			closes: body.includes('this.closeEditGraph(index, at)'),
			// Only for a state that is no longer waiting: closing on every mark would take a drawing
			// down while its change is still sitting there proposed.
			onlyWhenAnswered: /state !== 'proposed' && .*state !== 'held'/.test(body),
			// And only for a change something actually drew, or answering any edit at all would start
			// the Blueprint extension up to tell it about a drawing that never existed.
			remembered: provider.includes('this.graphed.get(id)'),
		}, {
			closes: true, onlyWhenAnswered: true, remembered: true,
		});
	});

	// Opening a comparison deliberately leaves the card's buttons live - it settles nothing, so nothing
	// redraws the card - which means the reader can answer while the Blueprint is still starting up or
	// working the difference out. Writing back a state captured before those waits brought a card they
	// had already discarded back to life, offering Apply again.
	test('a card answered while the drawing was being worked out is not brought back', () => {
		const provider = read(PROVIDER);
		const body = showEditGraph();
		assert.deepStrictEqual({
			// Asked again after each of the two waits, rather than answered once and closed over.
			asksAgain: (body.match(/if \(!waiting\(\)\)/g) ?? []).length === 2,
			onePlace: provider.includes('private stillWaiting(index: number, at: number): boolean {'),
			// Nothing is written back for a card that is no longer waiting...
			onlyWhileWaiting: /if \(now && \(now\.state === 'proposed' \|\| now\.state === 'held'\)\)/.test(body),
			// ...a comparison is not opened for one...
			checkedBeforeOpening: body.indexOf('if (!waiting()) {') < body.indexOf('await api.diff({'),
			// ...and one that was answered while the difference was being worked out is taken straight
			// back down, rather than left offering Accept for a change that was refused.
			closedIfAnsweredMeanwhile: /if \(!waiting\(\)\) \{\s*await api\.closeDiff\(id\);/.test(body),
			// The answer itself refuses too, because a drawing is a second surface with its own timing.
			answerGuarded: /private async settleOne[\s\S]{0,400}?if \(!this\.stillWaiting\(index, at\)\)/.test(provider)
				&& /private async dropOne[\s\S]{0,400}?if \(!this\.stillWaiting\(index, at\)\)/.test(provider),
		}, {
			asksAgain: true, onePlace: true, onlyWhileWaiting: true, checkedBeforeOpening: true,
			closedIfAnsweredMeanwhile: true, answerGuarded: true,
		});
	});

	// Whether a file has a graph at all is a fact about its path, not about how one answer went. Every
	// caller that did not think to mention it dropped the flag, so a change held back by the safety
	// check came back answerable with no way to see it drawn.
	test('whether a change can be drawn outlives the answers given to it', () => {
		const provider = read(PROVIDER);
		const start = provider.indexOf('private markEdit(');
		const body = provider.slice(start, provider.indexOf('\n\t}', start));
		assert.deepStrictEqual({
			declared: body.includes('graphable?: boolean'),
			// Carried across, and by `??` rather than by spread order: a caller passing the field as
			// undefined would otherwise drop it, since an own key wins over the one behind it.
			carried: body.includes('graphable: what.graphable ?? turn.edits?.[at]?.graphable'),
		}, {
			declared: true, carried: true,
		});
	});

	test('only the files a Blueprint can read are offered as a graph', () => {
		assert.deepStrictEqual([
			'src/checkout.ts', 'src/App.tsx', 'lib/util.js', 'lib/util.mjs',
			'README.md', 'package.json', 'notes.txt', 'style.css',
		].map(drawableAsGraph), [true, true, true, true, false, false, false, false]);
	});
});
