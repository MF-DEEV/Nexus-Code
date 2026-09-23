/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { actionLabel, BAR_MOST_CHARS, CHARS_PER_TOKEN, explainProblemQuestion, explainRegion, FIX_MOST_LINES, fixable, fixInstruction, fixLimits, fixRegion, Limits, MOST_LABEL_CHARS, MOST_OFFERED, offered, OutlineSpan, ProblemAt, problemFrom, problemLines, REPLY_SHARE, Sized } from '../problemActions';

/** A problem on one line of `src/cart.ts`, counting lines from 0 as the editor does. */
function problem(line: number, overrides: Partial<ProblemAt> = {}): ProblemAt {
	return {
		uri: 'file:///w/src/cart.ts',
		path: 'src/cart.ts',
		start: { line, character: 4 },
		end: { line, character: 9 },
		severity: 'error',
		message: `Type 'number' is not assignable to type 'string'.`,
		source: 'ts',
		code: '2322',
		...overrides,
	};
}

/** Lines of ordinary code, forty characters each. */
function lines(start: number, end: number, chars = (end - start + 1) * 40): Sized {
	return { start, end, chars };
}

function span(start: number, end: number, kind: OutlineSpan['kind'], chars?: number): OutlineSpan {
	return { ...lines(start, end, chars), kind };
}

/** Room for as many characters as anybody likes, so a test about lines is only about lines. */
const LINES_ONLY: Limits = { lines: FIX_MOST_LINES, chars: Number.MAX_SAFE_INTEGER };

/** `checkout` from line 10 to 30, with a one-line callback on 20 and a nested helper from 22 to 26. */
const OUTLINE: readonly OutlineSpan[] = [
	span(1, 40, 'other'),
	span(10, 30, 'callable'),
	span(20, 20, 'callable'),
	span(22, 26, 'callable'),
];

