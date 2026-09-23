/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { codeOf, contextRange, couldNotLook, countOf, describeProblems, describeProblemsWithin, MOST_LINE_CHARS, MOST_PROBLEM_ROUNDS, MOST_PROBLEMS, newProblems, NO_PROBLEMS_SHOWN, nothingFound, oneLine, onlyErrors, Problem, problemNote, severityOf, sortProblems, tidyLine, worthRaising } from '../diagnostics';

function problem(over: Partial<Problem> & Pick<Problem, 'path' | 'line' | 'message'>): Problem {
	return { severity: 'error', ...over };
}

suite('Nexus AI - what the editor already knows is wrong', () => {

	test('a problem that was already there is not something the change caused', () => {
		const already = [problem({ path: 'src/a.ts', line: 3, message: 'Cannot find name \'x\'.' })];
		assert.deepStrictEqual(newProblems(already, already), []);
	});

	test('a problem that only moved down the file is the same problem', () => {
		// The whole reason this compares kinds rather than whole diagnostics. An edit that inserts
		// two lines at the top moves everything below it, and comparing ranges - which is what
		// Cline does - reports every one of them as new.
		const before = [
			problem({ path: 'src/a.ts', line: 3, message: 'Cannot find name \'x\'.' }),
			problem({ path: 'src/a.ts', line: 9, severity: 'warning', message: '\'y\' is declared but never read.' }),
		];
		const after = [
			problem({ path: 'src/a.ts', line: 5, message: 'Cannot find name \'x\'.' }),
			problem({ path: 'src/a.ts', line: 11, severity: 'warning', message: '\'y\' is declared but never read.' }),
		];
		assert.deepStrictEqual(newProblems(before, after), []);
	});

	test('one more of a problem there was already one of is one new problem, at the line that is new', () => {
		const before = [problem({ path: 'src/a.ts', line: 3, message: 'Cannot find name \'x\'.' })];
		const after = [
			problem({ path: 'src/a.ts', line: 3, message: 'Cannot find name \'x\'.' }),
			problem({ path: 'src/a.ts', line: 40, message: 'Cannot find name \'x\'.' }),
		];
		assert.deepStrictEqual(newProblems(before, after), [problem({ path: 'src/a.ts', line: 40, message: 'Cannot find name \'x\'.' })]);
	});

	test('a change that breaks a different file is reported, because the snapshot is the workspace', () => {
		const before = [problem({ path: 'src/a.ts', line: 3, message: 'old' })];
		const after = [
			problem({ path: 'src/a.ts', line: 3, message: 'old' }),
			problem({ path: 'src/b.ts', line: 1, message: 'Module \'"./a"\' has no exported member \'total\'.', source: 'ts', code: '2305' }),
		];
		assert.deepStrictEqual(newProblems(before, after).map(one => one.path), ['src/b.ts']);
	});

	test('a problem the change fixed is not reported as anything', () => {
		const before = [problem({ path: 'src/a.ts', line: 3, message: 'broken' })];
		assert.deepStrictEqual(newProblems(before, []), []);
	});

	test('the same message from two different linters is two different problems', () => {
		const before = [problem({ path: 'src/a.ts', line: 3, message: 'Missing semicolon.', source: 'ts' })];
		const after = [
			problem({ path: 'src/a.ts', line: 3, message: 'Missing semicolon.', source: 'ts' }),
			problem({ path: 'src/a.ts', line: 3, message: 'Missing semicolon.', source: 'eslint' }),
		];
		assert.deepStrictEqual(newProblems(before, after).map(one => one.source), ['eslint']);
	});

	test('errors come first, then by file, then down the file', () => {
		const sorted = sortProblems([
			problem({ path: 'src/b.ts', line: 2, severity: 'warning', message: 'w' }),
			problem({ path: 'src/b.ts', line: 9, message: 'later' }),
			problem({ path: 'src/a.ts', line: 1, message: 'first' }),
		]);
		assert.deepStrictEqual(sorted.map(one => `${one.path}:${one.line}`), ['src/a.ts:1', 'src/b.ts:9', 'src/b.ts:2']);
	});

	test('only errors is only errors', () => {
		const mixed = [
			problem({ path: 'a.ts', line: 1, message: 'e' }),
			problem({ path: 'a.ts', line: 2, severity: 'warning', message: 'w' }),
			problem({ path: 'a.ts', line: 3, severity: 'hint', message: 'h' }),
		];
		assert.deepStrictEqual(onlyErrors(mixed).map(one => one.line), [1]);
	});

	test('the report leads with the count, names the file once, and shows the line', () => {
		const said = describeProblems([
			problem({
				path: 'src/checkout.ts',
				line: 12,
				message: 'Cannot find name \'discountt\'.',
				source: 'ts',
				code: '2304',
				context: { from: 11, lines: ['\tconst rate = 0.2;', '\treturn total * discountt;', '}'] },
			}),
			problem({ path: 'src/checkout.ts', line: 20, severity: 'warning', message: 'Unused.' }),
		]);
		assert.strictEqual(said, [
			'1 error and 1 warning:',
			'',
			'src/checkout.ts',
			'- error (ts 2304) at line 12: Cannot find name \'discountt\'.',
			'    11 | \tconst rate = 0.2;',
			'  > 12 | \treturn total * discountt;',
			'    13 | }',
			'- warning at line 20: Unused.',
		].join('\n'));
	});

	test('a problem on a line with nothing on it still gets a row', () => {
		// The shape of a live bug in Copilot's own get_errors, which drops exactly this - and a
		// missing closing brace is reported on the blank line after the code, every time.
		const said = describeProblems([problem({
			path: 'a.ts',
			line: 4,
			message: '\'}\' expected.',
			context: { from: 3, lines: ['\treturn 1;', '', ''] },
		})]);
		assert.ok(said.includes('at line 4: \'}\' expected.'), said);
		assert.ok(said.includes('> 4 | '), said);
	});

	test('a long list says how many it did not name', () => {
		const many = Array.from({ length: 25 }, (_, at) => problem({ path: 'a.ts', line: at + 1, message: `problem ${at}` }));
		const said = describeProblems(many, 20);
		assert.ok(said.startsWith('25 errors:'), said);
		assert.ok(said.endsWith('… and 5 more not listed here.'), said);
	});

	test('nothing to say is said as nothing, not as an empty list', () => {
		assert.strictEqual(describeProblems([]), '');
	});

	test('the count is a sentence, not a tally', () => {
		assert.strictEqual(countOf([]), 'no problems');
		assert.strictEqual(countOf([problem({ path: 'a.ts', line: 1, message: 'x' })]), '1 error');
		assert.strictEqual(countOf([
			problem({ path: 'a.ts', line: 1, message: 'x' }),
			problem({ path: 'a.ts', line: 2, message: 'y' }),
			problem({ path: 'a.ts', line: 3, severity: 'warning', message: 'z' }),
		]), '2 errors and 1 warning');
	});

	test('the third change in a row that leaves errors is told to stop editing', () => {
		assert.ok(!problemNote(1).includes('Stop editing'));
		assert.ok(!problemNote(MOST_PROBLEM_ROUNDS - 1).includes('Stop editing'));
		assert.ok(problemNote(MOST_PROBLEM_ROUNDS).includes('Stop editing'));
		assert.ok(problemNote(MOST_PROBLEM_ROUNDS + 4).includes('Stop editing'));
	});

	test('two problems are the same problem only where their severity, their linter and their code all match', () => {
		// Each of these swaps one field of an existing problem in place, so the count of problems in
		// the file never moves: the only thing that can make the new one news is that the kinds are
		// told apart. Add one alongside the old instead and the test passes however kindOf is
		// written, because one more of anything is one new problem.
		const was = problem({ path: 'src/a.ts', line: 3, severity: 'warning', message: 'Declaration expected.', source: 'ts', code: '1068' });
		const swapped: Problem[] = [{ ...was, severity: 'error' }, { ...was, source: 'eslint' }, { ...was, code: '1146' }];
		assert.deepStrictEqual(swapped.map(one => newProblems([was], [one])), swapped.map(one => [one]));
	});

	test('a kind there is one more of is one new problem; a kind there are two more of is two', () => {
		const before = [problem({ path: 'src/a.ts', line: 3, message: 'Cannot find name \'x\'.' })];
		const after = [3, 40, 50].map(line => problem({ path: 'src/a.ts', line, message: 'Cannot find name \'x\'.' }));
		assert.deepStrictEqual(newProblems(before, after).map(one => one.line), [40, 50]);
	});

	test('a kind whose count grew by one is one new problem, even where every one of them moved', () => {
		// The count is what is compared and never the identity: the one that sat at line 3 is not
		// there any more and there are two elsewhere, which is one more of that problem than the
		// file had - not two new ones and not none.
		const before = [problem({ path: 'src/a.ts', line: 3, message: 'Cannot find name \'x\'.' })];
		const after = [40, 50].map(line => problem({ path: 'src/a.ts', line, message: 'Cannot find name \'x\'.' }));
		assert.deepStrictEqual(newProblems(before, after).map(one => one.line), [40]);
	});

	test('a kind there are fewer of than there were is nothing new, wherever the survivor sits', () => {
		const before = [3, 9].map(line => problem({ path: 'src/a.ts', line, message: 'Cannot find name \'x\'.' }));
		const after = [problem({ path: 'src/a.ts', line: 50, message: 'Cannot find name \'x\'.' })];
		assert.deepStrictEqual(newProblems(before, after), []);
	});

	test('every file in the report is named above its own rows', () => {
		const said = describeProblems([
			problem({ path: 'src/b.ts', line: 2, message: 'second' }),
			problem({ path: 'src/a.ts', line: 1, message: 'first' }),
		]);
		assert.strictEqual(said, [
			'2 errors:',
			'',
			'src/a.ts',
			'- error at line 1: first',
			'',
			'src/b.ts',
			'- error at line 2: second',
		].join('\n'));
	});

	test('a row names whichever of its linter and its code the server gave it', () => {
		const said = describeProblems([
			problem({ path: 'a.ts', line: 1, message: 'one', source: 'eslint' }),
			problem({ path: 'a.ts', line: 2, message: 'two', code: '2304' }),
		]);
		assert.strictEqual(said, [
			'2 errors:',
			'',
			'a.ts',
			'- error (eslint) at line 1: one',
			'- error (2304) at line 2: two',
		].join('\n'));
	});

	test('with no cap asked for, the report names twenty of them and counts the rest', () => {
		const many = Array.from({ length: MOST_PROBLEMS + 1 }, (_, at) => problem({ path: 'a.ts', line: at + 1, message: `problem ${at}` }));
		const said = describeProblems(many);
		assert.deepStrictEqual(
			[said.split('\n').filter(one => one.startsWith('- ')).length, said.endsWith('… and 1 more not listed here.')],
			[MOST_PROBLEMS, true]);
	});
	// Reported by review, with a repro: the sort puts errors before warnings, so a file holding one
	// of each has another file's rows between them and had its name printed twice - which reads as
	// two files that happen to share a name.
	test('a file that has both an error and a warning is still named once', () => {
		const said = describeProblems([
			problem({ path: 'src/a.ts', line: 1, message: 'e' }),
			problem({ path: 'src/b.ts', line: 2, message: 'e' }),
			problem({ path: 'src/a.ts', line: 9, severity: 'warning', message: 'w' }),
		]);
		assert.deepStrictEqual(said.split('\n').filter(one => one === 'src/a.ts').length, 1, said);
	});

	test('a severity with no plural of its own is not given one', () => {
		// "2 infos" is not English, and the editor calls this severity Information.
		assert.strictEqual(countOf([
			problem({ path: 'a.ts', line: 1, severity: 'info', message: 'x' }),
			problem({ path: 'a.ts', line: 2, severity: 'info', message: 'y' }),
		]), '2 notes');
	});

	test('a cap of nothing still names something, since a report of nothing but a count says nothing', () => {
		const said = describeProblems([problem({ path: 'a.ts', line: 1, message: 'x' })], 0);
		assert.ok(said.includes('at line 1: x'), said);
	});
});

