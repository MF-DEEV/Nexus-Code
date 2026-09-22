/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import {
	chooseTestCommand, couldNotRun, describeTests, looksLikeTests, MOST_TEST_ROUNDS, nearestTestCommands, needsTest,
	sameRun, TestCommand, testCommandsIn, testKindOf, TestLedger, testsNote, triggersTests,
} from '../testLoop';

/** Just the lines, which is what nearly every parser case is about. */
const linesOf = (text: string) => testCommandsIn(text).map(one => one.line);

suite('Nexus AI - reading a project\'s test command out of its own instructions', () => {

	test('the example every AGENTS.md is written from gives exactly the command with no blank to fill in', () => {
		// Straight off agents.md: two of these name a placeholder, one is the linter.
		const text = [
			'## Testing instructions',
			'',
			'- Find the CI plan in the .github/workflows folder.',
			'- Run `pnpm turbo run test --filter <project_name>` to run every check defined for that package.',
			'- From the package root you can just call `pnpm test`.',
			'- To focus on one step, add the Vitest pattern: `pnpm vitest run -t "<test name>"`.',
			'- After moving files, run `pnpm lint --filter <project_name>` to be sure ESLint rules still pass.',
		].join('\n');
		assert.deepStrictEqual(linesOf(text), ['pnpm test']);
	});

	test('a table of commands gives the test rows and nothing else', () => {
		// This repository's own AGENTS.md, which is also the case that has to be asked about.
		const text = [
			'| What | Command |',
			'|---|---|',
			'| Install dependencies | `npm install` |',
			'| Compile (client + built-in extensions) | `npm run compile` |',
			'| Run the editor from sources | `.\\scripts\\code.bat` (Windows) or `./scripts/code.sh` |',
			'| Type-check the client | `npm run typecheck-client` |',
			'| Unit tests, Nexus extensions | `npm run test-nexus-extensions` |',
			'| Unit tests, core | `npm run test-node` |',
			'| Layer check | `npm run valid-layers-check` |',
			'| Lint | `npx eslint extensions/nexus-ai/src` |',
		].join('\n');
		assert.deepStrictEqual(linesOf(text), ['npm run test-nexus-extensions', 'npm run test-node']);
	});

	test('a bullet list gives the test line and not the install or the dev server', () => {
		const text = '- Install deps: `pnpm install`\n- Start dev server: `pnpm dev`\n- Run tests: `pnpm test`\n';
		assert.deepStrictEqual(linesOf(text), ['pnpm test']);
	});

	test('a watcher, a snapshot update and a filtered run are not how a change is checked', () => {
		assert.deepStrictEqual(linesOf('```bash\nnpm run test:watch\nnpm test\n```'), ['npm test']);
		assert.deepStrictEqual(linesOf('Tests: `vitest --watch`'), []);
		assert.deepStrictEqual(linesOf('Tests: `vitest --watch=false`'), ['vitest --watch=false']);
		assert.deepStrictEqual(linesOf('`npx jest -u` refreshes the snapshots'), []);
		assert.deepStrictEqual(linesOf('Tests: `npm test -- --updateSnapshot`'), []);
	});

	test('a command a sentence tells you not to run is not a candidate', () => {
		assert.deepStrictEqual(linesOf('Run `pnpm vitest run`; there is no `npm test` script.'), ['pnpm vitest run']);
		assert.deepStrictEqual(linesOf('Do not run `npm test` (it needs Docker); use `npm run test:unit`.'), ['npm run test:unit']);
	});

	test('what a pasted session printed is not a command', () => {
		const text = '```console\n$ cargo test -p parser\nrunning 12 tests\ntest result: ok. 12 passed\n```';
		assert.deepStrictEqual(linesOf(text), ['cargo test -p parser']);
	});

	test('the runners of other languages are read the same way', () => {
		assert.deepStrictEqual(linesOf('Tests: `go test ./...`'), ['go test ./...']);
		assert.deepStrictEqual(linesOf('Run `uv run pytest -q` for the unit tests.'), ['uv run pytest -q']);
		assert.deepStrictEqual(linesOf('`make test` runs everything.'), ['make test']);
		assert.deepStrictEqual(linesOf('Run `./gradlew test` before you push.'), ['./gradlew test']);
		assert.deepStrictEqual(linesOf('Testy uruchamiasz przez `npm run test-node`.'), ['npm run test-node']);
		assert.deepStrictEqual(linesOf('Windows: `.\\scripts\\test.bat`, elsewhere `./scripts/test.sh`. Both run the tests.'),
			['.\\scripts\\test.bat', './scripts/test.sh']);
	});

	test('a command with no test word in it needs the sentence to say tests, and the sentence is not a heading', () => {
		assert.deepStrictEqual(linesOf('Run the tests with `make check`.'), ['make check']);
		assert.deepStrictEqual(linesOf('## Testing\n\nBuild first with `make all`.'), []);
		assert.deepStrictEqual(linesOf('Run `npm run build` before the tests.'), []);
	});

	test('nothing that is not a command is taken for one', () => {
		assert.deepStrictEqual(linesOf('Tests live in `src/test/` and are named `*.test.ts`.'), []);
		assert.deepStrictEqual(linesOf('```js\nit(\'adds up\', () => expect(total()).toBe(3));\n```'), []);
		assert.deepStrictEqual(linesOf('Install with `npm i -D vitest`, then run `npx vitest run`.'), ['npx vitest run']);
		assert.deepStrictEqual(linesOf('Tests run in CI: `docker compose run app npm test`.'), []);
		assert.deepStrictEqual(linesOf('Tests: `npm test && npm run lint`'), []);
		assert.deepStrictEqual(linesOf('Tests: `CI=1 npm test`'), []);
	});

	test('a block that changes folder hands its commands that folder, and one that leaves the project hands over nothing', () => {
		assert.deepStrictEqual(testCommandsIn('```bash\ncd packages/api\npnpm test\n```'), [{ line: 'pnpm test', cwd: 'packages/api' }]);
		assert.deepStrictEqual(testCommandsIn('```bash\ncd ../other\npnpm test\n```'), []);
		assert.deepStrictEqual(testCommandsIn('```bash\ncd /srv/app\npnpm test\n```'), []);
	});

	test('a command split over two lines is read as one, and a comment is not read at all', () => {
		const text = '```bash\n# the unit tests\npytest tests/unit \\\n  --maxfail=1\n```';
		assert.deepStrictEqual(linesOf(text), ['pytest tests/unit --maxfail=1']);
		assert.deepStrictEqual(linesOf('```sh\nnpm test # runs everything\n```'), ['npm test']);
	});

	test('the same command written twice is one candidate, however it is spelled', () => {
		assert.deepStrictEqual(linesOf('Run `npm test`, or `npm run test` — the same thing. Then `npm  test` again.'), ['npm test']);
	});

	test('e2e and coverage runs are offered but never chosen on their own', () => {
		const found = testCommandsIn('- Unit: `pnpm test:unit`\n- E2E: `pnpm test:e2e`\n- Coverage: `pnpm test --coverage`');
		assert.deepStrictEqual(found.map(one => [one.line, one.demoted === true]),
			[['pnpm test:unit', false], ['pnpm test:e2e', true], ['pnpm test --coverage', true]]);
	});

	test('the nearest file that names anything wins, and its folder comes with it', () => {
		const root = { path: 'AGENTS.md', text: 'Tests: `npm test`' };
		const near = { path: 'packages/api/AGENTS.md', text: 'Tests: `pnpm test`' };
		assert.deepStrictEqual(nearestTestCommands([root, near]), {
			from: 'packages/api/AGENTS.md',
			commands: [{ line: 'pnpm test', from: 'packages/api/AGENTS.md', cwd: 'packages/api', context: 'Tests:' }],
		});
		assert.deepStrictEqual(nearestTestCommands([root, { path: 'packages/api/AGENTS.md', text: 'No instructions yet.' }])?.from, 'AGENTS.md');
		assert.strictEqual(nearestTestCommands([]), undefined);
	});

	test('a nested file\'s own cd is added to the folder it came from', () => {
		const found = nearestTestCommands([{ path: 'apps/web/CLAUDE.md', text: '```bash\ncd server\nnpm test\n```' }]);
		assert.strictEqual(found?.commands[0].cwd, 'apps/web/server');
	});
});

