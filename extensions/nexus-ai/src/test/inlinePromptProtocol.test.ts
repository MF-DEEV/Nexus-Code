/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';

// The wire between the prompt bar and the model, which no type checker sees.
//
// The bar is drawn in the workbench and the model is asked from the extension, and those are two
// compilations that share nothing. A field renamed on one side is not an error on the other; it is
// a request that arrives with `undefined` where the code was meant to be, and a model politely
// writing a function out of nothing. The same goes for the command ids: one side calls a string and
// the other registers a string, and a typo is a key that does nothing at all.

const ROOT = join(__dirname, '../../../..');

function read(...parts: string[]): string {
	return readFileSync(join(ROOT, ...parts), 'utf8');
}

function fieldsOf(source: string, name: string): string[] {
	const start = source.indexOf(`interface ${name} {`);
	assert.ok(start >= 0, `${name} is not declared where this test looks for it`);
	const body = source.slice(start, source.indexOf('\n}', start));
	return [...body.matchAll(/^\t(?:readonly )?(\w+)\??:/gm)].map(one => one[1]).sort();
}

function found(source: string, pattern: RegExp): string[] {
	return [...new Set([...source.matchAll(pattern)].map(one => one[1]))].sort();
}

const CORE_PROMPT = 'src/vs/workbench/contrib/nexus/browser/inlinePrompt.ts';
const CORE_WIDGET = 'src/vs/workbench/contrib/nexus/browser/inlinePromptWidget.ts';
const CORE_CONTRIBUTION = 'src/vs/workbench/contrib/nexus/browser/nexus.contribution.ts';
const CORE_INLINE_EDIT = 'src/vs/workbench/contrib/nexus/browser/inlineEditController.ts';
const SERVICE = 'extensions/nexus-ai/src/inlinePrompt.ts';
const ENTRY = 'extensions/nexus-ai/src/extension.ts';

