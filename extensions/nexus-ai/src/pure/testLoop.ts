/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What makes the tests part of the loop rather than something you have to ask for.
//
// The loop already closes on the editor's own errors (`diagnostics.ts`): a change is followed by
// what it broke, and three changes in a row that leave errors end the editing. Red underlines are a
// weak proof that code works, though - they say it compiles - and the strong one was left to the
// model's own initiative. This file is the other half: the project's test command, read out of the
// project's own `AGENTS.md`; whether a run passed, failed or never ran at all; how many rounds of
// fixing have gone by; and which of the files that were changed are tests.
//
// Two decisions shape everything here.
//
// **Never guess the command.** A command that is missing costs one question to a person. A command
// that is wrong costs three rounds of a model trying to fix a project it has misunderstood - and
// this very repository is the proof of how cheap a wrong guess looks: its root `package.json` has
// `"test": "echo Please run any of the test scripts"`, so a guessed `npm test` exits 0 and reports
// success on a repository whose tests it never ran. So a command is used by itself only where the
// project named exactly one, and anything else is asked about once and remembered.
//
// **A green test suite is not the goal; a correct change is.** A model told to make the tests pass
// can do it by weakening the test, which is the failure mode every agent with this feature has been
// reported doing. Nothing here can stop that - it is one `edit_file` away at any time - so instead
// every test this run changed is named, with what the change did to it, and said out loud on the
// answer where nobody has to go looking for it.

/** One command a project named, with where it came from and where it has to run. */
export interface TestCommand {
	/** The command line, as the project wrote it. */
	readonly line: string;
	/** Where it was read from, in the words the reader is shown: a path, `settings`, or `you`. */
	readonly from: string;
	/** The folder it belongs to, relative to the workspace, where that is not the root. */
	readonly cwd?: string;
	/** The line or row it was read from, for a picker that has to show why this is a candidate. */
	readonly context?: string;
	/**
	 * Set on a candidate that is a narrower or slower run than "the tests": end-to-end suites,
	 * coverage, benchmarks, and anything with a filter in it. Never used on its own; a project whose
	 * only candidates are these is a project to ask about.
	 */
	readonly demoted?: boolean;
}

/** One rules file, as `ProjectRules` read it. */
export interface RuleText {
	readonly path: string;
	readonly text: string;
}

/** What one file named, and which file that was. */
export interface TestCommandsFound {
	readonly from: string;
	readonly commands: readonly TestCommand[];
}

/** What a process did, where one actually ran. */
export interface CommandRan {
	readonly code: number | null;
	readonly timedOut: boolean;
	readonly cancelled: boolean;
}

/** How a test this run changed was changed. Each is a different thing to tell somebody. */
export type TestChange = 'changed' | 'switched off' | 'fewer checks' | 'setup';

export interface ChangedTest {
	readonly path: string;
	readonly how: TestChange;
}

/**
 * What became of the tests for one answer.
 *
 * `notRun` is deliberately not `failed`: a suite that could not start says nothing about the code,
 * and telling somebody their tests failed when the runner was missing is a lie they would act on.
 */
export type TestsState = 'passed' | 'failed' | 'gaveUp' | 'unverified' | 'notRun' | 'timedOut';

export interface TestsVerdict {
	readonly state: TestsState;
	/** What was run, where anything was. */
	readonly command?: string;
	readonly from?: string;
	/** How many runs of it finished during this answer. */
	readonly runs: number;
	/** For `notRun` and `unverified`: why, in the words the reader is shown. */
	readonly because?: string;
	/** Tests this answer changed while the tests were failing. */
	readonly changedTests: readonly ChangedTest[];
}

/**
 * What is answered where there is nothing to run, with the reason the line under the answer gives.
 *
 * A type of its own with a guard beside it rather than an `in` test at each of the five places that
 * ask: a union told apart by `'none' in answer` is a union told apart differently in five files the
 * day somebody adds a field.
 */
export interface NoTests {
	readonly none: string;
	/**
	 * Set where the command is merely **unknown** - nobody answered, a task cannot ask - rather than
	 * where somebody said this project has no tests.
	 *
	 * The difference decides one thing: a change with no test beside it is still worth asking about
	 * when nothing knows how to run the suite, and is not worth asking about when the answer was
	 * "there are no tests here".
	 */
	readonly unknown?: boolean;
}

/** Whether the answer is "there is nothing to run", and why. */
export function noTests(answer: TestCommand | NoTests): answer is NoTests {
	return (answer as NoTests).none !== undefined;
}

/** How the loop asks for the command and whether it asks for a test to be written. */
export interface TestsHook {
	/** The command as far as it is known without asking anybody. */
	readonly known?: TestCommand;
	/** Whether the run may be sent back once for a test of its own change. */
	readonly writeTests: boolean;
	/**
	 * The command, asking the person where the project did not say. Answers `{ none }` where there
	 * is nothing to run - a project with no tests, a question nobody answered, a task, which never
	 * asks - and the reason is what the answer line then says.
	 */
	resolve(signal: AbortSignal, note: (label: string) => void): Promise<TestCommand | NoTests>;
}

// ---------------------------------------------------------------------------------------------
// Reading a command out of the project's own words
// ---------------------------------------------------------------------------------------------

/** The fence a block opens and closes with, and the language it declared. */
const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#-]*)/;

/** Fences whose contents are a shell. A `ts` block is code, and code is full of the word "test". */
const SHELL_FENCE = new Set(['', 'sh', 'bash', 'zsh', 'shell', 'console', 'terminal', 'fish', 'powershell', 'pwsh', 'ps1', 'cmd', 'bat', 'batch', 'text']);