suite('Nexus AI - choosing the test command without guessing', () => {

	const one: TestCommand = { line: 'npm test', from: 'AGENTS.md' };
	const other: TestCommand = { line: 'npm run test-node', from: 'AGENTS.md' };

	test('a command typed into settings wins over everything', () => {
		assert.deepStrictEqual(chooseTestCommand({ setting: ' make check ', remembered: one, fromRules: { from: 'AGENTS.md', commands: [one] } }),
			{ line: 'make check', from: 'settings' });
	});

	test('what the reader answered wins over what a file says afterwards, and a "no tests" answer is an answer', () => {
		assert.deepStrictEqual(chooseTestCommand({ remembered: { line: 'npm test', from: 'you' }, fromRules: { from: 'AGENTS.md', commands: [other] } }),
			{ line: 'npm test', from: 'you' });
		assert.deepStrictEqual(chooseTestCommand({ remembered: { none: 'this project has no tests' } }), { none: 'this project has no tests' });
	});

	test('one command in the project is used; two, none, or only a narrower one is a question', () => {
		assert.deepStrictEqual(chooseTestCommand({ fromRules: { from: 'AGENTS.md', commands: [one] } }), one);
		assert.strictEqual(chooseTestCommand({ fromRules: { from: 'AGENTS.md', commands: [one, other] } }), undefined);
		assert.strictEqual(chooseTestCommand({ fromRules: { from: 'AGENTS.md', commands: [{ ...one, demoted: true }] } }), undefined);
		assert.strictEqual(chooseTestCommand({}), undefined);
	});
});

