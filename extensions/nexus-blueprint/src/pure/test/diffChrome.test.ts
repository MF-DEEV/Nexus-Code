/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';

// What the canvas paints a difference with, held against what it is allowed to paint with.
//
// A state added to the model and not to the stylesheet is a node marked with a class nothing draws:
// the drawing looks finished and one kind of change is invisible in it. Nothing type-checks the gap
// between a TypeScript union, a template string in a webview and a CSS file, so it is checked here.

const HERE = join(__dirname, '..', '..', '..');

function read(...parts: string[]): string {
	return readFileSync(join(HERE, ...parts), 'utf8');
}

/** The string literals a union in the model is made of. */
function literalsOf(source: string, name: string): string[] {
	const start = source.indexOf(`export type ${name} =`);
	assert.ok(start >= 0, `${name} is not declared where this test looks for it`);
	return [...source.slice(start, source.indexOf(';', start)).matchAll(/'(\w+)'/g)].map(one => one[1]);
}

suite('Nexus Blueprint - what a difference is drawn with', () => {

	test('every state a node can be in is a state the stylesheet paints', () => {
		const css = read('media', 'canvas.css');
		const states = literalsOf(read('src', 'pure', 'diffModel.ts'), 'NodeChange');
		assert.deepStrictEqual(
			states.map(state => css.includes(`.node.diff-${state}`)),
			states.map(() => true));
	});

	test('every state a wire can be in is a state the stylesheet paints', () => {
		const css = read('media', 'canvas.css');
		const states = literalsOf(read('src', 'pure', 'diffModel.ts'), 'WireChange');
		assert.deepStrictEqual(
			states.map(state => css.includes(`.wire.diff-${state}`)),
			states.map(() => true));
	});

	// Colour is the second half of every state here, never the whole of it: this product's default
	// themes are monochrome, so a reader who cannot tell two greys apart still has a border style
	// and a mark in the corner. If that ever stops being true the drawing stops working for them.
	test('no state is told apart by its colour alone', () => {
		const css = read('media', 'canvas.css');
		const shapes = {
			added: /\.node\.diff-added \{[^}]*border: 2px solid/,
			removed: /\.node\.diff-removed \{[^}]*border: 2px dashed/,
			changed: /\.node\.diff-changed \{[^}]*box-shadow: inset/,
			moved: /\.node\.diff-moved \{[^}]*border: 2px dashed/,
			removedWire: /\.wire\.diff-removed \{[^}]*stroke-dasharray/,
			removedTitle: /\.node\.diff-removed \.node-title \{[^}]*line-through/,
			mark: /\.diff-badge \{/,
		};
		assert.deepStrictEqual(
			Object.fromEntries(Object.entries(shapes).map(([name, pattern]) => [name, pattern.test(css)])),
			Object.fromEntries(Object.keys(shapes).map(name => [name, true])));
	});

	// A theme is under no obligation to define anything, and `var()` with nothing behind it paints
	// nothing at all. Every one of these is read with a colour of our own behind it.
	test('every colour taken from the theme has one of ours behind it', () => {
		const js = read('media', 'canvas.js');
		const table = js.slice(js.indexOf('const DIFF_COLOURS = {'), js.indexOf('};', js.indexOf('const DIFF_COLOURS = {')));
		const rows = [...table.matchAll(/\[('--vscode-[\w-]+'), ('#[0-9a-f]{6}'), ('#[0-9a-f]{6}')\]/g)];
		assert.deepStrictEqual({ rows: rows.length, states: table.match(/^\t\t\w+:/gm)?.length }, { rows: 3, states: 3 });
	});

	// Boxes are moved frame by frame from JavaScript, and neither reduce-motion switch reaches that:
	// the media query and the workbench's own class both reach stylesheets. Both have to be read out
	// loud here or a reader who asked for no motion gets the one piece of motion on this canvas.
	test('the travelling reads both reduce-motion switches itself', () => {
		const js = read('media', 'canvas.js');
		const start = js.indexOf('function reducedMotion()');
		const body = js.slice(start, js.indexOf('\n\t}', start));
		assert.deepStrictEqual({
			workbench: body.includes('vscode-reduce-motion'),
			system: body.includes('prefers-reduced-motion: reduce'),
			used: js.includes('const quiet = reducedMotion();'),
		}, {
			workbench: true, system: true, used: true,
		});
	});

	// A reader who has asked for no motion must not simply get the movement all at once instead: a cut
	// between two layouts moves two thirds of the drawing with nothing to explain it, which is the
	// unreadable thing the travelling exists to avoid, reached by a different route. So with motion
	// off every state is laid out on the middle one's places and nothing moves at all.
	test('with motion off the three states are laid out alike rather than cut between', () => {
		const js = read('media', 'canvas.js');
		assert.deepStrictEqual({
			states: js.includes('layout: reducedMotion() ? diff.states.both.layout : state.layout,'),
			afterTravelling: js.includes('current.layout = quiet ? union.layout : to.layout;'),
			// And it is said out loud, because it is a promise being traded rather than kept quietly.
			said: js.includes('Motion is off, so all three are laid out alike'),
		}, {
			states: true, afterTravelling: true, said: true,
		});
	});

	// Every one of the three drawings is laid out from spans this code made up, so an edit planned
	// against one would replace whatever now sits at those bytes. The canvas stops offering them and
	// this is the guard behind that, because a webview is a program and its messages are input.
	test('nothing that writes to the file is honoured while a comparison is up', () => {
		const panel = read('src', 'canvasPanel.ts');
		const start = panel.indexOf('private static readonly WRITES');
		const list = panel.slice(start, panel.indexOf(']);', start));
		const writes = [...list.matchAll(/'(\w+)'/g)].map(one => one[1]);
		assert.deepStrictEqual({
			refused: ['edit', 'insertTemplate', 'wrapPin', 'removeNodes', 'paste', 'applyChanges'].every(one => writes.includes(one)),
			// Asking to see something drawn is a read, and it is the one thing still reachable from a
			// list that a comparison is covering.
			readsAreNot: !writes.includes('reviewAsGraph'),
			guarded: panel.includes('if (this.diff && CanvasPanel.WRITES.has(message.type))'),
		}, {
			refused: true, readsAreNot: true, guarded: true,
		});
	});

	// Answering switches both buttons off, because the answer takes a moment to be carried out and
	// two answers to one change is the failure this whole surface exists to avoid. Nothing ever
	// switched them back on again, so the second comparison of a session opened onto a bar that was
	// there, looked pressable and did nothing - found by pressing Accept in a running window.
	test('the answer buttons come back on every time a comparison is drawn', () => {
		const js = read('media', 'canvas.js');
		const start = js.indexOf('function drawDiffChrome()');
		const body = js.slice(start, js.indexOf('\n\t}', start));
		assert.deepStrictEqual({
			accept: body.includes('diffChrome.accept.disabled = false;'),
			reject: body.includes('diffChrome.reject.disabled = false;'),
			// And they are switched off when one is pressed, or a second click lands while the first
			// answer is still being carried out.
			offWhenAnswered: js.includes('diffChrome.accept.disabled = true;'),
		}, {
			accept: true, reject: true, offWhenAnswered: true,
		});
	});

	// A leg of the journey lasts the better part of a second, and in that time the change can be
	// answered from the panel or the file can move underneath - both of which end the comparison. Read
	// after the wait, `diff` is nothing and the leg throws halfway through, leaving the canvas holding
	// a drawing of two readings with no bar over it and no way back.
	test('travelling gives up where the comparison it was travelling through has ended', () => {
		const js = read('media', 'canvas.js');
		const start = js.indexOf('async function travelTo(target)');
		const body = js.slice(start, js.indexOf('\n\tfunction wireKeyOf', start));
		assert.deepStrictEqual({
			// Everything it needs is taken before the first wait, so nothing is read off `diff` after.
			taken: body.includes('const union = diff.states.both;') && body.includes('const slideMs = diff.slideMs;'),
			// One look for each of the three waits a leg can make.
			looksAfterEveryWait: (body.match(/if \(gone\(\)\)/g) ?? []).length === 3,
			// And the journey itself stops rather than walking on to a leg of a comparison that is over.
			journeyStops: js.includes('if (diff !== mine) {'),
			// However it ends, the canvas must not be left thinking it is still travelling.
			neverWedged: js.includes('} finally {\n\t\t\tsliding = false;\n\t\t}'),
		}, {
			taken: true, looksAfterEveryWait: true, journeyStops: true, neverWedged: true,
		});
	});

	// A comparison asked for on a file whose canvas is not open opens one, and a webview that has
	// only just been created is not listening yet: the message went out before anything could hear
	// it, and the canvas's own first drawing of the file landed on top of it. Found by pressing Show
	// as graph on a card with no canvas open - the bar had the right counts in it and was not shown.
	test('a comparison survives the canvas being built underneath it', () => {
		const panel = read('src', 'canvasPanel.ts');
		const start = panel.indexOf('case \'ready\':');
		const body = panel.slice(start, panel.indexOf('case \'diffSettle\':', start));
		assert.deepStrictEqual({
			sentAgain: body.includes('this.post({ type: \'diff\', diff: this.drawn })'),
			// After the drawing of the file, because that is the message which takes a comparison down.
			afterTheRender: body.indexOf('this.render();') < body.indexOf('type: \'diff\''),
			kept: panel.includes('private drawn?: DiffDrawing;'),
			// And let go of when it ends, or the next canvas would open onto the last one.
			letGo: (panel.match(/this\.drawn = undefined;/g) ?? []).length === 2,
		}, {
			sentAgain: true, afterTheRender: true, kept: true, letGo: true,
		});
	});

	// Saying no writes nothing to the file, so nothing else draws it again: without this the
	// comparison came down, the ordinary chrome came back, and what it came back over was still a
	// picture of two readings being offered as the file.
	test('answering a comparison draws the file again', () => {
		const panel = read('src', 'canvasPanel.ts');
		const start = panel.indexOf('private settleDiff(');
		const body = panel.slice(start, panel.indexOf('\n\t}', start));
		assert.deepStrictEqual({
			draws: body.includes('this.drawPending();'),
			// Before the answer goes out, so whoever carries it out draws over a live canvas.
			beforeTheAnswer: body.indexOf('this.drawPending();') < body.indexOf('diff.settled('),
		}, {
			draws: true, beforeTheAnswer: true,
		});
	});

	// A set of proposals can arrive while a comparison is up, and it is about some other function -
	// the one on screen is the one being compared. Drawing that function is refused for as long as the
	// comparison lasts, so left alone the canvas came back on the function it was on, under a list
	// describing a different one.
	test('a comparison coming down lands on the function whatever is waiting is about', () => {
		const panel = read('src', 'canvasPanel.ts');
		const start = panel.indexOf('private drawPending(): void {');
		const body = panel.slice(start, panel.indexOf('\n\t}', start));
		assert.deepStrictEqual({
			asksWhatIsWaiting: body.includes('this.pending!.fn'),
			drawsIt: body.includes('this.show(waiting);'),
			// And falls back to drawing whatever was on screen when nothing is waiting.
			otherwise: body.includes('this.render();'),
		}, {
			asksWhatIsWaiting: true, drawsIt: true, otherwise: true,
		});
	});

	// The caret is in the file and a comparison is of two readings, so the ids it points at belong to
	// neither drawing. Following it drew the ordinary function over the comparison while the bar
	// stayed up, still offering to accept a change nobody could see - a second place to answer.
	test('the caret moving does not draw over a comparison', () => {
		const panel = read('src', 'canvasPanel.ts');
		const start = panel.indexOf('private followCursor(');
		const body = panel.slice(start, panel.indexOf('\n\t}', start));
		assert.ok(body.indexOf('if (this.diff) {') < body.indexOf('this.document.offsetAt('),
			'followCursor works out where the caret is before asking whether a comparison is up');
	});

	// Refusing only the drawing was not enough: the choice outlived the refusal, so a message asking
	// for another function while a comparison was up left the comparison on screen and then, the
	// moment it ended, drew a function nobody had asked for. Found by forcing the message in a
	// running window. Which function is on screen is one decision, made in one place.
	test('which function is drawn is one decision and it is guarded once', () => {
		const panel = read('src', 'canvasPanel.ts');
		const start = panel.indexOf('private show(index: number): void {');
		const body = panel.slice(start, panel.indexOf('\n\t}', start));
		assert.deepStrictEqual({
			guarded: body.includes('if (this.diff || index < 0 || index >= this.blueprints.length)'),
			// Nowhere else may set it. `read` clamping it back into range is not a choice.
			onlyPlace: (panel.match(/this\.active = /g) ?? []).length === 2,
		}, {
			guarded: true, onlyPlace: true,
		});
	});

	// There turned out to be five ways to draw the file over a live comparison - picking another
	// function, climbing out of a callback, drawing a ring, a review arriving for another function,
	// and the open command being run again. Each took the bar off the screen while this side went on
	// holding the comparison, so every gesture was refused for the sake of something invisible and
	// the proposal waited for an answer that could no longer be given. An invariant kept at five call
	// sites is one that will be forgotten at the sixth, so it is kept in `render` itself.
	test('nothing draws the file while a comparison is up', () => {
		const panel = read('src', 'canvasPanel.ts');
		const start = panel.indexOf('private render(): void {');
		const body = panel.slice(start, panel.indexOf('\n\t}', start));
		assert.deepStrictEqual({
			guarded: body.indexOf('if (this.diff) {') < body.indexOf('this.read();'),
			// And the two that legitimately draw again let go of the comparison before they ask.
			settleLetsGoFirst: /this\.diff = undefined;[\s\S]*?this\.drawPending\(\);[\s\S]*?diff\.settled\(/.test(panel),
		}, {
			guarded: true, settleLetsGoFirst: true,
		});
	});

	// A save reports itself as a change with nothing in it - the dirty flag flipped - and so does the
	// encoding being set. Taking a comparison down for one means Ctrl+S throws away the drawing
	// somebody was reading, for nothing.
	test('a save is not a reading that stopped being true', () => {
		const panel = read('src', 'canvasPanel.ts');
		const start = panel.indexOf('onDidChangeTextDocument(event =>');
		const body = panel.slice(start, panel.indexOf('}));', start));
		assert.ok(body.indexOf('event.contentChanges.length === 0') < body.indexOf('this.endDiff('),
			'a change with nothing in it ends the comparison');
	});

	// Every frame of a slide writes `current.layout` and rebuilds `geometry` out of the comparison's
	// own names. One landing after the comparison has ended writes those over a drawing of the real
	// file, where no name matches - so every wire loses both ends and collapses to the origin, and the
	// minimap, dragging and selection go with it. Accepting mid-travel was enough to do it.
	test('a slide stops where the comparison it belongs to has ended', () => {
		const js = read('media', 'canvas.js');
		const start = js.indexOf('function slide(from, to, ms, gone)');
		assert.ok(start >= 0, 'slide is no longer told how to know it has been abandoned');
		const body = js.slice(start, js.indexOf('\n\t}', start));
		assert.ok(body.indexOf('if (gone()) {') < body.indexOf('current.layout ='),
			'a frame writes the comparison\'s layout before asking whether it still exists');
	});

	// Each of these is followed by a fresh drawing of the file, which ends by saying how many nodes it
	// has - so every reason a comparison ended was on screen for less than a frame and nobody read one.
	test('why a comparison ended outlives the drawing that follows it', () => {
		const js = read('media', 'canvas.js');
		assert.deepStrictEqual({
			kept: js.includes('ending = reason;'),
			saidInstead: js.includes('say(ending || count, false);'),
			// Held for a few seconds rather than for one drawing: answering often changes the file, so
			// the canvas is drawn a second time a moment later and a one-shot was wiped by that.
			outlivesOneDrawing: js.includes('Date.now() > endingUntil'),
			letGo: js.includes('ending = undefined;'),
		}, {
			kept: true, saidInstead: true, outlivesOneDrawing: true, letGo: true,
		});
	});

	test('the file moving under a comparison ends it rather than redrawing beneath it', () => {
		const panel = read('src', 'canvasPanel.ts');
		const start = panel.indexOf('onDidChangeTextDocument(event =>');
		const body = panel.slice(start, panel.indexOf('}));', start));
		assert.ok(body.indexOf('this.endDiff(') < body.indexOf('this.renderSoon();'),
			'a text change redraws the canvas before it ends the comparison');
	});
});
