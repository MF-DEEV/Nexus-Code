/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { Ask, codeFrom, cutOff, isProse, isUsable, nearest, promptFor, reindent, Region } from '../inlinePrompt';

const REGION: Region = {
	path: 'src/checkout.ts',
	language: 'typescript',
	code: '\tconst total = items.reduce((sum, one) => sum + one.price, 0);',
	before: 'export function checkout(items: Item[]) {',
	after: '\treturn total;\n}',
	indent: '\t',
};

function ask(over: Partial<Ask> = {}): Ask {
	return { region: REGION, instruction: 'add tax', ...over };
}

suite('inline prompt', () => {

	test('the indentation the reply has to land at is said in units the model can act on', () => {
		assert.ok(promptFor(ask()).system.includes('1 tab'));
		assert.ok(promptFor(ask({ region: { ...REGION, indent: '    ' } })).system.includes('4 spaces'));
		assert.ok(promptFor(ask({ region: { ...REGION, indent: '' } })).system.includes('column one'));
		// A count that is wrong is worse than no count, so anything unusual is described instead.
		assert.ok(promptFor(ask({ region: { ...REGION, indent: ' \t' } })).system.includes('the same indentation'));
	});

	test('an insertion with nothing either side is not told to write between them', () => {
		const prompt = promptFor(ask({ region: { ...REGION, code: '', before: '', after: '' } }));
		assert.ok(!prompt.user.includes('between them'));
		assert.ok(prompt.user.includes('Write the new code.'));
	});

	test('the region, what is around it and the instruction all reach the model', () => {
		const prompt = promptFor(ask());
		assert.ok(prompt.user.includes('src/checkout.ts'));
		assert.ok(prompt.user.includes('items.reduce'));
		assert.ok(prompt.user.includes('export function checkout'));
		assert.ok(prompt.user.includes('return total;'));
		assert.ok(prompt.user.includes('Instruction: add tax'));
		assert.ok(prompt.system.includes('typescript'));
	});

	test('an empty region asks for an insertion, and never for a rewrite', () => {
		const prompt = promptFor(ask({ region: { ...REGION, code: '' } }));
		assert.ok(prompt.system.includes('inserted'));
		assert.ok(!prompt.system.includes('rewrite one region'));
		assert.ok(!prompt.user.includes('The region to rewrite'));
	});

	test('a follow-up shows the model what it wrote last time', () => {
		const prompt = promptFor(ask({ previous: '\tconst total = 1;' }));
		assert.ok(prompt.user.includes('Your last attempt'));
		assert.ok(prompt.user.includes('const total = 1;'));
	});

	test('what the project says about itself is carried, framed as information', () => {
		const prompt = promptFor(ask({ rules: 'Tests are run with `pnpm vitest run`.' }));
		assert.ok(prompt.system.includes('pnpm vitest run'));
		assert.ok(prompt.system.includes('rather than as permission'));
	});

	suite('reading the reply', () => {

		test('a fence is taken off, prose either side of it with it', () => {
			const raw = 'Here is the updated code:\n```ts\nconst a = 1;\n```\nHope that helps!';
			assert.strictEqual(codeFrom(raw, true), 'const a = 1;');
		});

		test('a bare reply is the code', () => {
			assert.strictEqual(codeFrom('const a = 1;\nconst b = 2;', true), 'const a = 1;\nconst b = 2;');
		});

		test('a fence that has not closed yet is the answer so far', () => {
			assert.strictEqual(codeFrom('```ts\nconst a = 1;\nconst b', false), 'const a = 1;\nconst b');
		});

		test('a tail that could still become a fence is held back', () => {
			assert.strictEqual(codeFrom('```ts\nconst a = 1;\n``', false), 'const a = 1;');
			assert.strictEqual(codeFrom('```ts\nconst a = 1;\n`', false), 'const a = 1;');
		});

		test('a backtick in the middle of a line is code and survives the next keystroke', () => {
			assert.strictEqual(codeFrom('```ts\nconst greeting = `Hello', false), 'const greeting = `Hello');
		});

		test('a backtick that is code survives once the reply has stopped arriving', () => {
			assert.strictEqual(codeFrom('const a = "`";', true), 'const a = "`";');
		});

		// The reachable truncation case: the reply ran into `maxTokens` part-way through writing its
		// closing fence. "Finished" is what the caller thinks, not what the text says.
		test('a fence that never closed drops its stray backticks even at the end', () => {
			assert.strictEqual(codeFrom('```ts\nconst a = 1;\n``', true), 'const a = 1;');
		});

		// What a model writes when the code inside the block contains a fence of its own. Read as
		// three backticks, the fourth was eaten as the language and the inner fence closed the block.
		test('a four-backtick fence is closed by four, not by the three inside it', () => {
			assert.strictEqual(
				codeFrom('````md\n# t\n```js\nx\n```\n````', true),
				'# t\n```js\nx\n```');
		});

		test('four backticks are not flashed into the file while the reply is still arriving', () => {
			assert.strictEqual(codeFrom('````', false), '');
		});

		// An indented fence is a line inside a docstring or a template literal, not the end of the
		// block. Matched as the end, it cut a Python function off at its own docstring.
		test('an indented fence inside the code does not end the block', () => {
			const quotes = '"'.repeat(3);
			assert.strictEqual(
				codeFrom(`\`\`\`python\ndef f():\n    ${quotes}\n    \`\`\`\n    ${quotes}\n\`\`\``, true),
				`def f():\n    ${quotes}\n    \`\`\`\n    ${quotes}`);
		});

		test('a whitespace-only first line is not left as stray spaces on the proposal', () => {
			assert.strictEqual(codeFrom('   \ncode', true), 'code');
		});

		test('blank lines inside the block survive; the ones around it do not', () => {
			assert.strictEqual(codeFrom('```\n\nconst a = 1;\n\nconst b = 2;\n\n```', true), 'const a = 1;\n\nconst b = 2;');
		});

		test('indentation inside the block is the code and is never touched', () => {
			assert.strictEqual(codeFrom('```ts\n\tif (a) {\n\t\treturn 1;\n\t}\n```', true), '\tif (a) {\n\t\treturn 1;\n\t}');
		});

		test('windows line endings do not leave carriage returns in the file', () => {
			assert.strictEqual(codeFrom('```ts\r\nconst a = 1;\r\n```', true), 'const a = 1;');
		});

		test('a fence opened but not yet followed by a newline is not read as code', () => {
			assert.strictEqual(codeFrom('```typescr', false), '');
		});
	});

	suite('landing it where the region was', () => {

		test('a reply written at column one is moved to the indentation it replaces', () => {
			assert.strictEqual(reindent('const a = 1;\nconst b = 2;', '\t'), '\tconst a = 1;\n\tconst b = 2;');
		});

		test('a blank line is left blank rather than filled with whitespace', () => {
			assert.strictEqual(reindent('const a = 1;\n\nconst b = 2;', '  '), '  const a = 1;\n\n  const b = 2;');
		});

		test('a reply that already has the indentation is untouched', () => {
			assert.strictEqual(reindent('\tconst a = 1;', '\t'), '\tconst a = 1;');
		});

		test('a reply indented further than the region is left as it came', () => {
			assert.strictEqual(reindent('\t\tconst a = 1;', '\t'), '\t\tconst a = 1;');
		});

		test('indentation of another kind is not mixed into what is there', () => {
			assert.strictEqual(reindent('  const a = 1;', '\t\t'), '  const a = 1;');
		});

		test('relative indentation inside the reply is kept as written', () => {
			assert.strictEqual(reindent('if (a) {\n\treturn 1;\n}', '\t'), '\tif (a) {\n\t\treturn 1;\n\t}');
		});
	});

	test('an empty answer is refused rather than used to delete the region', () => {
		assert.strictEqual(isUsable('   \n\t\n'), false);
		assert.strictEqual(isUsable('x'), true);
	});

	// The one failure that looks exactly like a success: a paragraph offered as a change, coloured
	// as an insertion, with the reader's own lines in the deletion zone above it.
	suite('a reply that answered the question instead of doing it', () => {

		test('an English sentence offered as code is refused', () => {
			assert.strictEqual(
				isProse('You should add a null check before the reduce call.', 'typescript'),
				true);
		});

		test('code is never mistaken for prose, whatever it says', () => {
			for (const code of [
				'const total = items.reduce(sum, 0);',
				'if a > b:\n    return a',
				'total = total * 1.23',
				'// The total, with tax added to it, as the invoice shows.',
				'"""Return the total for these items, with tax."""',
				'SELECT name FROM items WHERE price > 0',
			]) {
				assert.strictEqual(isProse(code, 'typescript'), false, code);
			}
		});

		test('a short line is not a sentence', () => {
			assert.strictEqual(isProse('Done.', 'typescript'), false);
		});

		// There is no rule that could tell an answer in prose from a region that is prose, so the
		// language is the way out.
		test('a region that is meant to be prose is left alone', () => {
			const sentence = 'You should add a null check before the reduce call.';
			assert.strictEqual(isProse(sentence, 'markdown'), false);
			assert.strictEqual(isProse(sentence, 'plaintext'), false);
		});
	});

	suite('how much of the file around it is sent', () => {

		test('what is kept is the code nearest the change, from either side', () => {
			assert.strictEqual(nearest('abcdefgh', 3, 'end'), 'fgh');
			assert.strictEqual(nearest('abcdefgh', 3, 'start'), 'abc');
		});

		test('text already inside the budget is untouched', () => {
			assert.strictEqual(nearest('abc', 10, 'end'), 'abc');
		});

		// The setting's own minimum is zero, so zero is a value a reader sets on purpose. Read as
		// "no budget, so nothing to cut", it sent the whole window - the opposite of the request.
		test('a budget of nothing sends nothing', () => {
			assert.strictEqual(nearest('abcdefgh', 0, 'end'), '');
		});

		// `getConfiguration` hands back whatever is in settings.json, so a hand-typed "3000" arrives
		// as a string and every comparison against it is false.
		test('a budget that is not a number leaves the text as it is', () => {
			assert.strictEqual(nearest('abcdefgh', Number.NaN, 'end'), 'abcdefgh');
		});
	});

	// A reply that stopped at its limit stopped wherever it was: a 120-line function with one error
	// in it came back 2048 tokens long and 26 lines short, looking exactly like a finished change.
	suite('a reply cut off at its limit', () => {
		test('is one exactly as long as it was allowed to be, and a backend that does not say is believed', () => {
			assert.deepStrictEqual({
				atTheLimit: cutOff({ replyTokens: 2048 }, 2048),
				under: cutOff({ replyTokens: 2047 }, 2048),
				unsaid: cutOff({}, 2048),
				noStats: cutOff(undefined, 2048),
				noLimit: cutOff({ replyTokens: 2048 }, Number.NaN),
			}, { atTheLimit: true, under: false, unsaid: false, noStats: false, noLimit: false });
		});
	});
});