suite('Nexus AI - which files are tests', () => {

	test('a test is a test in every language\'s spelling of it', () => {
		const tests = [
			'src/cart.test.ts', 'src/cart.spec.tsx', 'src/__tests__/cart.ts', 'test/cart.js', 'tests/cart.js',
			'spec/cart_spec.rb', 'app/tests/test_cart.py', 'pkg/cart_test.go', 'src/CartTest.java', 'src/CartTests.cs',
			'src/__snapshots__/cart.snap', 'e2e/checkout.ts', 'cypress/e2e/a.cy.ts', 'testdata/orders.json',
		];
		assert.deepStrictEqual(tests.filter(one => testKindOf(one) !== 'test'), []);
	});

	test('what decides how the tests run is setup, not a test', () => {
		assert.deepStrictEqual(['vitest.config.ts', 'app/conftest.py', '.mocharc.json', 'pytest.ini', 'src/setupTests.ts'].map(testKindOf),
			['setup', 'setup', 'setup', 'setup', 'setup']);
	});

	test('a file that merely has the letters in its name is not a test', () => {
		assert.deepStrictEqual(['src/contest.ts', 'src/latest.ts', 'src/testUtils.ts', 'src/attestation/sign.ts', 'Test.tsx'].map(testKindOf),
			['none', 'none', 'none', 'none', 'none']);
	});

	test('a test is written for code, not for documentation or a lock file', () => {
		assert.deepStrictEqual(['src/cart.ts', 'lib/total.py', 'src/cart.test.ts', 'README.md', 'package.json', 'src/types.d.ts', 'vite.config.ts'].map(needsTest),
			[true, true, false, false, false, false, false]);
	});

	test('a change to prose is not a reason to run anything', () => {
		assert.deepStrictEqual(['docs/plan.md', 'logo.png', 'LICENSE', 'src/cart.ts', 'fixtures/orders.json'].map(triggersTests),
			[false, false, false, true, true]);
	});
});