suite('Nexus AI - reading what a language server said', () => {

	test('a message written over several lines arrives as one', () => {
		// TypeScript writes a mismatched object type as a paragraph with its reasons indented under
		// it. Left alone the rows break, and two reports of one problem differ by whitespace - which
		// is enough for the before-and-after comparison to call an old problem a new one.
		assert.strictEqual(
			oneLine('Type \'A\' is not assignable to type \'B\'.\n  Property \'x\' is missing.\r\n    Did you mean \'y\'?'),
			'Type \'A\' is not assignable to type \'B\'. Property \'x\' is missing. Did you mean \'y\'?');
	});

	test('a code is read whichever of the three shapes a server wrote it in', () => {
		assert.deepStrictEqual(
			[codeOf(2304), codeOf('no-unused-vars'), codeOf({ value: 2304 }), codeOf(undefined), codeOf(null), codeOf('')],
			['2304', 'no-unused-vars', '2304', undefined, undefined, undefined]);
	});

	test('a severity the editor does not define becomes a note, never nothing', () => {
		// Nothing sorts by NaN, is dropped by onlyErrors, counts as nothing in the tally - and
		// still prints a row. Present in the list and absent from the count is the worse answer.
		assert.deepStrictEqual([0, 1, 2, 3, 9, -1].map(severityOf), ['error', 'warning', 'info', 'hint', 'info', 'info']);
	});

	test('the lines quoted round a problem stay inside the file', () => {
		assert.deepStrictEqual(contextRange(1, 3), { from: 1, to: 2 });
		assert.deepStrictEqual(contextRange(3, 3), { from: 2, to: 3 });
		assert.deepStrictEqual(contextRange(1, 1), { from: 1, to: 1 });
	});

	test('a problem past the end of the file quotes nothing rather than guessing', () => {
		// A server reports on the file it was last shown, and the buffer may be shorter by now.
		assert.strictEqual(contextRange(9, 3), undefined);
		assert.strictEqual(contextRange(1, 0), undefined);
		assert.strictEqual(contextRange(0, 3), undefined);
	});

	test('a quoted line loses its trailing whitespace and its tail, and keeps its tabs', () => {
		// The tab matters: the model quotes these lines back in an edit_file search, and a search
		// whose indentation was helpfully turned into spaces is a search that misses.
		assert.strictEqual(tidyLine('\t\treturn total;   '), '\t\treturn total;');
		assert.strictEqual(tidyLine('x'.repeat(500)).length, MOST_LINE_CHARS);
	});

	test('finding nothing and being unable to look are never the same sentence', () => {
		const named = nothingFound('src/a.ts');
		const whole = nothingFound(undefined);
		assert.ok(named.includes('does not mean the tests pass'), named);
		assert.ok(whole.includes('only looks at files that have been opened'), whole);
		assert.ok(!couldNotLook('src/a.ts').includes('no problems'), couldNotLook('src/a.ts'));
	});

	// `@problems` in the composer. What it sends is one part of the message, and a part that
	// overruns its share is dropped whole - so the report has to fit, and the count has to survive
	// the fitting, or the model is told about three problems out of three hundred as if that were all.
	test('asked for the problems, the errors and warnings are handed over within the room there is', () => {
		const many = Array.from({ length: 30 }, (_, at) => problem({
			path: `src/f${String(at).padStart(2, '0')}.ts`, line: 10, message: `Cannot find name 'x${at}'.`,
			context: { from: 9, lines: ['const a = 1;', `use(x${at});`, 'const b = 2;'] },
		}));
		const noise = [problem({ path: 'src/a.ts', line: 1, severity: 'hint', message: 'Unused.' }), problem({ path: 'src/a.ts', line: 2, severity: 'info', message: 'Spelling.' })];
		const roomy = describeProblemsWithin([...noise, ...many], 100000);
		const tight = describeProblemsWithin(many, 700);
		const tiny = describeProblemsWithin(many, 30);
		assert.deepStrictEqual({
			serious: worthRaising([...noise, ...many]).length,
			roomy: roomy === describeProblems(many),
			roomyIgnoresNoise: !roomy.includes('Spelling'),
			tightFits: tight.length <= 700,
			tightKeepsTheCount: tight.startsWith('30 errors:'),
			tightSaysWhatItLeftOut: /… and \d+ more not listed here\./.test(tight),
			tinyFits: tiny.length <= 30,
			nothing: describeProblemsWithin(noise, 1000),
			nothingCut: describeProblemsWithin([], 20).length,
		}, {
			serious: 30,
			roomy: true,
			roomyIgnoresNoise: true,
			tightFits: true,
			tightKeepsTheCount: true,
			tightSaysWhatItLeftOut: true,
			tinyFits: true,
			nothing: NO_PROBLEMS_SHOWN,
			nothingCut: 20,
		});
	});

	test('the quoted lines go before the problems do', () => {
		const two = [1, 2].map(at => problem({
			path: 'src/a.ts', line: at * 10, message: `Problem ${at}.`,
			context: { from: at * 10, lines: ['x'.repeat(150)] },
		}));
		const bare = describeProblems(two.map(({ context: _context, ...rest }) => rest));
		// Room for both problems without their lines, not for both with them.
		assert.strictEqual(describeProblemsWithin(two, bare.length), bare);
	});
});
/**
 * Two orderings and one `finally` that the type checker cannot see, each of which is the whole
 * feature working or silently not working. Held by reading the source, the way the checkpoint
 * orderings in `changesProtocol.test.ts` are.
 */