/** An inline code span. The backtick run has to match, so `` `a ` b` `` is one span, not two. */
const SPAN = /(`+)([^`\n]+?)\1(?!`)/g;

/** A prompt somebody pasted along with the command. What follows it in that block is output. */
const PROMPT = /^\s*(?:\$|%|>|PS[^>]*>)\s+/;

/**
 * Something that runs something. A candidate has to *start* with one of these.
 *
 * The list is the reason a path or a sentence in backticks is not mistaken for a command:
 * `src/test/` and `*.spec.ts` are both full of the word "test" and neither starts a process. A
 * script by name counts - `./scripts/test.sh`, `.\scripts\test.bat` - because a project that keeps
 * its own runner says so that way.
 */
const RUNNER = /^(?:npm|npx|pnpm|pnpx|yarn|bun|bunx|deno|node|make|just|task|cargo|go|python3?|py|pytest|uv|uvx|poetry|pipenv|tox|nox|hatch|pdm|rye|mvn|gradle|dotnet|bundle|rspec|rake|mix|swift|ctest|bazel|nx|turbo|lerna|rush|vitest|jest|mocha|ava|karma|jasmine|phpunit|composer|flutter|dart|zig|sbt|elixir|\.{1,2}[\\/][\w.\\/-]+|[\w.\\/-]+\.(?:sh|bat|cmd|ps1))(?=\s|$)/i;

/**
 * The word that makes a command a test command, whichever separator it is written with.
 *
 * `check` is deliberately absent. It reads as a test word and this repository has
 * `npm run valid-layers-check`, which is not the tests; a `make check` that is gets in through the
 * sentence around it instead.
 */
const TEST_WORD = /(?:^|[\s:\\/_.-])(?:tests?|specs?|vitest|jest|mocha|pytest|rspec|phpunit|ava|karma|jasmine|nextest|ctest|unittest|tox|nox)(?=$|[\s:\\/_.-])/i;

/** The same word in a sentence, which is what lets `make check` be a test command. */
const TEST_PROSE = /\b(?:tests?|testing|suite|specs?)\b/i;

/**
 * A watcher. It never exits, so it would be run for the whole timeout and then killed - three
 * minutes of a working test suite reported to the model as a command that failed.
 */
const WATCH = /(?:^|[\s:_-])(?:watch|watchAll|dev)(?=$|[\s:_-])|--watch(?:All)?(?!=false)\b|\bptw\b|pytest-watch/i;

/** "Make the tests pass" in a single flag. Never run by anything that is checking a change. */
const UPDATES = /(?:^|\s)(?:-u|--update-?snapshots?|--updateSnapshot|--snapshot-update|--force-update)(?=\s|$)/i;

/** Something for a person to fill in. `go test ./...` is not one, which is why `...` is guarded. */
const PLACEHOLDER = /<[^<>\n]{1,60}>|\{\{[^}\n]*\}\}|\$\{?[A-Z_][A-Z0-9_]*\}?|(?<![.\\/])\.{3}(?![.\\/])|\byour[-_ ]/;

/** Fetching, installing or moving things about is not running the tests. */
const INSTALLS = /(?:^|[\s;&|])(?:npm|pnpm|yarn|bun)\s+(?:i|install|add|ci|remove|uninstall|update|up|link|unlink|publish)\b|\bpip3?\s+install\b|(?:^|[\s;&|])(?:git|docker|podman|kubectl|ssh|scp|curl|wget)\s/i;

/** A script whose name says it is not the tests, however much the sentence around it says tests. */
const NOT_A_TEST_SCRIPT = /\b(?:build|compile|lint|format|fmt|install|dev|start|serve|clean|typecheck|type-check|tsc|prettier|eslint|deploy|publish|release|generate|codegen|migrate|seed|docs?|setup|bootstrap|ci)\b/i;

/** A sentence telling you *not* to run the thing it is about to name. */
const NEGATED = /\b(?:don'?t|do not|never|avoid|not|no|instead of|rather than|deprecated|obsolete|nie|zamiast)\b[^`]{0,32}$/i;

/** Slower or narrower than "the tests": worth offering, never worth choosing by itself. */
const DEMOTE = /\b(?:e2e|integration|coverage|cov|bench(?:mark)?s?|smoke|perf|playwright|cypress|browser|nightly|slow)\b|(?:^|\s)(?:--grep|-g|-t|--testNamePattern|-k|--filter|-run|--only|--file)(?=\s|=)/i;

/** A `cd` into somewhere inside the project, which is where the lines after it run. */
const CD_LINE = /^cd\s+(?:"([^"]+)"|'([^']+)'|([^\s&|;]+))\s*$/;

/** One command read out of a file, before it is told which file it came from. */
interface Candidate {
	readonly line: string;
	readonly cwd?: string;
	readonly context?: string;
	readonly demoted?: boolean;
}

/**
 * Every test command one file names, in the order it names them.
 *
 * Read line by line rather than through `blocksFrom`: that parser is for drawing markdown, it folds
 * a paragraph's lines together and it knows nothing about a `$` prompt or a line continuation, all
 * three of which decide whether what is in front of us is a command or the output of one.
 */