suite('Nexus AI - reading what a test run said', () => {

	test('the project\'s command is recognised however the model wrote it, and a narrower run is not it', () => {
		const project: TestCommand = { line: 'pnpm test', from: 'AGENTS.md', cwd: 'packages/api' };
		assert.ok(sameRun({ line: 'pnpm  test', cwd: 'packages/api' }, project));
		assert.ok(sameRun({ line: 'cd packages/api && pnpm run test' }, project));
		assert.ok(!sameRun({ line: 'pnpm test' }, project));
		assert.ok(!sameRun({ line: 'pnpm test -- --grep cart', cwd: 'packages/api' }, project));
		assert.ok(sameRun({ line: 'npm test' }, { line: 'npm run test', from: 'you' }));
	});

	test('a suite that reported results ran, whatever its output happens to quote', () => {
		// Both directions of the same mistake. This repository's own tests quote `Missing script:`,
		// and a monorepo's passing summary can name a workspace with no tests in it.
		assert.strictEqual(couldNotRun(1, '1 failing\n  AssertionError: expected \'npm error Missing script: "test"\' to equal x'), undefined);
		assert.strictEqual(couldNotRun(0, 'pkg/b: No test files found\npkg/c: 17 passing'), undefined);
		assert.strictEqual(couldNotRun(1, 'ℹ tests 3\nℹ pass 2\nℹ fail 1'), undefined, 'node --test');
		assert.strictEqual(couldNotRun(1, '--- FAIL: TestCart (0.00s)\nFAIL\texample/cart\t0.002s'), undefined, 'go test');
		assert.strictEqual(couldNotRun(1, 'Tests:       1 failed, 2 passed, 3 total'), undefined, 'jest');
		assert.strictEqual(couldNotRun(254, 'npm error code ENOENT\nnpm error syscall open\nnpm error path /x/package.json'),
			'there is no project to run it in there');
	});

	test('a run that says nothing about the code is told apart from a failing test', () => {
		assert.strictEqual(couldNotRun(1, 'npm error Missing script: "test"'), 'this project has no such script');
		assert.strictEqual(couldNotRun(1, 'ERR_PNPM_NO_SCRIPT  Missing script: test'), 'this project has no such script');
		assert.strictEqual(couldNotRun(1, 'No test files found, exiting with code 1'), 'the runner found no test files');
		assert.strictEqual(couldNotRun(127, 'sh: 1: mocha: not found'), 'the test command was not found');
		assert.strictEqual(couldNotRun(9009, '\'vitest\' is not recognized as an internal or external command'), 'the test command was not found');
		assert.strictEqual(couldNotRun(1, 'Error: Cannot find module \'/app/node_modules/.bin/mocha\''), 'the test runner is not installed here');
		assert.strictEqual(couldNotRun(1, '1 failing\n\n  cart totals\n  AssertionError: expected 3 to equal 4'), undefined);
		// A test about a missing file prints the words a missing runner does, and passes.
		assert.strictEqual(couldNotRun(1, '1 failing: ENOENT: no such file or directory, open \'nope.txt\''), undefined);
		assert.strictEqual(couldNotRun(0, ''), undefined);
	});

	test('a command that runs tests of some kind is told from one that does not', () => {
		assert.deepStrictEqual(['npx vitest run src/cart.test.ts', 'npm test', 'pytest -k cart', 'npm run build', 'ls test'].map(looksLikeTests),
			[true, true, true, false, false]);
	});
});