suite('Nexus AI - the editor is asked before the change, and let go of afterwards', () => {

	function runner(): string {
		return fs.readFileSync(path.join(__dirname, '..', '..', '..', 'src', 'agent', 'toolRunner.ts'), 'utf8');
	}

	function body(source: string, name: string): string {
		const start = source.indexOf(`private async ${name}(`);
		assert.ok(start >= 0, `${name} is not declared where this test looks for it`);
		return source.slice(start, source.indexOf('\n\tprivate ', start + 1));
	}

	// Putting a file in front of a language server is what makes its existing errors appear at
	// all. Take the before-picture any earlier and the first change to a file is reported as
	// having caused everything the file walked in with.
	test('the file is looked at before the picture of what was already wrong is taken', () => {
		const watching = body(runner(), 'watching');
		assert.ok(watching.indexOf('watch.attend(') < watching.indexOf('watch.begin()'), watching);
	});

	// The other half: a picture taken after the edit has the edit in it.
	test('the picture is taken before the change, in both of the places a change is made', () => {
		const source = runner();
		const edit = body(source, 'editFile');
		const write = body(source, 'writeFile');
		assert.ok(edit.indexOf('this.watching(') < edit.indexOf('this.edits.apply('), edit);
		assert.ok(write.indexOf('this.watching(') < write.indexOf('this.edits.write('), write);
	});

	// A probe holds a subscription. `apply` and `write` can throw rather than return a refusal, and
	// the loop above swallows that - so a listener released only on the paths that return is a
	// listener leaked for the rest of the session.
	test('the watch is given back however the change ends', () => {
		const source = runner();
		for (const name of ['editFile', 'writeFile']) {
			assert.ok(/\}\s*finally\s*\{\s*probe\?\.dispose\(\);/.test(body(source, name)), `${name} does not dispose the probe in a finally`);
		}
	});
});