suite('Nexus AI - the prompt bar and the model agree about what is sent', () => {

	test('the request has the same fields on both sides', () => {
		assert.deepStrictEqual(
			fieldsOf(read(SERVICE), 'PromptRequest'),
			fieldsOf(read(CORE_PROMPT), 'INexusPromptRequest'));
	});

	test('the outcome has the same fields on both sides', () => {
		assert.deepStrictEqual(
			fieldsOf(read(SERVICE), 'PromptOutcome'),
			fieldsOf(read(CORE_PROMPT), 'INexusPromptOutcome'));
	});

	test('what the bar is told about the model has the same fields on both sides', () => {
		assert.deepStrictEqual(
			fieldsOf(read(SERVICE), 'PromptModel'),
			fieldsOf(read(CORE_PROMPT), 'INexusPromptModel'));
	});

	// A quick fix hands the bar its lines and its sentence by number and by name, and a field renamed
	// on one side opens the bar over line `undefined`.
	test('what a quick fix hands the bar has the same fields on both sides', () => {
		assert.deepStrictEqual(
			fieldsOf(read(SERVICE), 'PromptAsk'),
			fieldsOf(read(CORE_PROMPT), 'INexusPromptAsk'));
	});

	test('every command the bar calls is one the extension registers', () => {
		const called = found(read(CORE_PROMPT), /executeCommand<?[^>]*>?\(\s*'(nexusAi\.[\w.]+)'/g);
		const registered = found(read(SERVICE), /registerCommand\('(nexusAi\.[\w.]+)'/g)
			.concat(found(read(ENTRY), /registerCommand\('(nexusAi\.[\w.]+)'/g))
			// The workbench mints `<viewId>.focus` for every contributed view; nothing registers it
			// by hand, and the view it focuses is declared in the manifest.
			.concat(['nexusAi.chat.focus']);
		assert.ok(read('extensions/nexus-ai/package.json').includes('"id": "nexusAi.chat"'));
		assert.deepStrictEqual(called.filter(one => !registered.includes(one)), []);
	});

	test('every command the extension calls back on is one the workbench registers', () => {
		const called = found(read(SERVICE), /executeCommand<?[^>(]*>?\(\s*'(nexus\.[\w.]+)'/g);
		assert.ok(called.includes('nexus.inlinePrompt.ask'), 'the quick fix no longer opens the bar through the service');
		const registered = found(read(CORE_CONTRIBUTION), /registerCommand\('(nexus\.[\w.]+)'/g);
		assert.deepStrictEqual(called.filter(one => !registered.includes(one)), []);
	});

	// The settlement of a change reaches the extension by one road: the editor's own report, by the
	// proposal's id. Both of the things that put a proposal in a file have to be handed it, because
	// neither knows the other's ids and only one of them made this change. Routed to just one, the
	// other's changes are never saved and nobody is ever told why.
	test('a settled proposal is offered to the panel and to the prompt bar', () => {
		const source = read(ENTRY);
		const handler = source.slice(source.indexOf(`registerCommand('nexusAi.inlineEditSettled'`));
		const body = handler.slice(0, handler.indexOf('\n\t\t}),'));
		assert.ok(body.includes('inline.settledInEditor('), 'the panel is not told');
		assert.ok(body.includes('inlinePrompt.settled('), 'the prompt bar is not told');
	});
});

suite('Nexus AI - the prompt bar leaves nothing in the file nobody can answer', () => {

	// A change written a piece at a time is many edits on the document. The editor's own edit stack
	// appends to the element it already has while one is open, so the whole of a streamed change is
	// one Ctrl+Z - but only while nothing pushes a stop between the pieces. One is pushed before the
	// first of them, so what the reader typed beforehand stays theirs, and none after.
	test('the stream opens one undo element and writes into it', () => {
		const source = read(CORE_INLINE_EDIT);
		const begin = source.slice(source.indexOf('begin(range: Range'), source.indexOf('\twrite(replacement'));
		assert.ok(begin.indexOf('pushUndoStop()') < begin.indexOf(`executeEdits('nexus.inlineEdit'`),
			'the stop is pushed after the first edit, so the reader loses what they typed before it');
		const write = source.slice(source.indexOf('\twrite(replacement'), source.indexOf('\tsettle()'));
		assert.ok(!write.includes('pushUndoStop'),
			'a stop between the pieces makes one change into as many undos as it had frames');
	});

	// The bar draws its own Accept and Reject, so the floating pair is suppressed while it is up.
	// Taken down without answering - the file was switched, or somebody typed further up it - the
	// change is still in the buffer, and with neither of them on screen the only way out of it is an
	// undo the reader has to work out for themselves.
	// Named by its own file, not left to whatever the editor happens to be showing: the commonest
	// way for the bar to close is the reader opening another file, and by then the editor is
	// showing that one. Handed back unnamed, the change comes back on screen highlighted with
	// nothing anywhere offering to accept or reject it.
	test('a change the bar was carrying keeps a way to be answered when the bar goes', () => {
		const source = read(CORE_PROMPT);
		const close = source.slice(source.indexOf('private close(): void {'));
		assert.ok(close.slice(0, close.indexOf('\n\t}')).includes('showToolbar(session.model)'),
			'the bar comes down leaving a proposal with nothing offering to accept or reject it');
	});

	// One editor shows many files, and the range a proposal holds is a range in one of them. Every
	// way of touching a proposal goes through the one lookup that asks the document on screen for
	// its own - reached any other way, Reject writes the first file's lines into the second. What it
	// does is held by a real editor in `test/browser/inlineEditStream.test.ts`; what is held here is
	// that no new path is added that skips the lookup.
	test('a proposal is only ever reached through the file on screen', () => {
		const source = read(CORE_INLINE_EDIT);
		for (const name of ['accept(): void {', 'reject(): void {', 'write(replacement: string): void {']) {
			const at = source.indexOf(name);
			assert.ok(at >= 0, `${name} is not declared where this test looks for it`);
			const body = source.slice(at, source.indexOf('\n\t}', at));
			assert.ok(body.includes('this.current()'), `${name} reaches a proposal without asking which file it is in`);
		}
	});

	// Closing an editor group disposes the widget without ever changing its model, so nothing else
	// runs: a proposal nobody answered would be left in a document that outlives it, with the
	// reader's own lines gone from it and hot exit ready to write that to disk.
	test('being disposed puts back every proposal nobody answered', () => {
		const source = read(CORE_INLINE_EDIT);
		const dispose = source.slice(source.indexOf('override dispose(): void {'));
		assert.ok(dispose.slice(0, dispose.indexOf('\n\t}')).includes('this.abandonEverything();'));
		const at = source.indexOf('private abandon(pending: Pending): void {');
		const body = source.slice(at, source.indexOf('\n\t}', at));
		assert.ok(body.includes('pending.model.pushEditOperations('),
			'the text is put back through the editor, which may be pointed at another file by now');
		assert.ok(body.includes('this.report(pending.id, false)'),
			'nothing is told, so a card in the panel goes on offering a change that is gone');
	});

	// The bar is a text box drawn over a file, and a key it handles must not also reach the editor
	// behind it - Escape closing the bar *and* dismissing something in the editor, Enter inserting a
	// newline into the box it just sent. Counting the two calls separately passes if both are
	// deleted from the same branch, so they are counted as pairs.
	test('the keys the bar handles are taken rather than passed on', () => {
		const source = read(CORE_WIDGET);
		const keys = source.slice(source.indexOf('private onKey('), source.indexOf('private walk('));
		const pairs = keys.match(/event\.preventDefault\(\);\s*\n\s*event\.stopPropagation\(\);/g) ?? [];
		assert.strictEqual((keys.match(/preventDefault\(\)/g) ?? []).length, pairs.length);
		assert.strictEqual((keys.match(/stopPropagation\(\)/g) ?? []).length, pairs.length);
		// Escape, Enter and Shift+Alt+Backspace, each taken exactly once.
		assert.strictEqual(pairs.length, 3);
	});
});

suite('Nexus AI - every knob the prompt bar reads is one a reader can find', () => {

	function declared(): string[] {
		const manifest = JSON.parse(read('extensions/nexus-ai/package.json')) as {
			contributes: { configuration: { properties: Record<string, unknown> } };
		};
		return Object.keys(manifest.contributes.configuration.properties);
	}

	// A setting the code reads and the manifest does not declare is one that silently has no effect
	// and cannot be found in Settings - the quietly-ignored setting that wastes an afternoon.
	test('the settings the service reads are declared in the manifest', () => {
		const read_ = read(SERVICE);
		const used = found(read_, /settings\.get<[^>]+>\('(inlinePrompt\.[\w.]+)'/g).map(one => `nexusAi.${one}`);
		assert.ok(used.length >= 4, 'the settings moved and this test is no longer reading them');
		assert.deepStrictEqual(used.filter(one => !declared().includes(one)), []);
	});

	// This one is registered by the workbench rather than by the manifest - a keybinding's `when` is
	// resolved long before an extension is asked anything - but it lives under the same heading, and
	// the id in the `when` clause and the id in the registration are two separate strings.
	test('the Ctrl+K switch is registered under the same heading as the rest, and matches its when clause', () => {
		const core = read(CORE_CONTRIBUTION);
		assert.ok(core.includes(`'nexusAi.inlinePrompt.useCtrlK': {`), 'the setting is not registered');
		assert.ok(core.includes(`notEquals('config.nexusAi.inlinePrompt.useCtrlK', false)`), 'the when clause names another key');
		assert.ok(!declared().includes('nexusAi.inlinePrompt.useCtrlK'), 'declared twice, which the registry warns about');
	});
});
