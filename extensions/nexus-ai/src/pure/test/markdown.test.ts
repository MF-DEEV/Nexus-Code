/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { Block, blocksFrom, changedFrom, deltaFrom, spansFrom } from '../markdown';

/** Blocks as `kind:what-it-says`, so an assertion reads like the answer it describes. */
function shape(blocks: readonly Block[]): string[] {
	return blocks.map(block => {
		switch (block.kind) {
			case 'paragraph': return `paragraph:${plain(block.spans)}`;
			case 'heading': return `heading${block.level}:${plain(block.spans)}`;
			case 'list': return `${block.ordered ? 'numbered' : 'bullets'}:${block.items.map(plain).join(' | ')}`;
			case 'quote': return `quote:${plain(block.spans)}`;
			case 'rule': return 'rule';
			case 'code': return `code[${block.language}${block.closed ? '' : ', open'}]:${block.text}`;
			case 'edit': return `edit[${block.path}]:${block.search} -> ${block.replace}`;
		}
	});
}

function plain(spans: readonly { kind: string; text: string }[]): string {
	return spans.map(span => span.kind === 'text' ? span.text : `<${span.kind}>${span.text}`).join('');
}

suite('Nexus AI - reading a reply', () => {

	test('the things a coding assistant actually writes', () => {
		const reply = [
			'# Heading',
			'',
			'Some prose that runs',
			'over two lines.',
			'',
			'- first',
			'- second',
			'',
			'1. one',
			'2. two',
			'',
			'> a quotation',
			'',
			'---',
			'',
			'```ts',
			'const a = 1;',
			'```',
			'',
			'Done.',
		].join('\n');

		assert.deepStrictEqual(shape(blocksFrom(reply)), [
			'heading1:Heading',
			'paragraph:Some prose that runs\nover two lines.',
			'bullets:first | second',
			'numbered:one | two',
			'quote:a quotation',
			'rule',
			'code[ts]:const a = 1;',
			'paragraph:Done.',
		]);
	});

	// The whole point of parsing on the way in: a fence that has not closed yet is code, so a stream
	// shows it as code from the first line rather than as prose that changes its mind.
	test('a fence that has not closed yet is still code', () => {
		assert.deepStrictEqual(shape(blocksFrom('Here:\n\n```js\nlet x = 1;\nlet y = 2;')), [
			'paragraph:Here:',
			'code[js, open]:let x = 1;\nlet y = 2;',
		]);
	});

	test('a fence with no language, and one closed by a longer run', () => {
		assert.deepStrictEqual(shape(blocksFrom('```\nplain\n```\n\n````\nnested ``` inside\n````')), [
			'code[]:plain',
			'code[]:nested ``` inside',
		]);
	});

	test('inline: code swallows what is inside it', () => {
		assert.deepStrictEqual(
			spansFrom('call `a * b` then **really** *do* it'),
			[
				{ kind: 'text', text: 'call ' },
				{ kind: 'code', text: 'a * b' },
				{ kind: 'text', text: ' then ' },
				{ kind: 'strong', text: 'really' },
				{ kind: 'text', text: ' ' },
				{ kind: 'emphasis', text: 'do' },
				{ kind: 'text', text: ' it' },
			]);
	});

	// snake_case is far more common in the text this panel shows than italics are.
	test('an underscore inside a name is part of the name', () => {
		assert.deepStrictEqual(spansFrom('the max_retry_count field'), [{ kind: 'text', text: 'the max_retry_count field' }]);
	});

	test('a link is kept only where it could be followed', () => {
		assert.deepStrictEqual(
			[spansFrom('see [docs](https://ollama.com)'), spansFrom('see [x](javascript:alert(1))')],
			[
				[{ kind: 'text', text: 'see ' }, { kind: 'link', text: 'docs', href: 'https://ollama.com' }],
				[{ kind: 'text', text: 'see [x](javascript:alert(1))' }],
			]);
	});

	// A reply that talks about HTML is a reply, not HTML. Nothing here produces markup.
	test('markup in a reply stays text', () => {
		assert.deepStrictEqual(shape(blocksFrom('<img src=x onerror=alert(1)>')), ['paragraph:<img src=x onerror=alert(1)>']);
	});

	test('nothing at all is no blocks, not an empty one', () => {
		assert.deepStrictEqual([blocksFrom(''), blocksFrom('\n\n   \n')], [[], []]);
	});

	// The reason the blocks exist: a growing reply changes its last block and nothing else.
	test('a growing reply only changes its tail', () => {
		const before = blocksFrom('# Title\n\nSome prose.\n\nMore pro');
		const after = blocksFrom('# Title\n\nSome prose.\n\nMore prose here.');
		const change = changedFrom(before, after);

		assert.deepStrictEqual({
			untouched: change.from,
			redrawn: shape(change.blocks),
			nothingNewIsNoWork: changedFrom(after, after).blocks.length,
		}, {
			untouched: 2,
			redrawn: ['paragraph:More prose here.'],
			nothingNewIsNoWork: 0,
		});
	});

	// The common shape of a coding answer is prose then one long fence, and the fence is the changed
	// suffix on every single update. Sending the whole fence each time means sending the answer once
	// per update; sending what was added means sending it once.
	test('a fence that is only growing sends what was added, not the fence', () => {
		const before = blocksFrom('Here:\n\n```ts\nconst a = 1;\n');
		const after = blocksFrom('Here:\n\n```ts\nconst a = 1;\nconst b = 2;\n');

		assert.deepStrictEqual(deltaFrom(before, after), { kind: 'append', index: 1, text: 'const b = 2;\n' });
	});

	// An answer can get *shorter*. A tool call the model wrote as ordinary text is taken back out of
	// the reply once it has been read as a call, and nothing else tells the panel to stop drawing it:
	// a delta of no new blocks used to be read as no change, so the raw JSON stayed on screen under
	// the card describing the very same call. Measured against `qwen2.5-coder:7b` in a real window.
	test('an answer that shrank says so, so the blocks it lost come off the screen', () => {
		const before = blocksFrom('Reading that file.\n\n{"name": "files__read_text_file"}');
		const wholeAnswerWent = blocksFrom('');

		assert.deepStrictEqual({
			lostItsTail: deltaFrom(before, blocksFrom('Reading that file.')),
			lostEverything: deltaFrom(before, wholeAnswerWent),
		}, {
			lostItsTail: { kind: 'replace', from: 1, blocks: [] },
			lostEverything: { kind: 'replace', from: 0, blocks: [] },
		});
	});

	test('anything else is a replacement, and nothing new is nothing at all', () => {
		const one = blocksFrom('# Title\n\nfirst');
		const two = blocksFrom('# Title\n\nfirst and more');
		const three = blocksFrom('# Title\n\nfirst and more\n\n```ts\nx\n');
		const closed = blocksFrom('# Title\n\nfirst and more\n\n```ts\nx\n```\n');

		assert.deepStrictEqual({
			grew: deltaFrom(one, two)?.kind,
			startedAFence: deltaFrom(two, three)?.kind,
			// Closing the fence changes what the block is, so it is redrawn rather than appended to.
			closedTheFence: deltaFrom(three, closed)?.kind,
			nothing: deltaFrom(closed, closed),
		}, {
			grew: 'replace',
			startedAFence: 'replace',
			closedTheFence: 'replace',
			nothing: undefined,
		});
	});

	test('a reply that shrinks or is replaced redraws from where it diverged', () => {
		const change = changedFrom(blocksFrom('one\n\ntwo\n\nthree'), blocksFrom('one\n\ndifferent'));

		assert.deepStrictEqual({ from: change.from, blocks: shape(change.blocks) }, { from: 1, blocks: ['paragraph:different'] });
	});

	test('a list right after prose, with no blank line, is still a list', () => {
		assert.deepStrictEqual(shape(blocksFrom('Steps:\n- do this\n- then this\nAnd stop.')), [
			'paragraph:Steps:',
			'bullets:do this | then this',
			'paragraph:And stop.',
		]);
	});

	// An edit is a thing to apply, not a thing to read, so it stops being a code block - but only
	// once it is whole. Half of one is still a fence being typed, and one that never becomes an
	// edit is still shown as what the model wrote rather than quietly dropped.
	test('an edit block becomes an edit, and anything short of one stays code', () => {
		const whole = '```nexus-edit src/a.ts\n<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE\n```';

		assert.deepStrictEqual([
			shape(blocksFrom(whole)),
			shape(blocksFrom('```nexus-edit src/a.ts\n<<<<<<< SEARCH\nold\n')),
			shape(blocksFrom('```nexus-edit src/a.ts\nnot an edit at all\n```')),
			shape(blocksFrom('```nexus-edit\n<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE\n```')),
		], [
			['edit[src/a.ts]:old -> new'],
			['code[nexus-edit, open]:<<<<<<< SEARCH\nold\n'],
			['code[nexus-edit]:not an edit at all'],
			['code[nexus-edit]:<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE'],
		]);
	});

	test('an edit in the middle of an answer keeps its place in the answer', () => {
		const reply = 'Here:\n\n```nexus-edit src/a.ts\n<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE\n```\n\nThat is all.';

		assert.deepStrictEqual(shape(blocksFrom(reply)), [
			'paragraph:Here:',
			'edit[src/a.ts]:old -> new',
			'paragraph:That is all.',
		]);
	});

	// Colour costs a pass over the block, and while a fence is open that pass happens on every
	// update. The open one waits; a cut-off reply gets its colour when nothing more is coming.
	test('a fence is coloured once it has stopped growing, and not before', () => {
		const coloured = (markdown: string, final?: boolean) => {
			const block = blocksFrom(markdown, final ? { final: true } : undefined).find(one => one.kind === 'code');
			return block?.kind === 'code' ? (block.tokens ?? []).some(token => token.kind === 'keyword') : 'no code';
		};

		assert.deepStrictEqual({
			growing: coloured('```ts\nconst a = 1;'),
			closed: coloured('```ts\nconst a = 1;\n```'),
			cutOff: coloured('```ts\nconst a = 1;', true),
		}, {
			growing: false,
			closed: true,
			cutOff: true,
		});
	});
});
