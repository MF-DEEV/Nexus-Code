/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What the editor already knows is wrong, in the words the model reads and the words the reader
// reads. No part of this file touches the editor: it is handed problems and hands back sentences,
// which is what lets every rule in it be pinned by a test rather than by a run.
//
// The whole point is that this costs nothing. A red underline has already been paid for - the
// language server drew it while somebody was typing - so an agent that reads it learns whether its
// edit compiles without starting a process, and learns it in the time a keystroke takes rather
// than the time `npm test` takes. An agent that can only run the build is blind between builds,
// which for a local model placing about three in five edits first time is most of the run.
//
// Two decisions here are the difference between this helping and this hurting.
//
// **Only what the change caused.** A workspace has problems in it that have nothing to do with the
// task, and a model handed all of them goes and fixes somebody else's file. So a change is judged
// against a snapshot taken immediately before it: what is reported is the difference. Cline's
// `getNewDiagnostics` does the same thing and compares whole diagnostics, ranges included - which
// means an edit that adds one line at the top of a file re-reports every problem below it as new,
// because they all moved. Here the comparison deliberately ignores where a problem sits and counts
// how many of each kind there are, so a problem that only slid down the file is not news.
//
// **A count, not just a message.** `Cannot find name 'x'` with the line it happened on is a fact;
// the line itself, with its neighbours, is something to act on. That is Aider's finding about
// showing lint errors with their code context, and it is nearly free here because the document is
// already open - the language server could not have produced the problem otherwise.

/** The four the editor draws, in the order they matter. */
export type Severity = 'error' | 'warning' | 'info' | 'hint';

const RANK: Record<Severity, number> = { error: 0, warning: 1, info: 2, hint: 3 };

/** Where a severity sorts: errors first, hints last. */
export function severityRank(severity: Severity): number {
	return RANK[severity];
}

/** The lines around a problem, so the model reads the code rather than only the complaint. */
export interface ProblemContext {
	/** The line the first of `lines` is, counting from 1. */
	readonly from: number;
	readonly lines: readonly string[];
}

export interface Problem {
	/** Relative to the workspace root, with forward slashes, as every other path here is. */
	readonly path: string;
	/** Counting from 1, as the editor shows it and as `read_file` numbers them. */
	readonly line: number;
	readonly severity: Severity;
	readonly message: string;
	/** `ts`, `eslint`, whatever drew it. Absent for a server that does not say. */
	readonly source?: string;
	/** The rule or error number, where there is one. */
	readonly code?: string;
	readonly context?: ProblemContext;
}

/**
 * What one problem *is*, for the sake of telling a new one from one that was already there.
 *
 * Everything except where it sits. A problem that moved because lines were inserted above it is
 * the same problem, and reporting it as new is how a model is sent to fix code it never touched.
 * Two genuinely different problems that share a file, a severity, a source, a code and a message
 * are indistinguishable by anything a language server tells us, so they are counted rather than
 * matched - which is what the caller below does.
 *
 * Joined on a nought byte rather than anything anybody would type, because every field here is
 * free text a server wrote: a message with a space in it and any printable separator can be made
 * to key the same as a different problem.
 */
function kindOf(problem: Problem): string {
	return [problem.path, problem.severity, problem.source ?? '', problem.code ?? '', problem.message].join('\0');
}

/**
 * The problems in `after` that were not in `before`.
 *
 * Counted per kind: where a kind appears three times after and twice before, exactly one is new,
 * and the one reported is one whose line was not already taken - so the reported line is a line
 * that really is newly wrong wherever that can be worked out at all.
 */