suite('Nexus AI - which lines a fix for a problem may rewrite', () => {

	// The cause of a type error is as often a few lines above the squiggle, and a model handed only
	// the line with the squiggle can do nothing about a line it may not change.
	test('the function the problem is in, the innermost one where they nest', () => {
		assert.deepStrictEqual({
			inTheFunction: fixRegion(lines(14, 14), OUTLINE, LINES_ONLY),
			inTheHelper: fixRegion(lines(24, 24), OUTLINE, LINES_ONLY),
		}, {
			inTheFunction: { start: 10, end: 30 },
			inTheHelper: { start: 22, end: 26 },
		});
	});

	// `items.reduce((sum, item) => sum + item.price, '')`: the callback is a function around the
	// error that is no bigger than the error, so it adds nothing and the one around it is meant.
	test('a callback no bigger than the problem is looked past, to the function around it', () => {
		assert.deepStrictEqual(fixRegion(lines(20, 20), OUTLINE, LINES_ONLY), { start: 10, end: 30 });
	});

	// A class is not a region by itself: rewriting a whole class to fix one line of it is not what
	// anybody asked for. And a one-line constant is no more than the line it is on.
	test('a class is never the region, and a value counts only when it spans more than a line', () => {
		const valued: OutlineSpan[] = [span(1, 60, 'other'), span(3, 3, 'value'), span(5, 12, 'value')];
		assert.deepStrictEqual({
			inTheClass: fixRegion(lines(40, 40), valued, LINES_ONLY),
			oneLineConstant: fixRegion(lines(3, 3), valued, LINES_ONLY),
			arrowFunctionConstant: fixRegion(lines(8, 8), valued, LINES_ONLY),
		}, {
			inTheClass: { start: 40, end: 40 },
			oneLineConstant: { start: 3, end: 3 },
			arrowFunctionConstant: { start: 5, end: 12 },
		});
	});

	test('outside any function, and with no outline at all, it is the problem\'s own lines', () => {
		assert.deepStrictEqual({
			outside: fixRegion(lines(35, 36), OUTLINE, LINES_ONLY),
			noOutline: fixRegion(lines(14, 15), [], LINES_ONLY),
		}, {
			outside: { start: 35, end: 36 },
			noOutline: { start: 14, end: 15 },
		});
	});

	// A local model rewrites all of what it is handed, at the speed it writes.
	test('a function longer than a fix may be falls back to the problem\'s lines, and a problem longer than that is not fixed', () => {
		assert.deepStrictEqual({
			tooLong: fixRegion(lines(5, 5), [span(1, FIX_MOST_LINES + 1, 'callable')], LINES_ONLY),
			exactly: fixRegion(lines(5, 5), [span(1, FIX_MOST_LINES, 'callable')], LINES_ONLY),
			problemTooLong: fixRegion(lines(1, FIX_MOST_LINES + 1), [], LINES_ONLY),
			fixable: [fixable(lines(1, FIX_MOST_LINES), LINES_ONLY), fixable(lines(1, FIX_MOST_LINES + 1), LINES_ONLY)],
		}, {
			tooLong: { start: 5, end: 5 },
			exactly: { start: 1, end: FIX_MOST_LINES },
			problemTooLong: undefined,
			fixable: [true, false],
		});
	});

	// The reply repeats the region, and a reply that reaches its token limit stops wherever it is:
	// 120 lines measured that way came back with 26 of them gone.
	test('a region has to fit in the reply as well as in the line count', () => {
		const limits = fixLimits(2048);
		assert.deepStrictEqual({
			limits,
			wideFunction: fixRegion(lines(5, 5), [span(1, 40, 'callable', limits.chars + 1)], limits),
			fittingFunction: fixRegion(lines(5, 5), [span(1, 40, 'callable', limits.chars)], limits),
			minifiedLine: fixable(lines(1, 1, 200_000), limits),
			noReplyAtAll: [fixLimits(0).chars, fixLimits(Number.NaN).chars],
			// However many tokens a reply may have, never more than the bar itself will take on.
			generousReply: fixLimits(10_000).chars,
		}, {
			limits: { lines: FIX_MOST_LINES, chars: Math.floor(2048 * CHARS_PER_TOKEN * REPLY_SHARE) },
			wideFunction: { start: 5, end: 5 },
			fittingFunction: { start: 1, end: 40 },
			minifiedLine: false,
			noReplyAtAll: [0, 0],
			generousReply: BAR_MOST_CHARS,
		});
	});

	test('an explanation is sent with the same lines, and at most that many where there is no fix', () => {
		assert.deepStrictEqual({
			inTheFunction: explainRegion(lines(14, 14), OUTLINE, LINES_ONLY),
			wholeFile: explainRegion(lines(1, 500), [], LINES_ONLY),
			minifiedLine: explainRegion(lines(1, 1, 200_000), [], fixLimits(2048)),
		}, {
			inTheFunction: { start: 10, end: 30 },
			wholeFile: { start: 1, end: FIX_MOST_LINES },
			minifiedLine: { start: 1, end: 1 },
		});
	});

	// The same rule a selection follows: ending at the very start of a line did not reach it.
	test('a problem\'s lines count from 1, and one ending at the start of a line does not take that line', () => {
		assert.deepStrictEqual({
			oneLine: problemLines(problem(13)),
			endsAtColumnZero: problemLines(problem(13, { end: { line: 15, character: 0 } })),
			empty: problemLines(problem(13, { start: { line: 13, character: 0 }, end: { line: 13, character: 0 } })),
		}, {
			oneLine: { start: 14, end: 14 },
			endsAtColumnZero: { start: 14, end: 15 },
			empty: { start: 14, end: 14 },
		});
	});
});

suite('Nexus AI - what a row hands its command', () => {

	// A command can be run by anything, and what arrives is whatever that sent. A severity outside
	// the four was a crash in the sentence that names it; a negative line, one in the editor.
	test('only a whole problem is taken, and anything else is nothing', () => {
		const whole = problem(3);
		assert.deepStrictEqual({
			whole: problemFrom(whole),
			noSourceOrCode: problemFrom({ ...whole, source: undefined, code: undefined }) !== undefined,
			rejected: [
				undefined, null, 'problem', {},
				{ ...whole, severity: 'fatal' },
				{ ...whole, severity: 'Error' },
				{ ...whole, start: { line: -1, character: 0 } },
				{ ...whole, end: { line: 3, character: 1.5 } },
				{ ...whole, end: undefined },
				{ ...whole, message: 42 },
				{ ...whole, uri: undefined },
				{ ...whole, code: 2322 },
			].map(problemFrom),
		}, {
			whole,
			noSourceOrCode: true,
			rejected: Array(12).fill(undefined),
		});
	});
});

suite('Nexus AI - which problems under the caret are offered', () => {

	test('the worst first, then down the file, and a problem reported twice offered once', () => {
		const hint = problem(3, { severity: 'hint', message: 'hint' });
		const warning = problem(1, { severity: 'warning', message: 'warning' });
		const laterError = problem(5, { message: 'later error' });
		const error = problem(2, { message: 'error' });
		assert.deepStrictEqual(offered([hint, warning, laterError, error, { ...error }], one => one).map(one => one.message), ['error', 'later error', 'warning']);
	});

	// A spelling checker reports every word on a line; two rows each would bury the language
	// server's own fixes. Each one kept is still offered on its own.
	test('no more than a few are offered, and the caller gets its own objects back', () => {
		const many = Array.from({ length: 10 }, (_, at) => ({ tag: at, problem: problem(at, { severity: 'info', message: `unknown word ${at}` }) }));
		const kept = offered(many, one => one.problem);
		assert.deepStrictEqual(kept.map(one => one.tag), Array.from({ length: MOST_OFFERED }, (_, at) => at));
	});
});