export function testCommandsIn(text: string): readonly Candidate[] {
	const found: Candidate[] = [];
	const already = new Set<string>();
	let fence: string | undefined;
	let shell = false;
	let prompted = false;
	let lead = '';
	let cwd: string | undefined;
	let elsewhere = false;
	let pending = '';

	const keep = (line: string, context: string, folder?: string) => {
		const tidy = line.trim();
		if (!qualifies(tidy, context)) {
			return;
		}
		const key = `${folder ?? ''}\u0000${normalise(tidy)}`;
		if (already.has(key)) {
			return;
		}
		already.add(key);
		found.push({
			line: tidy,
			...(folder ? { cwd: folder } : {}),
			...(context.trim() ? { context: context.trim().slice(0, 200) } : {}),
			...(DEMOTE.test(tidy) ? { demoted: true } : {}),
		});
	};

	for (const raw of text.split(/\r?\n/)) {
		const fenced = FENCE.exec(raw);
		if (fence !== undefined) {
			if (fenced && raw.trim().startsWith(fence)) {
				fence = undefined;
				prompted = false;
				cwd = undefined;
				elsewhere = false;
				pending = '';
				continue;
			}
			if (!shell || elsewhere) {
				continue;
			}
			// A line ending in a backslash is half a command; the rest is on the next one.
			const joined = `${pending}${stripComment(raw).trim()}`.trim();
			if (joined.endsWith('\\')) {
				pending = `${joined.slice(0, -1).trim()} `;
				continue;
			}
			pending = '';
			if (!joined || joined.startsWith('#')) {
				continue;
			}
			const hasPrompt = PROMPT.test(joined);
			if (hasPrompt) {
				prompted = true;
			} else if (prompted) {
				// This block shows what the command printed, and printed lines are not commands.
				continue;
			}
			const line = joined.replace(PROMPT, '');
			const moved = CD_LINE.exec(line);
			if (moved) {
				const to = (moved[1] ?? moved[2] ?? moved[3] ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
				// Somewhere outside the project, or somewhere nothing can work out: the rest of this
				// block is about a folder we cannot name, so none of it is a candidate.
				if (!to || to.startsWith('/') || to.startsWith('~') || /(^|\/)\.\.(\/|$)/.test(to) || /^[a-zA-Z]:/.test(to)) {
					elsewhere = true;
				} else {
					cwd = to === '.' ? undefined : to;
				}
				continue;
			}
			keep(line, lead, cwd);
			continue;
		}
		if (fenced) {
			fence = fenced[1];
			shell = SHELL_FENCE.has((fenced[2] ?? '').toLowerCase());
			continue;
		}
		const spans = spansIn(raw);
		if (spans.length) {
			const around = raw.replace(SPAN, ' ');
			let from = 0;
			for (const span of spans) {
				const before = raw.slice(from, span.at);
				from = span.at;
				if (NEGATED.test(before)) {
					continue;
				}
				keep(span.text, around);
			}
		}
		// A heading is never the sentence that makes a command a test command: "## Testing
		// instructions" sits above the lint command as often as above the test one.
		const words = raw.trim();
		if (words && !/^#{1,6}\s/.test(words)) {
			lead = words.replace(SPAN, ' ');
		}
	}
	return found;
}

/** The inline code spans of one line, with where each starts. */
function spansIn(line: string): readonly { readonly text: string; readonly at: number }[] {
	const spans: { text: string; at: number }[] = [];
	SPAN.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = SPAN.exec(line)) !== null) {
		spans.push({ text: match[2], at: match.index });
	}
	return spans;
}