export function newProblems(before: readonly Problem[], after: readonly Problem[]): Problem[] {
	const was = new Map<string, number[]>();
	for (const problem of before) {
		const kind = kindOf(problem);
		const lines = was.get(kind);
		if (lines) {
			lines.push(problem.line);
		} else {
			was.set(kind, [problem.line]);
		}
	}
	const byKind = new Map<string, Problem[]>();
	for (const problem of after) {
		const kind = kindOf(problem);
		const kept = byKind.get(kind);
		if (kept) {
			kept.push(problem);
		} else {
			byKind.set(kind, [problem]);
		}
	}
	const fresh: Problem[] = [];
	for (const [kind, problems] of byKind) {
		const lines = [...(was.get(kind) ?? [])];
		const howMany = problems.length - lines.length;
		if (howMany <= 0) {
			continue;
		}
		// The ones sitting where one already sat are the least likely to be the new one, so they
		// are matched off first and whatever is left over is what gets reported.
		const left: Problem[] = [];
		for (const problem of problems) {
			const at = lines.indexOf(problem.line);
			if (at >= 0) {
				lines.splice(at, 1);
			} else {
				left.push(problem);
			}
		}
		fresh.push(...left.slice(0, howMany));
	}
	return sortProblems(fresh);
}

/** Errors first, then by file, then down the file. The first thing in the list is the thing to fix. */
export function sortProblems(problems: readonly Problem[]): Problem[] {
	return [...problems].sort((left, right) =>
		RANK[left.severity] - RANK[right.severity]
		|| left.path.localeCompare(right.path)
		|| left.line - right.line
		|| left.message.localeCompare(right.message));
}

export function onlyErrors(problems: readonly Problem[]): Problem[] {
	return problems.filter(one => one.severity === 'error');
}

/** How many problems one report may name before it says how many it left out. */
export const MOST_PROBLEMS = 20;

/**
 * The report the model reads.
 *
 * Grouped by file and led by the count, because a model that is told "3 errors" and shown two of
 * them knows something is missing, where a model shown two of them believes there were two.
 *
 * A problem on a line with nothing on it still gets a row. That sounds too obvious to write down;
 * it is the shape of a live bug in Copilot's own `get_errors`, which drops a diagnostic whose line
 * is blank, so a missing closing brace reported at the blank line after it is invisible to the
 * agent that most needs to see it.
 */
export function describeProblems(problems: readonly Problem[], most: number = MOST_PROBLEMS): string {
	if (problems.length === 0) {
		return '';
	}
	const sorted = sortProblems(problems);
	const shown = sorted.slice(0, Math.max(1, most));
	const lines: string[] = [countOf(sorted) + ':'];
	// Gathered by file rather than printed in the sorted order. The sort puts errors first, so a
	// file holding one error and one warning has another file's rows in between and gets its name
	// printed twice - which reads as two files with the same name.
	for (const path of [...new Set(shown.map(one => one.path))]) {
		lines.push('', path);
		for (const problem of shown.filter(one => one.path === path)) {
			lines.push(`- ${problem.severity} ${where(problem)}line ${problem.line}: ${problem.message}`);
			lines.push(...quoted(problem));
		}
	}
	if (sorted.length > shown.length) {
		lines.push('', `… and ${sorted.length - shown.length} more not listed here.`);
	}
	return lines.join('\n');
}

/**
 * The problems worth handing over when somebody asks about the problems: errors and warnings, the
 * thing to fix first at the top. Notes and hints are what a spelling checker and a style server
 * scatter over every file, and a report led by forty of them buries the one error it was asked for.
 */
export function worthRaising(problems: readonly Problem[]): Problem[] {
	return sortProblems(problems.filter(one => one.severity === 'error' || one.severity === 'warning'));
}

/** What `@problems` hands over when the editor is showing nothing - which is not "nothing is wrong". */
export const NO_PROBLEMS_SHOWN = 'The editor shows no errors or warnings in any file it has looked at. It only looks at files that have been opened, so a file nobody has opened may still have some.';

/**
 * The report, fitted to a number of characters rather than a number of problems.
 *
 * What `@problems` sends travels as one part of the message's context, and the assembler drops a
 * part **whole** when it will not fit - so a report that overran its share by a line would reach
 * the model as nothing at all, and the trail would say "did not fit" about the one thing the reader
 * asked for. Fewer problems first, the quoted lines next, and the count always stays, because it is
 * the count that tells the model there was more than it was shown.
 */