suite('Nexus AI - what a fix and an explanation ask', () => {

	// The line is quoted rather than numbered: the model is shown the region and never its numbers.
	// And the region's size is said in lines, because without the number a 7B model handed a
	// 60-line function replied with the one line it changed, every time.
	test('a fix quotes the line, names the token, and says how many lines come back', () => {
		assert.deepStrictEqual({
			function: fixInstruction(problem(13), '\ttotal += item.price;', 'total', 21),
			oneLine: fixInstruction(problem(13), '\ttotal += item.price;', 'total', 1),
		}, {
			function: `Fix this error (ts 2322) on the line \`total += item.price;\` at \`total\`: Type 'number' is not assignable to type 'string'. Reply with all 21 lines of the region, with the fix in them and every other line as it is.`,
			oneLine: `Fix this error (ts 2322) on the line \`total += item.price;\` at \`total\`: Type 'number' is not assignable to type 'string'. Reply with the whole line, with the fix in it.`,
		});
	});

	test('a blank line is not quoted, a token that is the whole line is not named twice, and a server that names nothing is not named', () => {
		const bare = problem(13, { source: undefined, code: undefined, severity: 'warning', message: `'}' expected` });
		assert.deepStrictEqual({
			blank: fixInstruction(bare, '   ', '', 1),
			wholeLine: fixInstruction(bare, 'return total;', 'return total;', 1),
			longToken: fixInstruction(bare, 'x', 'y'.repeat(61), 1),
		}, {
			blank: `Fix this warning: '}' expected. Reply with the whole line, with the fix in it.`,
			wholeLine: `Fix this warning on the line \`return total;\`: '}' expected. Reply with the whole line, with the fix in it.`,
			longToken: `Fix this warning on the line \`x\`: '}' expected. Reply with the whole line, with the fix in it.`,
		});
	});

	// TypeScript writes some messages as a paragraph; a very long line is a minified file.
	test('a message over several lines is read as one, and a very long line is cut', () => {
		const paragraph = problem(13, { message: 'Argument is not assignable.\n  Property \'id\' is missing.' });
		const sentence = fixInstruction(paragraph, `const x = ${'a'.repeat(400)};`, '', 1);
		assert.deepStrictEqual({
			oneLine: sentence.includes(`: Argument is not assignable. Property 'id' is missing. Reply with`),
			cut: sentence.length < 400,
		}, { oneLine: true, cut: true });
	});

	test('an explanation says where and what, for every severity by the word the report uses', () => {
		assert.deepStrictEqual({
			error: explainProblemQuestion(problem(41)),
			note: explainProblemQuestion(problem(41, { severity: 'info', source: 'cSpell', code: undefined, message: 'Unknown word (totl)' })),
			hint: explainProblemQuestion(problem(41, { severity: 'hint', source: undefined, code: undefined, message: '' })),
		}, {
			error: `Explain the error (ts 2322) at line 42 of \`src/cart.ts\`: Type 'number' is not assignable to type 'string'. What causes it here, and what would fix it?`,
			note: 'Explain the note (cSpell) at line 42 of `src/cart.ts`: Unknown word (totl). What causes it here, and what would fix it?',
			hint: 'Explain the hint at line 42 of `src/cart.ts`. What causes it here, and what would fix it?',
		});
	});

	// Two problems on one line are two rows each, and they have to say which is which.
	test('a row names its problem, cut short where the message is long', () => {
		const long = actionLabel('Argument of type \'string\' is not assignable to parameter of type \'number\'.');
		assert.deepStrictEqual({
			short: actionLabel(`Cannot find name 'totl'.`),
			long,
			fits: long.length <= MOST_LABEL_CHARS,
			paragraph: actionLabel('One.\n  Two.'),
			// Cut by characters as a reader counts them: an emoji at the cut is kept whole or left out.
			emoji: actionLabel(`${'a'.repeat(MOST_LABEL_CHARS - 2)}🙂🙂🙂`).endsWith('🙂…'),
			nothingSaid: actionLabel('  ', 'warning'),
		}, {
			short: `Cannot find name 'totl'.`,
			long: `Argument of type 'string' is not assignable to pa…`,
			fits: true,
			paragraph: 'One. Two.',
			emoji: true,
			nothingSaid: 'warning with no message',
		});
	});
});