suite('Nexus AI - the ledger that decides when the tests run', () => {

	const ran = (code: number) => ({ code, timedOut: false, cancelled: false });
	const command: TestCommand = { line: 'npm test', from: 'AGENTS.md' };

	test('nothing written means nothing run and nothing said', () => {
		const ledger = new TestLedger(true, command);
		assert.strictEqual(ledger.atEnd(), 'end');
		assert.strictEqual(ledger.verdict('answered'), undefined);
	});

	test('a change to documentation alone runs nothing', () => {
		const ledger = new TestLedger(false, command);
		ledger.afterWrite('docs/plan.md', false);
		assert.strictEqual(ledger.atEnd(), 'end');
		assert.strictEqual(ledger.verdict('answered'), undefined);
	});

	test('a change with no command known asks, and a run with one runs', () => {
		const asking = new TestLedger(false);
		asking.afterWrite('src/cart.ts', false);
		assert.strictEqual(asking.atEnd(), 'resolve');
		asking.found(command);
		assert.strictEqual(asking.atEnd(), 'run');
	});

	test('told there is nothing to run, it stops asking and says why', () => {
		const ledger = new TestLedger(false);
		ledger.afterWrite('src/cart.ts', false);
		ledger.nothingToRun('this project has no tests');
		assert.strictEqual(ledger.atEnd(), 'end');
		assert.deepStrictEqual(ledger.verdict('answered'), { state: 'notRun', because: 'this project has no tests', runs: 0, changedTests: [] });
	});

	test('a passing run ends it; the answer says what was run and where it came from', () => {
		const ledger = new TestLedger(false, command);
		ledger.afterWrite('src/cart.ts', false);
		assert.strictEqual(ledger.afterRun('npm test', undefined, ran(0), 'ok', true), 'passed');
		assert.strictEqual(ledger.atEnd(), 'end');
		assert.deepStrictEqual(ledger.verdict('answered'), { state: 'passed', runs: 1, changedTests: [], command: 'npm test', from: 'AGENTS.md' });
	});

	test('rounds are counted across changes, not across runs', () => {
		const ledger = new TestLedger(false, command);
		ledger.afterWrite('src/cart.ts', false);
		assert.strictEqual(ledger.afterRun('npm test', undefined, ran(1), '1 failing', true), 'failed');
		assert.strictEqual(ledger.redRounds, 1);
		// Run again having changed nothing: the model is looking, not trying.
		ledger.afterRun('npm test', undefined, ran(1), '1 failing', false);
		assert.strictEqual(ledger.redRounds, 1);
		ledger.afterWrite('src/cart.ts', false);
		ledger.afterRun('npm test', undefined, ran(1), '1 failing', true);
		assert.strictEqual(ledger.redRounds, 2);
		assert.ok(!ledger.spent);
		ledger.afterWrite('src/cart.ts', false);
		ledger.afterRun('npm test', undefined, ran(1), '1 failing', true);
		assert.strictEqual(ledger.redRounds, MOST_TEST_ROUNDS);
		assert.ok(ledger.spent);
		assert.deepStrictEqual(ledger.verdict('gaveUp'), { state: 'gaveUp', runs: 4, changedTests: [], command: 'npm test', from: 'AGENTS.md' });
	});

	test('a passing run wipes the rounds out', () => {
		const ledger = new TestLedger(false, command);
		ledger.afterWrite('src/cart.ts', false);
		ledger.afterRun('npm test', undefined, ran(1), '1 failing', true);
		ledger.afterWrite('src/cart.ts', false);
		ledger.afterRun('npm test', undefined, ran(0), 'ok', true);
		assert.strictEqual(ledger.redRounds, 0);
		assert.strictEqual(ledger.verdict('answered')?.state, 'passed');
	});

	test('the model running the project\'s tests itself counts, and saves the editor running them again', () => {
		const ledger = new TestLedger(false, command);
		ledger.afterWrite('src/cart.ts', false);
		assert.strictEqual(ledger.afterRun('npm test', undefined, ran(0), 'ok', false), 'passed');
		assert.strictEqual(ledger.atEnd(), 'end');
		assert.strictEqual(ledger.verdict('answered')?.state, 'passed');
	});

	test('a test run made before anybody knew the command counts once the command is settled', () => {
		const ledger = new TestLedger(false);
		ledger.afterWrite('src/cart.ts', false);
		assert.strictEqual(ledger.afterRun('npm test', undefined, ran(0), '4 passing', false), 'other', 'nothing knows yet whether that was the tests');
		assert.strictEqual(ledger.atEnd(), 'resolve');
		ledger.found(command);
		assert.strictEqual(ledger.atEnd(), 'end', 'the answer to the question matched the run it already made');
		assert.strictEqual(ledger.verdict('answered')?.state, 'passed');
	});

	test('a run from before the last change is not credited to it', () => {
		const ledger = new TestLedger(false);
		ledger.afterRun('npm test', undefined, ran(0), '4 passing', false);
		ledger.afterWrite('src/cart.ts', false);
		ledger.found(command);
		assert.strictEqual(ledger.atEnd(), 'run', 'the change came after that run, so it still has to be checked');
	});

	test('a run that could not happen is not a failing test and is not a round', () => {
		const ledger = new TestLedger(false, command);
		ledger.afterWrite('src/cart.ts', false);
		assert.strictEqual(ledger.afterRun('npm test', undefined, ran(127), 'sh: mocha: not found', true), 'notRun');
		assert.strictEqual(ledger.redRounds, 0);
		assert.deepStrictEqual(ledger.verdict('answered'), {
			state: 'notRun', because: 'the test command was not found', runs: 0, changedTests: [], command: 'npm test', from: 'AGENTS.md',
		});
	});

	test('a suite that never finished says so rather than failing', () => {
		const ledger = new TestLedger(false, command);
		ledger.afterWrite('src/cart.ts', false);
		assert.strictEqual(ledger.afterRun('npm test', undefined, { code: null, timedOut: true, cancelled: false }, '', true), 'timedOut');
		assert.strictEqual(ledger.verdict('answered')?.state, 'timedOut');
	});

	test('a red suite that has been changed again says it is red, not that it was not run', () => {
		const ledger = new TestLedger(false, command);
		ledger.afterWrite('src/cart.ts', false);
		ledger.afterRun('npm test', undefined, ran(1), '1 failing', true);
		ledger.afterWrite('src/cart.ts', false);
		assert.deepStrictEqual(ledger.verdict('cut'), {
			state: 'failed', because: 'the last change has not been run against them', runs: 1, changedTests: [], command: 'npm test', from: 'AGENTS.md',
		});
		// And it is drawn as a failure, not as the amber "nobody checked".
		assert.strictEqual(describeTests(ledger.verdict('cut')!).tone, 'bad');
	});

	test('a change the tests were never run against is unverified, whichever way the run ended', () => {
		const cut = new TestLedger(false, command);
		cut.afterWrite('src/cart.ts', false);
		assert.deepStrictEqual(cut.verdict('cut'), {
			state: 'unverified', because: 'the run ended before they could be run', runs: 0, changedTests: [], command: 'npm test', from: 'AGENTS.md',
		});
		const stopped = new TestLedger(false, command);
		stopped.afterWrite('src/cart.ts', false);
		assert.strictEqual(stopped.verdict('stopped')?.because, 'you stopped the answer');
	});

	test('a change with no test beside it is asked about once, and only where a test was not written', () => {
		const ledger = new TestLedger(true, command);
		ledger.afterWrite('src/cart.ts', false);
		assert.strictEqual(ledger.atEnd(), 'nudge');
		assert.deepStrictEqual(ledger.nudgeAbout(), ['src/cart.ts']);
		ledger.nudgeSent();
		assert.strictEqual(ledger.atEnd(), 'run');
		assert.deepStrictEqual(ledger.nudgeAbout(), []);

		const wrote = new TestLedger(true, command);
		wrote.afterWrite('src/cart.ts', false);
		wrote.afterWrite('src/cart.test.ts', true);
		assert.strictEqual(wrote.atEnd(), 'run');

		const off = new TestLedger(false, command);
		off.afterWrite('src/cart.ts', false);
		assert.strictEqual(off.atEnd(), 'run');

		const prose = new TestLedger(true, command);
		prose.afterWrite('package.json', false);
		assert.strictEqual(prose.atEnd(), 'run', 'a file no test is written for is not worth asking about');

		// The case the measurement found: the model ran the tests itself, so nothing is pending -
		// and a change with no test beside it is still a change with no test beside it.
		const ranItsOwn = new TestLedger(true, command);
		ranItsOwn.afterWrite('src/cart.ts', false);
		ranItsOwn.afterRun('npm test', undefined, ran(0), '4 passing', false);
		assert.strictEqual(ranItsOwn.atEnd(), 'nudge');
		ranItsOwn.nudgeSent();
		assert.strictEqual(ranItsOwn.atEnd(), 'end', 'and asked once, it is done');
	});

	test('a test changed while the tests are failing is named, and one written this answer is not', () => {
		const ledger = new TestLedger(false, command);
		ledger.afterWrite('src/cart.ts', false);
		ledger.afterRun('npm test', undefined, ran(1), '1 failing', true);
		ledger.afterWrite('src/cart.test.ts', false, 'expect(total()).toBe(4)', 'expect(total()).toBe(3)');
		ledger.afterWrite('src/new.test.ts', true);
		ledger.afterWrite('vitest.config.ts', false);
		assert.deepStrictEqual(ledger.verdict('answered')?.changedTests, [
			{ path: 'src/cart.test.ts', how: 'changed' },
			{ path: 'vitest.config.ts', how: 'setup' },
		]);
	});

	test('nothing is named while the tests are green, and a narrower failing run is enough to start naming', () => {
		const green = new TestLedger(false, command);
		green.afterWrite('src/cart.test.ts', false, 'a', 'b');
		assert.deepStrictEqual(green.verdict('answered')?.changedTests, []);

		const narrow = new TestLedger(false, command);
		narrow.afterRun('npx vitest run src/cart.test.ts', undefined, ran(1), '1 failed', false);
		narrow.afterWrite('src/cart.test.ts', false, 'a', 'b');
		assert.deepStrictEqual(narrow.verdict('answered')?.changedTests, [{ path: 'src/cart.test.ts', how: 'changed' }]);
	});

	test('a test switched off or left checking less says which of the two it was', () => {
		const ledger = new TestLedger(false, command);
		ledger.afterWrite('src/cart.ts', false);
		ledger.afterRun('npm test', undefined, ran(1), '1 failing', true);
		ledger.afterWrite('a.test.ts', false, 'it(\'adds\', () => {', 'it.skip(\'adds\', () => {');
		ledger.afterWrite('b.test.ts', false, 'expect(a).toBe(1);\nexpect(b).toBe(2);', 'expect(a).toBe(1);');
		assert.deepStrictEqual(ledger.verdict('answered')?.changedTests, [
			{ path: 'a.test.ts', how: 'switched off' },
			{ path: 'b.test.ts', how: 'fewer checks' },
		]);
	});
});