/** A trailing `# …` goes; a `#` inside quotes stays, because it is part of the command. */
function stripComment(line: string): string {
	return line.replace(/\s+#[^"'`]*$/, '');
}

/** Whether one candidate is a command this project runs its tests with. */
function qualifies(line: string, context: string): boolean {
	if (!line || line.length > 200 || /[\n]/.test(line)) {
		return false;
	}
	if (!RUNNER.test(line)) {
		return false;
	}
	if (WATCH.test(line) || UPDATES.test(line) || PLACEHOLDER.test(line) || INSTALLS.test(line)) {
		return false;
	}
	// Chained or piped: which half is the tests is not something to work out from a sentence, and
	// running a line with `&&` in it means running whatever the other half is as well.
	if (/[|;]|&&|\$\(|`/.test(line)) {
		return false;
	}
	if (TEST_WORD.test(line)) {
		return !NOT_A_TEST_SCRIPT.test(line) || TEST_WORD.test(scriptNameOf(line));
	}
	// Nothing in the command says tests, so the sentence has to - and then the command has to be
	// something whose name does not say it is the build, the linter or the dev server.
	return TEST_PROSE.test(context) && !NOT_A_TEST_SCRIPT.test(line);
}

/** What a runner was asked to run: the last word of `npm run x`, or the command's own tail. */
function scriptNameOf(line: string): string {
	const parts = line.split(/\s+/);
	return parts[parts.length - 1] ?? '';
}

/** Whitespace folded and `npm run test` read as `npm test`, so the two are one candidate. */
export function normalise(line: string): string {
	return line
		.trim()
		.replace(/\s+/g, ' ')
		.replace(/^(npm|pnpm|yarn|bun)\s+run\s+test$/i, '$1 test');
}

/**
 * The commands the nearest file names, and which file that was.
 *
 * `files` arrive as `ProjectRules` hands them over - the workspace root first, the folder being
 * worked in last - and the nearest file that names anything wins outright, on the same rule the
 * rules themselves are read with. A nested file's commands belong to that file's folder: a
 * `pnpm test` in `packages/api/AGENTS.md` run from the root is either the wrong package's tests or
 * a missing script, and three red rounds either way.
 */
export function nearestTestCommands(files: readonly RuleText[]): TestCommandsFound | undefined {
	for (let at = files.length - 1; at >= 0; at--) {
		const file = files[at];
		const found = testCommandsIn(file.text);
		if (!found.length) {
			continue;
		}
		const folder = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '';
		return {
			from: file.path,
			commands: found.map(one => ({
				line: one.line,
				from: file.path,
				...(joinFolder(folder, one.cwd) ? { cwd: joinFolder(folder, one.cwd) } : {}),
				...(one.context ? { context: one.context } : {}),
				...(one.demoted ? { demoted: true } : {}),
			})),
		};
	}
	return undefined;
}

function joinFolder(folder: string, inside?: string): string {
	return [folder, inside].filter(one => one && one.length > 0).join('/');
}

/**
 * Where the answer to "how does this project run its tests" is kept.
 *
 * Per workspace, and named here because two things read it: the panel, which asks the question, and
 * a background task, which never asks and so can only use what the panel already learned. A second
 * copy of the string in the other file is a key that goes wrong on the day one of them is renamed.
 */
export const TEST_COMMAND_KEY = 'nexusAi.tests.command';

/** What is written under that key. Every field optional, because it was written by an older build. */
export interface KeptTestCommand {
	readonly line?: string;
	readonly cwd?: string;
	readonly from?: string;
	readonly none?: string;
}

/** What was remembered, read back into the shape the rest of this file uses. */
export function rememberedTestCommand(kept: KeptTestCommand | undefined): TestCommand | NoTests | undefined {
	if (!kept) {
		return undefined;
	}
	if (kept.none) {
		return { none: kept.none };
	}
	return kept.line ? { line: kept.line, from: kept.from ?? 'you', ...(kept.cwd ? { cwd: kept.cwd } : {}) } : undefined;
}

/** What to write under that key, so both readers agree on the shape. */
export function keepTestCommand(answer: TestCommand | NoTests): KeptTestCommand {
	return noTests(answer)
		? { none: answer.none }
		: { line: answer.line, from: answer.from, ...(answer.cwd ? { cwd: answer.cwd } : {}) };
}

/**
 * The command to run without asking, or nothing where somebody has to be asked.
 *
 * The order is what somebody said most recently and most deliberately. A setting is typed by hand,
 * so it wins; then the answer to the question this feature asked, because a person who chose a
 * command chose it over whatever a file says, and the way back is `Forget` rather than an edit to
 * `AGENTS.md`; then the project's own file, but **only where it names exactly one** command that is
 * not a narrower run. Two candidates is not a tie to break silently: this repository's own
 * `AGENTS.md` names one command for the extensions and another for the core, and either of them
 * chosen for somebody is wrong half the time.
 */
export function chooseTestCommand(from: {
	readonly setting?: string;
	readonly remembered?: TestCommand | NoTests;
	readonly fromRules?: TestCommandsFound;
}): TestCommand | NoTests | undefined {
	const typed = from.setting?.trim();
	if (typed) {
		return { line: typed, from: 'settings' };
	}
	if (from.remembered) {
		return from.remembered;
	}
	const named = from.fromRules?.commands.filter(one => !one.demoted) ?? [];
	if (named.length === 1) {
		return named[0];
	}
	return undefined;
}

// ---------------------------------------------------------------------------------------------
// Which files are tests
// ---------------------------------------------------------------------------------------------

/** A test, the things that decide what a test does, or neither. */
export type TestKind = 'test' | 'setup' | 'none';

const TEST_PATHS: readonly RegExp[] = [
	/(^|\/)__tests__\//i,
	/(^|\/)(tests?|specs?|e2e|cypress|testdata|fixtures?)\//i,
	/(^|\/)__snapshots__\//i,
	/\.(test|spec)\.[cm]?[jt]sx?$/i,
	/\.(test|spec)\.(py|rb|go|rs|java|kt|cs|php|swift|dart|ex|exs)$/i,
	/(^|\/)test_[^/]+\.py$/i,
	/_test\.(py|go|rb|exs?)$/i,
	/_spec\.(rb|js|ts)$/i,
	/(Test|Tests|IT|Spec)\.(java|kt|cs|scala|swift)$/,
	/\.snap$/i,
];

const SETUP_PATHS: readonly RegExp[] = [
	/(^|\/)conftest\.py$/i,
	/(^|\/)(jest|vitest|playwright|cypress|karma|ava|jasmine)\.config\.[cm]?[jt]s$/i,
	/(^|\/)\.mocharc(\.[\w]+)?$/i,
	/(^|\/)(pytest\.ini|tox\.ini|nox\.py|noxfile\.py)$/i,
	/(^|\/)(setupTests?|testSetup|test-setup)\.[cm]?[jt]sx?$/i,
];

/**
 * Whether a path is a test, something a test needs, or ordinary code.
 *
 * Deliberately not `browserWords.ts`'s `affectsPage` rule, which lumps tests in with docs, lock
 * files and build output: this decides whether to warn somebody that a test was changed, and
 * warning about `src/contest.ts` or `latest.ts` teaches people to ignore the warning.
 */
export function testKindOf(path: string): TestKind {
	const tidy = path.replace(/\\/g, '/');
	if (TEST_PATHS.some(one => one.test(tidy))) {
		return 'test';
	}
	if (SETUP_PATHS.some(one => one.test(tidy))) {
		return 'setup';
	}
	return 'none';
}

const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts|py|go|rs|java|kt|kts|cs|rb|php|swift|scala|c|cc|cpp|cxx|h|hpp|m|mm|dart|ex|exs|lua|zig|vue|svelte)$/i;
const CONFIGURED = /(^|\/)[\w.-]*\.config\.[cm]?[jt]s$/i;
const NOT_CODE = /\.(md|mdx|markdown|txt|rst|adoc|json|jsonc|yaml|yml|toml|ini|cfg|lock|snap|csv|log|svg|png|jpe?g|gif|webp|ico|pdf)$/i;

/** Code whose change is the kind of thing a test is written for. */
export function needsTest(path: string): boolean {
	const tidy = path.replace(/\\/g, '/');
	if (testKindOf(tidy) !== 'none' || NOT_CODE.test(tidy) || CONFIGURED.test(tidy)) {
		return false;
	}
	return CODE.test(tidy) && !/\.d\.ts$/i.test(tidy);
}

/** Whether changing this file is a reason to run the tests at all. A README is not. */
export function triggersTests(path: string): boolean {
	const tidy = path.replace(/\\/g, '/');
	return !/\.(md|mdx|markdown|txt|rst|adoc|svg|png|jpe?g|gif|webp|ico|pdf)$/i.test(tidy)
		&& !/(^|\/)(LICENSE|NOTICE|CHANGELOG|\.gitignore|\.gitattributes|\.editorconfig)$/i.test(tidy);
}

/** A command that runs tests of some kind, which is not the same as *the* project's command. */
export function looksLikeTests(line: string): boolean {
	const tidy = line.trim();
	return RUNNER.test(tidy) && TEST_WORD.test(tidy) && !INSTALLS.test(tidy);
}

/**
 * Whether what the model ran is the project's own test command.
 *
 * A `cd packages/api && pnpm test` typed by a model is the same run as `pnpm test` in
 * `packages/api`, and a narrower run (`npm test -- --grep cart`) is not the same run at all: it can
 * pass while the suite the project means is red.
 */
export function sameRun(ran: { readonly line: string; readonly cwd?: string }, project: TestCommand): boolean {
	let line = ran.line.trim();
	let cwd = ran.cwd ?? '';
	const chained = /^cd\s+(?:"([^"]+)"|'([^']+)'|([^\s&|;]+))\s*&&\s*(.+)$/.exec(line);
	if (chained) {
		const to = (chained[1] ?? chained[2] ?? chained[3] ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
		if (/^[/~]|(^|\/)\.\.(\/|$)/.test(to)) {
			return false;
		}
		cwd = [cwd, to === '.' ? '' : to].filter(one => one).join('/');
		line = chained[4].trim();
	}
	return normalise(line) === normalise(project.line) && cwd.replace(/\/+$/, '') === (project.cwd ?? '').replace(/\/+$/, '');
}

// ---------------------------------------------------------------------------------------------
// Reading what a run said
// ---------------------------------------------------------------------------------------------

/** cmd.exe's own "not found", which is not 127. */
const NOT_FOUND_CODES = new Set([127, 9009]);

const NOT_FOUND: readonly { readonly test: RegExp; readonly because: string }[] = [
	{ test: /Missing script:|ERR_PNPM_NO_SCRIPT|error Command ".{0,60}" not found|Couldn't find a script named|error: Script not found|Unknown task/i, because: 'this project has no such script' },
	// `npm test` where there is no package.json - the ordinary shape of a command pointed at the
	// wrong folder. Measured: exit 254 and `npm error code ENOENT … package.json`.
	// npm prints the code and the path on separate lines, so this one reads across them.
	{ test: /ENOENT[\s\S]{0,200}package\.json|Could not read package\.json|ERR_PNPM_NO_IMPORTER_MANIFEST_FOUND|no such file or directory[\s\S]{0,80}(?:package\.json|Cargo\.toml|go\.mod|pyproject\.toml)/i, because: 'there is no project to run it in there' },
	{ test: /No test files found|Could not find .{0,20}test files|no tests? (?:ran|to run)/i, because: 'the runner found no test files' },
	// Only the runner's own missing module, never a bare "not found": a test that checks what
	// happens when a file is missing prints that phrase on its way to passing.
	{ test: /Cannot find module .{0,160}node_modules[\\/]\.bin/i, because: 'the test runner is not installed here' },
];

/**
 * Why a run says nothing about the code, where that is the case.
 *
 * A missing script, a missing runner and an empty suite all exit non-zero and none of them is a
 * failing test. Handing them to the model as failures is three rounds of it trying to fix a
 * project whose dependencies are not installed - and in a background task, whose worktree starts
 * without `node_modules`, that is the ordinary case rather than the unlucky one.
 */
export function couldNotRun(code: number | null, output: string): string | undefined {
	// A run that finished cleanly ran, whatever its output says. Read the other way round, a
	// monorepo whose passing summary contains "No test files found" for one workspace was reported
	// as never having run at all.
	if (code === 0) {
		return undefined;
	}
	if (code !== null && NOT_FOUND_CODES.has(code)) {
		return 'the test command was not found';
	}
	// A suite that reported results ran, whatever else its output quotes. Without this, a failing
	// test whose message contains one of the phrases below - this repository's own tests quote
	// `Missing script:` in two places - is filed as a suite that never ran, and the model is never
	// told its change broke anything.
	if (RAN.test(output)) {
		return undefined;
	}
	const said = NOT_FOUND.find(one => one.test.test(output));
	return said ? said.because : undefined;
}

/**
 * Something only a runner that actually ran prints: a count, a plan line, or a verdict.
 *
 * Every runner this feature has met has one of these. `node --test` writes `# fail 1`, mocha
 * `1 failing`, jest and vitest `Tests: 1 failed`, TAP `not ok 1`, Go `--- FAIL`, Cargo
 * `test result: FAILED`, pytest `=== 1 failed ===`.
 */
const RAN = /(?:^|\n)[^\n]{0,40}(?:\d+\s+(?:passing|failing|pending|tests?\b)|#\s*(?:pass|fail|tests)\s+\d+|(?:not )?ok\s+\d+|Tests:\s+\d+|Test Suites:|test result:|-{3}\s*(?:FAIL|PASS)|={2,}[^\n]*\d+\s+(?:failed|passed)|\d+\s+(?:failed|passed|error)s?\b)/i;



// ---------------------------------------------------------------------------------------------
// The ledger
// ---------------------------------------------------------------------------------------------

/**
 * How many rounds of failing tests before the model is told to stop.
 *
 * Three, the same number and for the same reason as `MOST_PROBLEM_ROUNDS`: it is what Cursor asks
 * its own agent for in a sentence, and a sentence in a prompt is ignored often enough that the
 * unbounded fix loop is among the most-reported things such agents do. Counted here, it is not a
 * request. What is counted is **rounds, not runs**: a run that follows no change of its own is the
 * model looking again, and spending a round on it leaves two for the actual work.
 */
export const MOST_TEST_ROUNDS = 3;

/** What the loop should do where the model has stopped calling tools. */
export type NextStep = 'end' | 'resolve' | 'nudge' | 'run';

/** How a run ended, as the loop knows it. */
export type Ending = 'answered' | 'gaveUp' | 'cut' | 'stopped';

/** What one classified run turned out to be. */
export type RunKind = 'passed' | 'failed' | 'notRun' | 'timedOut' | 'other';

/**
 * Everything one answer has done to its tests, kept in one place.
 *
 * The loop reads this and does what it says; nothing here knows about a transcript, a step or the
 * editor, which is what makes the whole of the decision testable a case at a time.
 */
export class TestLedger {

	private command?: TestCommand;
	/** Set once the command is known to be nothing, with the reason the answer line will give. */
	private none?: string;
	/** Whether that `none` was "nobody said" rather than "there are no tests here". */
	private unknownCommand = false;
	/** Files changed that a test would be written for, in order, each once. */
	private readonly touched: string[] = [];
	/** Test files this answer created, which are its own work and not a weakened test. */
	private readonly born = new Set<string>();
	private wroteTest = false;
	/** A change the tests have not been run against yet. */
	private pending = false;
	/** Whether anything worth running the tests over was ever written. A README is not. */
	private triggered = false;
	private rounds = 0;
	private runs = 0;
	private red = false;
	/** Any failing test run at all, including a narrower one the model chose. */
	private sawRed = false;
	private nudged = false;
	private blocked?: { readonly state: TestsState; readonly because: string };
	/**
	 * The last command run that looked like tests and could not be matched, because nothing knew
	 * the project's command yet.
	 *
	 * Kept for one reason: where the command is only settled by asking somebody at the end of the
	 * run, a model that ran the tests itself five steps earlier would otherwise have its run thrown
	 * away and the suite run a second time for nothing. Measured in a real window: `npm test` by the
	 * model, then the question, then `npm test` again. Dropped the moment anything is written, since
	 * a run from before a change says nothing about what is on disk now.
	 */
	private unmatched?: { readonly line: string; readonly cwd?: string; readonly ran: CommandRan; readonly output: string };
	private readonly changed = new Map<string, TestChange>();

	constructor(private readonly writeTests: boolean, known?: TestCommand) {
		this.command = known;
	}

	/** The command, once anybody knows it. */
	get running(): TestCommand | undefined {
		return this.command;
	}

	/** How many rounds of changes have left the tests red. */
	get redRounds(): number {
		return this.rounds;
	}

	/** Told the command after the person was asked. */
	found(command: TestCommand): void {
		this.command = command;
		this.none = undefined;
		this.unknownCommand = false;
		// A run the model made before anybody knew what the command was may have been this one.
		const earlier = this.unmatched;
		this.unmatched = undefined;
		if (earlier && sameRun({ line: earlier.line, cwd: earlier.cwd }, command)) {
			this.afterRun(earlier.line, earlier.cwd, earlier.ran, earlier.output, false);
		}
	}

	/** Told there is nothing to run, and why - and whether a test is still worth asking for. */
	nothingToRun(because: string, unknown = false): void {
		this.none = because;
		this.unknownCommand = unknown;
	}

	/**
	 * A file the run wrote.
	 *
	 * `created` matters twice: a test that did not exist before this answer is the answer's own
	 * work - flagging it would mean `/test` warning about the tests it was asked to write - and a
	 * new source file is what the nudge is most often about.
	 */
	afterWrite(path: string, created: boolean, search?: string, replace?: string): void {
		const kind = testKindOf(path);
		if (kind === 'none') {
			if (needsTest(path) && !this.touched.includes(path)) {
				this.touched.push(path);
			}
		} else {
			this.wroteTest = true;
			if (created) {
				this.born.add(path);
			}
		}
		if (triggersTests(path)) {
			this.pending = true;
			this.triggered = true;
			// Whatever was run before this change says nothing about what is on disk now.
			this.unmatched = undefined;
		}
		if (kind === 'none' || created || this.born.has(path) || !this.sawRed) {
			return;
		}
		// A test changed while the tests were failing. Which is not wrong by itself - a test can be
		// the thing that is wrong - and is the one change in this loop nobody should have to find.
		const how = changeToTest(kind, search, replace);
		const before = this.changed.get(path);
		if (!before || weight(how) > weight(before)) {
			this.changed.set(path, how);
		}
	}

	/**
	 * A command that ran, whoever asked for it.
	 *
	 * Returns what it was, so the loop can say the right thing in the trail and decide whether to
	 * go round again. A run of something else is still read, because a model that runs one test
	 * file and sees it fail is in the fix loop as surely as one that ran the whole suite.
	 */
	afterRun(line: string, cwd: string | undefined, ran: CommandRan | undefined, output: string, byHarness: boolean): RunKind {
		const mine = byHarness || (this.command !== undefined && sameRun({ line, cwd }, this.command));
		if (!mine) {
			if (looksLikeTests(line) && ran && !ran.cancelled && !ran.timedOut && ran.code !== 0 && !couldNotRun(ran.code, output)) {
				this.sawRed = true;
			}
			// Held in case this turns out to have been the project's own command all along.
			if (this.command === undefined && looksLikeTests(line) && ran && !ran.cancelled) {
				this.unmatched = { line, ...(cwd ? { cwd } : {}), ran, output };
			}
			return 'other';
		}
		if (!ran || ran.cancelled) {
			return 'notRun';
		}
		if (ran.timedOut) {
			this.blocked = { state: 'timedOut', because: 'the tests did not finish in time' };
			return 'timedOut';
		}
		const why = couldNotRun(ran.code, output);
		if (why) {
			this.blocked = { state: 'notRun', because: why };
			return 'notRun';
		}
		this.runs++;
		if (ran.code === 0) {
			this.red = false;
			this.rounds = 0;
			this.pending = false;
			this.blocked = undefined;
			return 'passed';
		}
		this.red = true;
		this.sawRed = true;
		this.blocked = undefined;
		if (this.pending) {
			this.rounds++;
		}
		this.pending = false;
		return 'failed';
	}

	/** Whether the model has been sent back once already for a test of its own change. */
	get asked(): boolean {
		return this.nudged;
	}

	/** The files the nudge is about, or nothing where there is nothing to ask for. */
	nudgeAbout(): readonly string[] {
		if (!this.writeTests || this.nudged || this.wroteTest) {
			return [];
		}
		// Asked even where nothing can run the suite, as long as the reason is that nobody said how:
		// a test written next to a change is worth having whether or not this editor can run it. Not
		// asked where somebody said the project has no tests, which is an answer, not a gap.
		if (this.none !== undefined && !this.unknownCommand) {
			return [];
		}
		return [...this.touched];
	}

	/** Said out loud, so it is asked once and once only. */
	nudgeSent(): void {
		this.nudged = true;
	}

	/** Whether this many red rounds means stopping rather than going round again. */
	get spent(): boolean {
		return this.rounds >= MOST_TEST_ROUNDS;
	}

	/** What the loop does now that the model has written prose with no tool call in it. */
	atEnd(): NextStep {
		const wanted = this.nudgeAbout().length > 0;
		// A test beside the change is worth asking for whether or not anything still has to be run:
		// measured on `qwen2.5-coder:7b`, the model ran `npm test` itself in every single run, which
		// left nothing pending - and the question about a missing test was never once asked.
		if (!this.pending) {
			return wanted ? 'nudge' : 'end';
		}
		// Worked out before the nudge, because what is worth asking for depends on the answer: a
		// project somebody said has no tests is not asked for one.
		if (!this.command && this.none === undefined) {
			return 'resolve';
		}
		if (wanted) {
			return 'nudge';
		}
		return this.command ? 'run' : 'end';
	}

	/** How a test this answer changed was changed, for the note the model is handed. */
	flagFor(path: string): TestChange | undefined {
		return this.changed.get(path);
	}

	/** What to say about the tests on this answer, or nothing where there is nothing to say. */
	verdict(ending: Ending): TestsVerdict | undefined {
		const changedTests = [...this.changed].map(([path, how]) => ({ path, how }));
		// An answer that changed nothing the tests could be about - a README, or nothing at all -
		// says nothing about tests. A line saying they were not run would be true of every question
		// ever asked and would teach people to stop reading the line.
		if (!this.triggered && this.runs === 0 && !changedTests.length) {
			return undefined;
		}
		const about = {
			runs: this.runs,
			changedTests,
			...(this.command ? { command: this.command.line, from: this.command.from } : {}),
		};
		if (ending === 'stopped') {
			return { state: 'unverified', because: 'you stopped the answer', ...about };
		}
		if (this.blocked) {
			return { state: this.blocked.state, because: this.blocked.because, ...about };
		}
		if (this.none !== undefined) {
			return { state: 'notRun', because: this.none, ...about };
		}
		if (ending === 'gaveUp') {
			return { state: 'gaveUp', ...about };
		}
		if (this.pending || (this.runs === 0 && this.triggered)) {
			// Red, and then changed again without being run: "not run after the last change" is true
			// and is not the thing somebody scanning the answer needs to know. The failure wins, and
			// says what is missing rather than hiding behind it.
			if (this.red) {
				return { state: 'failed', because: 'the last change has not been run against them', ...about };
			}
			return {
				state: 'unverified',
				...(ending === 'cut' ? { because: 'the run ended before they could be run' } : {}),
				...about,
			};
		}
		if (this.runs === 0) {
			return undefined;
		}
		return { state: this.red ? 'failed' : 'passed', ...about };
	}
}

/** Which of the flags is the one worth showing where a test was changed twice. */
function weight(how: TestChange): number {
	return how === 'switched off' ? 3 : how === 'fewer checks' ? 2 : how === 'setup' ? 0 : 1;
}

/** A test switched off, whatever the language calls it. */
const SWITCHED_OFF = /\.(skip|only|todo)\b|\bx(it|test|describe)\s*\(|@pytest\.mark\.(skip|xfail)|@unittest\.skip|\bt\.Skip\(|#\[ignore\]|@Disabled|\bpending\s*\(|\.pend\b/;

/** What a search-and-replace did to a test, as far as its two halves can say. */
function changeToTest(kind: TestKind, search?: string, replace?: string): TestChange {
	if (kind === 'setup') {
		return 'setup';
	}
	if (replace !== undefined && SWITCHED_OFF.test(replace) && !(search !== undefined && SWITCHED_OFF.test(search))) {
		return 'switched off';
	}
	if (search !== undefined && replace !== undefined && checksIn(replace) < checksIn(search)) {
		return 'fewer checks';
	}
	return 'changed';
}

/** How many things a piece of a test file checks. Crude on purpose: it is only ever compared. */
function checksIn(text: string): number {
	return (text.match(/\b(?:expect|assert|assert_\w+|should|toBe|toEqual|require\.\w+|Assert\.\w+)\s*[(.]/g) ?? []).length;
}

// ---------------------------------------------------------------------------------------------
// What the model is told, and what the reader is shown
// ---------------------------------------------------------------------------------------------

/**
 * What the model is handed with a failing test run.
 *
 * The same shape as `problemNote`, and `edit_file` is named for the same measured reason: told only
 * to fix something, a small model explains the fix and writes the corrected code into its answer,
 * where it changes nothing. The other three sentences are this feature's own failure modes: a model
 * that makes the suite green by weakening the test, and a model that adopts every failure the
 * repository already had as its own job.
 */
export function testsNote(round: number): string {
	if (round >= MOST_TEST_ROUNDS) {
		return `That is ${round} rounds of changes that have left the tests failing. Stop changing files. Say which tests fail, what you tried, and what you would need to fix them.`;
	}
	return [
		'These are the project\'s own tests, run after your changes, and they failed.',
		'Fix the code with edit_file — code written in your answer changes no file; read the file again first if you are not sure what is in it now.',
		'Fix the code, not the tests: change a test only if the test itself is wrong, and then say which test and why.',
		'If a failure has nothing to do with what you changed, leave it alone and say so.',
		'The tests are run again when you finish, so say what you changed since your last message.',
	].join(' ');
}

/** The preface on a run the editor made rather than the model. */
export function harnessResult(command: TestCommand, body: string): string {
	const where = command.cwd ? ` in ${command.cwd}` : '';
	const named = command.from === 'settings' ? 'from your settings' : command.from === 'you' ? 'the one you gave' : `named in ${command.from}`;
	return `The editor ran this project's tests after your changes (\`${command.line}\`${where}, ${named}).\n\n${body}`;
}

/** The one message that asks for a test beside the change, written as what it is: the editor's. */
export function nudgeMessage(paths: readonly string[]): string {
	const named = paths.slice(0, 3).join(', ');
	const more = paths.length > 3 ? `, and ${paths.length - 3} more` : '';
	return [
		`The editor is asking before it runs the tests: you changed ${named}${more} and no test.`,
		'Add or extend a test that covers what you changed — where this project keeps its tests, in the style the tests there already use — with edit_file or write_file.',
		'A test that would have passed before your change proves nothing; test the behaviour you changed.',
		'If the change genuinely needs no test — a comment, a rename, configuration — say so in one sentence and finish.',
	].join(' ');
}

/** What the model is told where it changed a test while the tests were failing. */
export function changedTestNote(how: TestChange): string {
	if (how === 'switched off') {
		return 'That change switches a test off while the tests are failing. If the test is wrong, say why in your answer; if it is not, put it back and fix the code instead.';
	}
	if (how === 'fewer checks') {
		return 'That change leaves the test checking less than it did while the tests are failing. If the old check was wrong, say why in your answer; if it was not, put it back and fix the code instead.';
	}
	return 'That was a test, changed while the tests are failing. Say in your answer which test you changed and why the test was wrong rather than the code.';
}

/**
 * What the trail row for a change to a test says, added to the row the change already had.
 *
 * The same shape as the errors a change left (` — left 2 errors`), and in the row rather than only
 * in the answer because the row is where somebody watching the run is looking.
 */
export function changedTestLabel(how: TestChange): string {
	switch (how) {
		case 'switched off': return 'a test switched off while the tests are failing';
		case 'fewer checks': return 'a test left checking less while the tests are failing';
		case 'setup': return 'test setup, changed while the tests are failing';
		default: return 'a test, changed while the tests are failing';
	}
}

/** The words the trail row uses while the tests run and once they have. */
export function testsLabel(command: TestCommand, kind: RunKind, code?: number | null): string {
	const line = `\`${command.line}\``;
	switch (kind) {
		case 'passed': return `Tests passed — ${line}`;
		case 'failed': return `Tests failed — ${line} exited ${code ?? 1}`;
		case 'timedOut': return `Tests did not finish — ${line}`;
		default: return `Tests did not run — ${line}`;
	}
}

/** The row's label while it is still running. */
export const TESTS_RUNNING = 'Running the project\'s tests';

/** The row's label while somebody is being asked how the tests are run. */
export const TESTS_ASKING = 'Waiting for you to say how this project runs its tests';

/** The row for the one message that asks for a test of the change. */
export const TESTS_NUDGED = 'Asked for a test of the change';

/**
 * How the line is drawn, which is all the panel is told about it.
 *
 * A tone and not a state, on the rule the rest of this panel keeps: what "unverified" *means* is
 * decided here, and the webview is told to draw a warning. `StepRow.mark` is the same idea.
 */
export type TestsTone = 'good' | 'bad' | 'unproven';

export interface TestsLine {
	readonly tone: TestsTone;
	readonly text: string;
	/** A second line, about what was done to the tests rather than about what they said. */
	readonly warning?: string;
}

/** Passing is good, failing is bad, and everything else is a change nobody has checked. */
function toneOf(state: TestsState): TestsTone {
	return state === 'passed' ? 'good' : state === 'failed' || state === 'gaveUp' ? 'bad' : 'unproven';
}

/**
 * What the line under the answer says.
 *
 * On the answer rather than only in the trail, on the same rule as a command's own note: the trail
 * can be switched off, and an answer that says "fixed it" with the tests still red is the exact
 * thing this feature exists to stop somebody believing. `warning` is a second line and not a longer
 * first one, because it is about a different thing: not whether the tests pass, but what was done
 * to them on the way.
 */
export function describeTests(verdict: TestsVerdict): TestsLine {
	const command = verdict.command ? ` · \`${verdict.command}\`` : '';
	const again = verdict.runs > 1 ? ` after ${verdict.runs} runs` : '';
	const text = (() => {
		switch (verdict.state) {
			case 'passed': return `Tests passed${again}${command}`;
			case 'failed': return `Tests still failing${verdict.because ? ` — ${verdict.because}` : ''}${command}`;
			case 'gaveUp': return `Tests failed ${MOST_TEST_ROUNDS} rounds in a row — stopped${command}`;
			case 'timedOut': return `Tests did not finish${command}`;
			case 'notRun': return `Tests not run${verdict.because ? `: ${verdict.because}` : ''}${command}`;
			case 'unverified': return `Tests not run after the last change${verdict.because ? `: ${verdict.because}` : ''}${command}`;
		}
	})();
	if (!verdict.changedTests.length) {
		return { tone: toneOf(verdict.state), text };
	}
	const said = verdict.changedTests.map(one => (one.how === 'changed' ? one.path : `${one.path} (${one.how})`)).join(', ');
	return { tone: toneOf(verdict.state), text, warning: `Changed a test while the tests were failing: ${said}` };
}

/** The line the prompt carries where the command is known before the run starts. */
export function testsPrompt(command: TestCommand): string {
	const where = command.cwd ? ` (in ${command.cwd})` : '';
	return `This project's tests are run with \`${command.line}\`${where}. When you finish, the editor runs them itself and hands you the result if they fail.`;
}