export function describeProblemsWithin(problems: readonly Problem[], budget: number): string {
	const serious = worthRaising(problems);
	if (serious.length === 0) {
		return NO_PROBLEMS_SHOWN.length <= budget ? NO_PROBLEMS_SHOWN : NO_PROBLEMS_SHOWN.slice(0, Math.max(0, budget));
	}
	const bare = serious.map(({ context: _context, ...rest }) => rest);
	for (const list of [serious, bare]) {
		for (let most = Math.min(MOST_PROBLEMS, list.length); most >= 1; most--) {
			const text = describeProblems(list, most);
			if (text.length <= budget) {
				return text;
			}
		}
	}
	const count = `${countOf(serious)}, none of which fit here.`;
	return count.slice(0, Math.max(0, budget));
}

function where(problem: Problem): string {
	const named = [problem.source, problem.code].filter(one => one).join(' ');
	return named ? `(${named}) at ` : 'at ';
}

/**
 * The code the complaint is about, with the offending line marked.
 *
 * A tab is left as a tab: the model is about to quote these lines back in an `edit_file` search,
 * and a search whose indentation was helpfully turned into spaces is a search that misses.
 */
function quoted(problem: Problem): string[] {
	if (!problem.context || problem.context.lines.length === 0) {
		return [];
	}
	const last = problem.context.from + problem.context.lines.length - 1;
	const width = String(last).length;
	return problem.context.lines.map((text, at) => {
		const line = problem.context!.from + at;
		const mark = line === problem.line ? '>' : ' ';
		return `  ${mark} ${String(line).padStart(width)} | ${text}`;
	});
}

/** "2 errors", "1 error and 3 warnings" — what the trail row says, and what leads the report. */
const NAMED: Record<Severity, readonly [string, string]> = {
	error: ['error', 'errors'],
	warning: ['warning', 'warnings'],
	// Not "infos". The editor calls this severity `Information`, and there is no plural of "info"
	// anybody writes down.
	info: ['note', 'notes'],
	hint: ['hint', 'hints'],
};

/** What one problem of this severity is called: `error`, `warning`, `note`, `hint`. */
export function severityWord(severity: Severity): string {
	return NAMED[severity][0];
}

export function countOf(problems: readonly Problem[]): string {
	const counts = (['error', 'warning', 'info', 'hint'] as const)
		.map(severity => ({ severity, howMany: problems.filter(one => one.severity === severity).length }))
		.filter(one => one.howMany > 0)
		.map(one => `${one.howMany} ${NAMED[one.severity][one.howMany === 1 ? 0 : 1]}`);
	if (counts.length === 0) {
		return 'no problems';
	}
	if (counts.length === 1) {
		return counts[0];
	}
	return `${counts.slice(0, -1).join(', ')} and ${counts[counts.length - 1]}`;
}

/** Lines either side of the offending one, so the model sees the code and not only the complaint. */
export const CONTEXT_LINES = 1;

/**
 * A message is one line by the time the model reads it.
 *
 * TypeScript writes several: a mismatched object type arrives as a paragraph with its reasons
 * indented under it. Left as it is, the newlines break the one-problem-per-row shape of the report
 * and, worse, make two reports of the same problem differ by whitespace - which is enough for the
 * before-and-after comparison to call an old problem a new one.
 */
export function oneLine(message: string): string {
	return message.replace(/\s*\r?\n\s*/g, ' ').trim();
}

/** `2304`, `no-unused-vars`, or nothing. A server may write it as a string, a number or an object. */
export function codeOf(code: string | number | { readonly value: string | number } | null | undefined): string | undefined {
	if (typeof code === 'string' || typeof code === 'number') {
		return String(code) || undefined;
	}
	return code && typeof code.value !== 'undefined' ? String(code.value) || undefined : undefined;
}