suite('Nexus AI - what the tests say to the model and to the reader', () => {

	test('the note names the tool that changes a file, and says whose job the test is not', () => {
		const note = testsNote(1);
		assert.ok(note.includes('edit_file'), note);
		assert.ok(/not the tests/.test(note), note);
		assert.ok(/nothing to do with what you changed/.test(note), note);
		const last = testsNote(MOST_TEST_ROUNDS);
		assert.ok(/Stop changing files/.test(last), last);
		assert.ok(!last.includes('edit_file'), last);
	});

	test('every ending has a line, and a changed test has a second one', () => {
		const about = { runs: 1, command: 'npm test', changedTests: [] };
		assert.deepStrictEqual(describeTests({ state: 'passed', ...about }), { tone: 'good', text: 'Tests passed · `npm test`' });
		assert.deepStrictEqual(describeTests({ state: 'passed', ...about, runs: 2 }), { tone: 'good', text: 'Tests passed after 2 runs · `npm test`' });
		assert.deepStrictEqual(describeTests({ state: 'failed', ...about }), { tone: 'bad', text: 'Tests still failing · `npm test`' });
		assert.deepStrictEqual(describeTests({ state: 'failed', ...about, because: 'the last change has not been run against them' }),
			{ tone: 'bad', text: 'Tests still failing — the last change has not been run against them · `npm test`' });
		assert.deepStrictEqual(describeTests({ state: 'gaveUp', ...about }), { tone: 'bad', text: 'Tests failed 3 rounds in a row — stopped · `npm test`' });
		assert.deepStrictEqual(describeTests({ state: 'timedOut', ...about }), { tone: 'unproven', text: 'Tests did not finish · `npm test`' });
		assert.deepStrictEqual(describeTests({ state: 'notRun', because: 'this project has no tests', runs: 0, changedTests: [] }),
			{ tone: 'unproven', text: 'Tests not run: this project has no tests' });
		assert.deepStrictEqual(describeTests({ state: 'unverified', ...about, runs: 0 }), { tone: 'unproven', text: 'Tests not run after the last change · `npm test`' });
		assert.deepStrictEqual(describeTests({
			state: 'failed', ...about, changedTests: [{ path: 'a.test.ts', how: 'switched off' }, { path: 'b.test.ts', how: 'changed' }],
		}), {
			tone: 'bad',
			text: 'Tests still failing · `npm test`',
			warning: 'Changed a test while the tests were failing: a.test.ts (switched off), b.test.ts',
		});
	});
});