/**
 * The editor's four severities, by the numbers it uses for them.
 *
 * Anything else becomes a note rather than nothing. An unknown severity that reads as `undefined`
 * sorts by `NaN`, is dropped by `onlyErrors`, counts as nothing in the tally and still prints a
 * row - present in the list and absent from the count, which is a worse answer than calling it a
 * note.
 */
export function severityOf(severity: number): Severity {
	return (['error', 'warning', 'info', 'hint'] as const)[severity] ?? 'info';
}

/**
 * Which lines to quote around a problem, or nothing where there is nothing to quote.
 *
 * A line past the end of the file is not a mistake anybody can rule out: a server reports on the
 * file it was last shown, and by the time this is asked the buffer may be shorter. Quoting nothing
 * is right there - the problem itself is still reported, which is the part that matters.
 */
export function contextRange(line: number, lineCount: number, around: number = CONTEXT_LINES): { readonly from: number; readonly to: number } | undefined {
	if (lineCount < 1 || line < 1 || line > lineCount) {
		return undefined;
	}
	return { from: Math.max(1, line - around), to: Math.min(lineCount, line + around) };
}

/** How much of one line is worth quoting. A minified file is one line and megabytes of it. */
export const MOST_LINE_CHARS = 200;

/**
 * One quoted line. Trailing whitespace goes and a very long line is cut, but a **tab stays a tab**:
 * the model is about to quote these lines back in an `edit_file` search, and a search whose
 * indentation was helpfully turned into spaces is a search that misses.
 */
export function tidyLine(text: string): string {
	return text.replace(/\s+$/, '').slice(0, MOST_LINE_CHARS);
}

/**
 * What a check says when it found nothing, which is two different sentences.
 *
 * A named file was opened and waited for, so nothing found means nothing wrong. The workspace was
 * not: a language server only looks at files something has opened, so an empty answer there is
 * mostly a statement about what has been looked at. Both of them say what they are **not**,
 * because a model that reads "no problems" as "it works" is the confident wrong answer the rest of
 * this design is arranged around.
 */
export function nothingFound(path: string | undefined): string {
	return path
		? `The editor reports no problems in ${path}. That means it sees no syntax or type error there; it does not mean the tests pass.`
		: 'The editor reports no problems in any file it has looked at. It only looks at files that have been opened, so name a file to have that one checked.';
}

/** What a check says when it could not look at all — never the same sentence as finding nothing. */
export function couldNotLook(path: string): string {
	return `The editor could not look at ${path}, so there is nothing to report about it either way. It may be binary, too large, or gone.`;
}

/**
 * How many changes in a row may leave errors behind before the model is told to stop editing.
 *
 * Three, and the number is not arbitrary: three is what Cursor tells its own agent in as many
 * words ("do not loop more than 3 times on fixing linter errors"), and the reason to write it here
 * rather than in a prompt is that Cursor's is a request and gets ignored - an unbounded loop of
 * linter fixes is among the most-reported things its agent does. A sentence appended to a real
 * result, counted by the loop rather than by the model, is a different kind of instruction.
 */
export const MOST_PROBLEM_ROUNDS = 3;

/**
 * What the model is told alongside a change that left new problems.
 *
 * Not a refusal - the change is applied and the model may well be one edit from right. What it is
 * is the difference between "there are errors" and "you have now done this three times", which is
 * the only thing that reliably gets a small model to stop and say what it cannot do.
 */
export function problemNote(round: number): string {
	if (round >= MOST_PROBLEM_ROUNDS) {
		return `That is ${round} changes in a row that have left errors behind. Stop editing. Say what is broken, what you tried, and what you would need to fix it.`;
	}
	// "with edit_file" is not padding. Measured against `qwen2.5-coder:7b`, told only to fix them,
	// it read the errors correctly, explained both of them correctly, and then wrote the corrected
	// file as a fenced code block in its answer - where it changed nothing at all and the run ended
	// with the file still broken. A mode that only writes through a tool has to say so.
	return 'These are the editor\'s own errors for the code as it now stands. Fix them with edit_file before you go on to anything else — code written in your answer changes no file. Read the file again first if you are not sure what is in it now.';
}
