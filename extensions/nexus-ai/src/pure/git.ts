/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The reader's own changes, as a model is shown them: the commit message in the Source Control box,
// `@git` in the composer, a review of what is about to be committed and the description of a branch.
//
// What git is asked is written down here as argument lists, never as a shell line, exactly as the
// background tasks' `gitPlan` is - and for the same reason every diff here names its own flags. The
// git extension's `Repository.diff()` is a bare `git diff`, which runs under whatever the reader's
// config says: `diff.external` hands the diff to another program, `color.diff=always` puts escapes
// in it, `diff.mnemonicPrefix` changes the `a/` and `b/` the parser reads. None of that is what a
// person set up for a model to read, so `--no-ext-diff`, `--no-color` and both prefixes are given.
//
// A diff is the one thing in the context that is routinely a hundred times larger than its share -
// a lockfile regenerated beside a three-line fix - and the assembler drops a part whole when it
// does not fit. So a diff is fitted before it gets there, and fitted the way `describeProblemsWithin`
// fits a report: whole where it can be, then file by file with the generated ones last, and the
// count of what changed survives every cut, because it is what tells the model there was more.

import { splitReasoning } from './reasoning';

/** What happened to one file. */
export type FileStatus = 'added' | 'deleted' | 'renamed' | 'copied' | 'modified';

/** One file's part of a diff, split where a reader of it would split it. */
export interface FilePatch {
	/** Where the file is now; where it was, for a file that was deleted. */
	readonly path: string;
	/** Where it was before a rename or a copy. */
	readonly oldPath?: string;
	readonly status: FileStatus;
	/** A binary file has no lines to show, only a name. */
	readonly binary: boolean;
	/** Why a new file is named and not shown, where it is: too large, past the ones read, a folder. */
	readonly unread?: string;
	/** Counted and not read, because the whole diff it was part of could not be read. */
	readonly counted?: boolean;
	/**
	 * Whether a tool wrote it, decided on the path inside its own repository: with several, every path
	 * is put under its repository's folder, and a repository called `vendor` is not all generated.
	 */
	readonly generated?: boolean;
	readonly added: number;
	readonly removed: number;
	/** Everything before the first hunk: `diff --git`, the mode and rename lines, `---` and `+++`. */
	readonly header: string;
	/** Each hunk from its `@@` line to the line before the next one, whole. */
	readonly hunks: readonly string[];
}

/**
 * Before every diff: paths as they are written rather than as octal escapes, so a name with an accent
 * in it is what the model reads and quotes, not its bytes in octal. Given before the subcommand,
 * which is where `-c` has to go.
 */
const PATHS_AS_WRITTEN: readonly string[] = ['-c', 'core.quotepath=off'];

/**
 * What every diff is asked with, whatever the reader's config says. See the top of this file. Two
 * more than the ones proven first, each proven the same way: `--no-textconv`, because a `.gitattributes`
 * driver whose program is not installed made git exit with "unable to read files to diff" - and one
 * that is installed runs a program and can put what it decrypts in the prompt; `--submodule=short`,
 * because under `diff.submodule=log` a bumped submodule is a `Submodule sm a..b:` block with no
 * `diff --git` line, and a commit that only moved one read as nothing to commit.
 */
const DIFF_FLAGS: readonly string[] = ['--no-color', '--no-ext-diff', '--no-textconv', '--submodule=short', '-M', '--src-prefix=a/', '--dst-prefix=b/'];

/** What is staged: the commit that would be made now. */
export function stagedDiff(): string[] {
	return [...PATHS_AS_WRITTEN, 'diff', ...DIFF_FLAGS, '--cached'];
}

/** Every tracked file as it is on disk against `base`, staged or not. Files git does not track are not in it. */
export function diffFrom(base: string): string[] {
	return [...PATHS_AS_WRITTEN, 'diff', ...DIFF_FLAGS, base];
}

/** What changed between two commits. */
export function diffBetween(from: string, to: string): string[] {
	return [...PATHS_AS_WRITTEN, 'diff', ...DIFF_FLAGS, from, to];
}

/**
 * The same diff counted rather than shown, for a diff too large to read at all. `-z`, because a path
 * with a newline in it is legal, and `parseNumstat` in `gitPlan` already reads the form this prints
 * without renames.
 */
export function countedDiff(argv: readonly string[]): string[] {
	const at = argv.indexOf('diff');
	// Counting runs the same drivers showing does, so the two that can fail or run a program stay off.
	return [...argv.slice(0, at + 1), '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', ...argv.slice(at + 1).filter(one => !DIFF_FLAGS.includes(one))];
}

/** The remotes this repository knows, one name a line. */
export function remoteNames(): string[] {
	return ['remote'];
}

/** The last `most` messages on this branch, without the merges, each ended by a NUL. */
export function recentMessages(most: number): string[] {
	return ['log', '--no-merges', '-z', `-n${most}`, '--format=%B', 'HEAD'];
}

/** The messages of the commits in a range, oldest first, without the merges. */
export function messagesIn(range: string, most: number): string[] {
	return ['log', '--no-merges', '--reverse', '-z', `-n${most}`, '--format=%B', range];
}

export function mergeBase(a: string, b: string): string[] {
	return ['merge-base', a, b];
}

/** The id of a tree with nothing in it, which is what HEAD is compared as before the first commit. */
export function emptyTree(): string[] {
	return ['hash-object', '-t', 'tree', '--stdin'];
}

/** Which branch `origin/HEAD` points at: the branch the remote calls its default. */
export function remoteHead(remote: string): string[] {
	return ['symbolic-ref', '-q', '--short', `refs/remotes/${remote}/HEAD`];
}

export function branchNames(): string[] {
	return ['for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes'];
}

/**
 * A diff, split into files and each file into hunks.
 *
 * Read from the text rather than asked of git a second time, so the counts are the counts of what
 * the model is shown. The path comes from `+++`/`---` where there is one and from the rename lines or
 * the `diff --git` line where there is not - a binary file and a pure rename have no `+++`.
 */
export function splitPatch(text: string): FilePatch[] {
	const files: FilePatch[] = [];
	const lines = text.split('\n');
	if (lines.length > 0 && lines[lines.length - 1] === '') {
		lines.pop();
	}
	let at = 0;
	while (at < lines.length) {
		if (!lines[at].startsWith('diff --git ')) {
			at++;
			continue;
		}
		const start = at++;
		while (at < lines.length && !lines[at].startsWith('diff --git ')) {
			at++;
		}
		files.push(fileFrom(lines.slice(start, at)));
	}
	return files;
}

function fileFrom(lines: readonly string[]): FilePatch {
	const firstHunk = lines.findIndex(line => line.startsWith('@@'));
	const headerLines = firstHunk < 0 ? lines : lines.slice(0, firstHunk);
	const hunks: string[] = [];
	let added = 0;
	let removed = 0;
	if (firstHunk >= 0) {
		let current: string[] = [];
		for (const line of lines.slice(firstHunk)) {
			if (line.startsWith('@@') && current.length > 0) {
				hunks.push(current.join('\n'));
				current = [];
			}
			current.push(line);
			if (line.startsWith('+')) {
				added++;
			} else if (line.startsWith('-')) {
				removed++;
			}
		}
		hunks.push(current.join('\n'));
	}

	let status: FileStatus = 'modified';
	let binary = false;
	let from: string | undefined;
	let to: string | undefined;
	let renamedFrom: string | undefined;
	let renamedTo: string | undefined;
	for (const line of headerLines) {
		if (line.startsWith('new file mode')) {
			status = 'added';
		} else if (line.startsWith('deleted file mode')) {
			status = 'deleted';
		} else if (line.startsWith('rename from ')) {
			status = 'renamed';
			renamedFrom = unquote(line.slice('rename from '.length));
		} else if (line.startsWith('rename to ')) {
			renamedTo = unquote(line.slice('rename to '.length));
		} else if (line.startsWith('copy from ')) {
			status = 'copied';
			renamedFrom = unquote(line.slice('copy from '.length));
		} else if (line.startsWith('copy to ')) {
			renamedTo = unquote(line.slice('copy to '.length));
		} else if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
			binary = true;
		} else if (line.startsWith('--- ')) {
			from = sidePath(line.slice(4), 'a/');
		} else if (line.startsWith('+++ ')) {
			to = sidePath(line.slice(4), 'b/');
		}
	}
	const named = namesOf(headerLines[0].slice('diff --git '.length));
	const path = to ?? renamedTo ?? from ?? named.to;
	const oldPath = status === 'renamed' || status === 'copied' ? (renamedFrom ?? from ?? named.from) : undefined;
	return {
		path: status === 'deleted' ? (from ?? named.from) : path,
		...(oldPath && oldPath !== path ? { oldPath } : {}),
		status, binary, added, removed,
		header: headerLines.join('\n'),
		hunks,
	};
}

/** The path on one side of a `---`/`+++` line, or nothing for `/dev/null`. */
function sidePath(said: string, prefix: string): string | undefined {
	// git ends the line with a tab where the name has a space in it, so a tool that splits on
	// whitespace still finds the end of the name.
	const name = unquote(said.replace(/\t$/, ''));
	if (name === '/dev/null') {
		return undefined;
	}
	return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

/**
 * The two paths on a `diff --git` line, which has no delimiter a path cannot contain. Where both
 * sides are the same file - every change that is not a rename - the line is `a/<p> b/<p>` and its
 * length says where the middle is, so a path with ` b/` in it is still read whole.
 */
function namesOf(rest: string): { from: string; to: string } {
	if (rest.startsWith('"')) {
		const end = closingQuote(rest);
		const from = unquote(rest.slice(0, end + 1));
		const to = unquote(rest.slice(end + 2));
		return { from: from.replace(/^a\//, ''), to: to.replace(/^b\//, '') };
	}
	if (rest.startsWith('a/') && (rest.length - 5) % 2 === 0) {
		const half = (rest.length - 5) / 2;
		const one = rest.slice(2, 2 + half);
		if (rest.slice(2 + half) === ` b/${one}`) {
			return { from: one, to: one };
		}
	}
	const split = rest.lastIndexOf(' b/');
	return split < 0
		? { from: rest, to: rest }
		: { from: rest.slice(0, split).replace(/^a\//, ''), to: rest.slice(split + 3) };
}

function closingQuote(text: string): number {
	for (let at = 1; at < text.length; at++) {
		if (text[at] === '\\') {
			at++;
		} else if (text[at] === '"') {
			return at;
		}
	}
	return text.length - 1;
}

/**
 * A name git put in quotes because of what is in it: a tab, a newline, a quote, a backslash. The
 * escapes are C's, and an octal run is bytes of UTF-8, decoded together, so the two bytes `\303\251` are the one letter they spell.
 */
function unquote(said: string): string {
	if (!said.startsWith('"') || !said.endsWith('"') || said.length < 2) {
		return said;
	}
	const bytes: number[] = [];
	const body = said.slice(1, -1);
	const SIMPLE = new Map<string, number>([['n', 10], ['t', 9], ['r', 13], ['"', 34], ['\\', 92], ['a', 7], ['b', 8], ['f', 12], ['v', 11]]);
	const encoder = new TextEncoder();
	for (let at = 0; at < body.length; at++) {
		// A whole code point, not a UTF-16 unit: with `core.quotepath=off` an emoji in a quoted name
		// arrives as itself, and each half of its surrogate pair encoded alone is U+FFFD.
		const char = String.fromCodePoint(body.codePointAt(at)!);
		if (char !== '\\') {
			bytes.push(...encoder.encode(char));
			at += char.length - 1;
			continue;
		}
		const next = body[at + 1];
		if (/[0-7]/.test(next ?? '')) {
			const octal = /^[0-7]{1,3}/.exec(body.slice(at + 1))![0];
			bytes.push(parseInt(octal, 8));
			at += octal.length;
		} else if (next !== undefined && SIMPLE.has(next)) {
			bytes.push(SIMPLE.get(next)!);
			at++;
		} else {
			bytes.push(92);
		}
	}
	return new TextDecoder('utf-8').decode(new Uint8Array(bytes));
}

/**
 * A file git does not track yet, as the diff that adding it would show.
 *
 * "What changed since the last commit" includes the file somebody created an hour ago and has not
 * added, and a review that skipped it would review everything but the new code. A file that is
 * binary, or too large to be worth reading, is named and not shown.
 */
export function newFilePatch(path: string, text: string | NotRead): FilePatch {
	if (typeof text !== 'string') {
		const why = NOT_READ[text.unread];
		const header = [`diff --git a/${path} b/${path}`, `new file (not yet added to git), ${why}`].join('\n');
		return { path, status: 'added', binary: text.unread === 'binary', ...(text.unread === 'binary' ? {} : { unread: why }), added: 0, removed: 0, header, hunks: [] };
	}
	const header = [`diff --git a/${path} b/${path}`, 'new file (not yet added to git)', '--- /dev/null', `+++ b/${path}`].join('\n');
	const lines = text.split('\n');
	if (lines.length > 0 && lines[lines.length - 1] === '') {
		lines.pop();
	}
	if (lines.length === 0) {
		return { path, status: 'added', binary: false, added: 0, removed: 0, header, hunks: [] };
	}
	const hunk = [`@@ -0,0 +1,${lines.length} @@`, ...lines.map(line => `+${line}`)].join('\n');
	return { path, status: 'added', binary: false, added: lines.length, removed: 0, header, hunks: [hunk] };
}

/** Why a new file was not read. */
export interface NotRead {
	readonly unread: keyof typeof NOT_READ;
}

/** What each reason is called where the file is named. */
const NOT_READ = {
	binary: 'a binary file, not shown',
	large: 'too large to show',
	skipped: 'not read: only the first new files are',
	folder: 'a folder, not read',
} as const;

/** One file counted and not shown: what `countedDiff` prints, for a diff too large to read. */
export function countedPatch(path: string, added: number | undefined, removed: number | undefined): FilePatch {
	return { path, status: 'modified', binary: added === undefined, counted: true, added: added ?? 0, removed: removed ?? 0, header: '', hunks: [] };
}

/**
 * The same files with their paths under a folder's name, for a workspace with more than one
 * repository. The header is rewritten a line at a time by what each line is, from the names already
 * read out of it - a blanket replace of ` a/` also rewrote a path that had ` a/` in it, missed the
 * quoted form and the `rename` lines, and read a `$&` in a folder's name as a pattern.
 */
export function underFolder(files: readonly FilePatch[], folder: string): FilePatch[] {
	const under = (path: string) => `${folder}/${path}`;
	return files.map(one => {
		const from = one.oldPath ?? one.path;
		const header = one.header.split('\n').map(line => {
			if (line.startsWith('diff --git ')) {
				return `diff --git a/${under(from)} b/${under(one.path)}`;
			}
			if (line.startsWith('--- ') && !line.startsWith('--- /dev/null')) {
				return `--- a/${under(from)}`;
			}
			if (line.startsWith('+++ ') && !line.startsWith('+++ /dev/null')) {
				return `+++ b/${under(one.path)}`;
			}
			const moved = /^(rename|copy) (from|to) /.exec(line);
			if (moved) {
				return `${moved[0]}${under(moved[2] === 'from' ? from : one.path)}`;
			}
			return line;
		}).join('\n');
		return {
			...one,
			path: under(one.path),
			...(one.oldPath ? { oldPath: under(one.oldPath) } : {}),
			generated: one.generated ?? isGenerated(one.path),
			header,
		};
	});
}

/**
 * Files nobody writes by hand. Shown last and first to go: a regenerated lockfile is thousands of
 * lines that say one thing, and it is the thing least worth the room a real change needs.
 */
export function isGenerated(path: string): boolean {
	const name = path.split('/').pop() ?? path;
	return GENERATED_NAMES.has(name)
		|| /\.(min\.(js|css|mjs)|map|snap|lock)$/i.test(name)
		// Not `build/`: as often a folder of scripts somebody wrote (this repository's) as one of output.
		|| /(^|\/)(dist|out|vendor|node_modules|__snapshots__|coverage)\//.test(path)
		|| /\.(pb|generated|g)\.[a-z]+$/i.test(name);
}

/**
 * The order files are given room in when not all of them fit: code, then prose, then what a tool
 * wrote. Prose second because notes sort first by path - `CLAUDE.md` and `notes/` before `src/` - and
 * measured on this repository, a model handed the notes of a change and none of its code wrote
 * "update documentation" for a commit that added a feature.
 */
function rankOf(file: FilePatch): number {
	if (generatedOf(file)) {
		return 2;
	}
	return isProse(file.path) ? 1 : 0;
}

function generatedOf(file: FilePatch): boolean {
	return file.generated ?? isGenerated(file.path);
}

/** Writing about the code rather than the code: documentation, notes, changelogs. */
export function isProse(path: string): boolean {
	const name = path.split('/').pop() ?? path;
	return /\.(md|mdx|markdown|rst|txt|adoc)$/i.test(name) || /(^|\/)docs?\//i.test(path) || /^(CHANGELOG|CHANGES|HISTORY|NEWS|AUTHORS|LICENSE)(\.|$)/i.test(name);
}

const GENERATED_NAMES = new Set([
	'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'bun.lock',
	'Cargo.lock', 'Gemfile.lock', 'composer.lock', 'poetry.lock', 'Pipfile.lock', 'uv.lock', 'go.sum',
	'packages.lock.json', 'Podfile.lock', 'flake.lock', 'mix.lock', 'pubspec.lock',
]);

/** What `@git` hands over when there is nothing to show - which is an answer, not a failure. */
export const NO_CHANGES = 'Nothing has changed since the last commit: every tracked file matches HEAD, nothing is staged, and there are no new files.';

/** The smallest piece of a hunk worth showing on its own; less than this is a name and a count. */
const LEAST_LINES_SHOWN = 6;

/**
 * The diff, fitted to a number of characters.
 *
 * Whole if it fits. Otherwise file by file, the ones people write first and the generated ones last:
 * each file whole where it fits, else its leading hunks, else the start of its first hunk cut at a
 * line and marked, else only its name in the list at the end - and a generated file whole or named. The line that counts every file and
 * every line leads the text and survives any budget, so a model shown three files of forty is told
 * there were forty. Nothing is ever cut in the middle of a line.
 */
export function describeDiffWithin(files: readonly FilePatch[], budget: number, heading = ''): string {
	const lead = heading ? `${heading}\n` : '';
	if (files.length === 0) {
		return fitted(`${lead}${NO_CHANGES}`, budget);
	}
	const added = files.reduce((sum, one) => sum + one.added, 0);
	const removed = files.reduce((sum, one) => sum + one.removed, 0);
	const counted = `${files.length === 1 ? '1 file' : `${files.length} files`} changed, +${added} -${removed}`;

	const whole = `${lead}${counted}.\n\n${files.map(patchText).join('\n')}`;
	if (whole.length <= budget) {
		return whole;
	}

	// Stable: within each kind, the order git printed them in, which is the order of the paths.
	const order = [...files].sort((a, b) => rankOf(a) - rankOf(b));
	// Kept as sums rather than measured by building the text, which for a diff of hundreds of files
	// tried a hunk at a time is quadratic in a string of megabytes. Every term is an upper bound on
	// what `assemble` writes - the summary with every count at its largest, a separator after every
	// piece - so a text that fits the sums fits the budget.
	const listed = new Map(order.map(one => [one, statLine(one).length + 1]));
	const summaryAtMost = `${lead}${counted}; of these ${files.length} shown in full, ${files.length} in part, ${files.length} named only.`.length;
	const frame = summaryAtMost + '\n\n'.length + '\nNot shown:\n\n'.length;
	let shownChars = 0;
	let listChars = [...listed.values()].reduce((sum, one) => sum + one, 0);
	const shown: string[] = [];
	const unshown: FilePatch[] = [];
	let partly = 0;
	for (const file of order) {
		// The room this file may take: the budget, less everything chosen so far and every file
		// after it named in the list - its own name comes out of the list if it is shown.
		const room = budget - frame - shownChars - (listChars - listed.get(file)!) - 1;
		const full = patchText(file);
		// A generated file is shown whole or named, never in part: the first page of a lockfile says
		// nothing its name and count do not, and it is room a hunk somebody wrote could have had.
		const part = full.length <= room ? full : generatedOf(file) ? undefined : partOf(file, room);
		if (part === undefined) {
			unshown.push(file);
			continue;
		}
		shown.push(part);
		shownChars += part.length + 1;
		listChars -= listed.get(file)!;
		if (part !== full) {
			partly++;
		}
	}
	return fitted(assemble(lead, counted, shown, unshown, files.length, partly), budget, lead, counted);
}

function patchText(file: FilePatch): string {
	if (file.hunks.length === 0 && file.header === '') {
		return `${statLine(file)}\n`;
	}
	return [file.header, ...file.hunks].join('\n') + '\n';
}

/**
 * The leading hunks of a file that fit in `room` characters, or else the start of its first hunk cut
 * at a line, or nothing where not even `LEAST_LINES_SHOWN` lines of it would fit. Each piece is
 * added while it fits rather than each length tried in turn, for the quadratic reason above.
 */
function partOf(file: FilePatch, room: number): string | undefined {
	if (file.hunks.length === 0) {
		return undefined;
	}
	const leftOut = (hunks: number, lines = 0) => {
		const said = [
			...(lines > 0 ? [`${lines} more ${lines === 1 ? 'line' : 'lines'} of this hunk`] : []),
			...(hunks > 0 ? [`${hunks} more ${hunks === 1 ? 'hunk' : 'hunks'}`] : []),
		];
		return `... (${said.join(' and ')} of ${file.path} not shown)\n`;
	};
	const first = file.hunks[0].split('\n');
	// The longest the note at the end can be, so what is chosen still fits once it is written.
	const note = leftOut(file.hunks.length, first.length).length;

	let used = file.header.length + 1;
	let kept = 0;
	while (kept < file.hunks.length - 1 && used + file.hunks[kept].length + 1 + note <= room) {
		used += file.hunks[kept].length + 1;
		kept++;
	}
	if (kept >= 1) {
		return [file.header, ...file.hunks.slice(0, kept)].join('\n') + '\n' + leftOut(file.hunks.length - kept);
	}

	used = file.header.length + 1;
	let lines = 0;
	while (lines < first.length && used + first[lines].length + 1 + note <= room) {
		used += first[lines].length + 1;
		lines++;
	}
	if (lines < LEAST_LINES_SHOWN || lines >= first.length) {
		return undefined;
	}
	return [file.header, ...first.slice(0, lines)].join('\n') + '\n' + leftOut(file.hunks.length - 1, first.length - lines);
}

function statLine(file: FilePatch): string {
	const generated = generatedOf(file) ? ', generated' : '';
	if (file.unread) {
		return `  ${file.path} (new, ${file.unread}${generated})`;
	}
	const what = file.binary ? 'binary' : `+${file.added} -${file.removed}${file.counted ? ', counted: the whole diff could not be read' : ''}`;
	const moved = file.oldPath ? `, ${file.status} from ${file.oldPath}` : file.status === 'added' || file.status === 'deleted' ? `, ${file.status}` : '';
	return `  ${file.path} (${what}${moved}${generated})`;
}

function assemble(lead: string, counted: string, shown: readonly string[], unshown: readonly FilePatch[], total: number, partly: number): string {
	const whole = shown.length - partly;
	const said = [
		`${whole} shown in full`,
		...(partly ? [`${partly} in part`] : []),
		...(unshown.length ? [`${unshown.length} named only`] : []),
	];
	const summary = `${lead}${counted}; ${total === 1 ? 'it is' : 'of these'} ${said.join(', ')}.`;
	const list = unshown.length ? `\nNot shown:\n${unshown.map(statLine).join('\n')}\n` : '';
	return `${summary}\n\n${shown.join('\n')}${list}`;
}

/**
 * The text cut to the budget as the last resort, which only a list of hundreds of files needs: the
 * list is cut at a line and says how many it left out, and the count at the top is never cut.
 */
function fitted(text: string, budget: number, lead = '', counted = ''): string {
	if (text.length <= budget) {
		return text;
	}
	// One pass, summing the lengths, and one join: taking a line off and joining again after each was
	// quadratic in the list, and a repository with thirty thousand untracked files held the extension
	// host for seven seconds here.
	const more = '... (and more files, not named here)';
	const lines = text.split('\n');
	let kept = 0;
	let used = 0;
	for (let at = 0; at < lines.length - 1; at++) {
		const next = used + lines[at].length + 1;
		if (next + more.length > budget) {
			break;
		}
		used = next;
		kept = at + 1;
	}
	if (kept >= 1) {
		return `${lines.slice(0, kept).join('\n')}\n${more}`;
	}
	const floor = `${lead}${counted}`;
	return (floor.length > 0 && floor.length <= budget ? floor : text).slice(0, Math.max(0, budget));
}

/** A commit message as the house style: what an earlier commit says, and nothing that says who wrote it. */
export interface Example {
	readonly message: string;
}

/** How much of one earlier message is kept as an example. A body is shown; a changelog is not. */
const MOST_EXAMPLE_CHARS = 400;

/**
 * The repository's recent messages, as examples of how it writes them.
 *
 * Attribution lines are taken out first. A history full of `Co-authored-by: <some assistant>` is a
 * history a model copies the trailer from, and a commit message this editor writes says nothing
 * about who or what wrote it - see `messageFrom`, which removes them from the answer as well.
 */
export function examplesFrom(messages: readonly string[], most: number): string[] {
	const kept: string[] = [];
	if (most <= 0) {
		return kept;
	}
	for (const raw of messages) {
		const message = tidy(withoutAttribution(raw));
		if (!message) {
			continue;
		}
		kept.push(message.length <= MOST_EXAMPLE_CHARS ? message : `${cutAtLine(message, MOST_EXAMPLE_CHARS)}\n...`);
		if (kept.length >= most) {
			break;
		}
	}
	return kept;
}

/**
 * A branch's commit messages fitted to `budget` characters, oldest first, as the description is told
 * them. Each is kept as short as an example is; where all of them do not fit, the rest by their first
 * line; where even those do not, how many there were. Unbounded, thirty of this repository's commits
 * were the whole of the window and the diff went out empty - the model describing a branch it was
 * never shown.
 */
export function commitsWithin(messages: readonly string[], budget: number): string[] {
	const shortened = messages.map(one => one.length <= MOST_EXAMPLE_CHARS ? one : `${cutAtLine(one, MOST_EXAMPLE_CHARS)}\n...`);
	const size = (list: readonly string[]) => list.reduce((sum, one) => sum + one.length + 7, 0);
	if (size(shortened) <= budget) {
		return shortened;
	}
	const whole: string[] = [];
	let at = 0;
	for (; at < shortened.length; at++) {
		const rest = messages.slice(at + 1).map(one => one.split('\n')[0]);
		if (size([...whole, shortened[at], ...rest]) > budget) {
			break;
		}
		whole.push(shortened[at]);
	}
	const firstLines: string[] = [];
	for (const one of messages.slice(at)) {
		const line = one.split('\n')[0];
		if (size([...whole, ...firstLines, line]) + 40 > budget) {
			break;
		}
		firstLines.push(line);
	}
	const left = messages.length - whole.length - firstLines.length;
	return [...whole, ...firstLines, ...(left > 0 ? [`... and ${left} more ${left === 1 ? 'commit' : 'commits'}`] : [])];
}

/** The records a `log -z --format=%B` prints, one per commit. */
export function messagesFrom(stdout: string): string[] {
	return stdout.split('\0').map(one => one.trim()).filter(one => one.length > 0);
}

/**
 * Lines that say who or what wrote something rather than what it does.
 *
 * `Co-authored-by` and `Signed-off-by` from a model are an identity it made up, and the others are
 * the taglines assistants leave. Checked line by line, so a message that merely mentions Copilot in
 * a sentence about a Copilot feature keeps that sentence.
 */
const ATTRIBUTION: readonly RegExp[] = [
	/^\s*co-authored-by\s*:/i,
	/^\s*signed-off-by\s*:/i,
	// The robot as a tagline - alone, or opening a "Generated with" line - and not the robot anywhere:
	// a subject that starts with one (a gitmoji history does) is the message, not a credit.
	/^\s*\u{1F916}\s*(?:$|[\[(]?\s*(?:generated|created|written|made|authored|co-authored|assisted)\b)/iu,
	/^\s*[\[(]?\s*generated (?:with|by|using)\b.*\b(?:ai|claude|copilot|chatgpt|gpt|gemini|llm|nexus|ollama|qwen|llama|cursor|windsurf|model)\b/i,
];

export function withoutAttribution(text: string, written = ''): string {
	// A line the author wrote themselves stays: their own `Signed-off-by`, put in the box by a
	// `commit.template` after every commit, is theirs to keep, and the model echoing it is not a credit.
	const theirs = new Set(written.split('\n').map(line => line.trim()).filter(line => line.length > 0));
	return text.split('\n').filter(line => theirs.has(line.trim()) || !ATTRIBUTION.some(one => one.test(line))).join('\n');
}

/** Trailing space off every line, runs of blank lines down to one, blank lines off both ends. */
function tidy(text: string): string {
	return text.split('\n').map(line => line.replace(/\s+$/, '')).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function cutAtLine(text: string, most: number): string {
	const slice = text.slice(0, most);
	const end = slice.lastIndexOf('\n');
	return (end > most / 2 ? slice.slice(0, end) : slice).trimEnd();
}

/**
 * The commit message out of what the model replied.
 *
 * A small model asked for a message and nothing else still opens with "Here is a commit message:"
 * often enough, fences it about half the time, and a thinking model thinks first. The first fenced
 * block is taken where there is one, a line that only announces the message is dropped, and then
 * the attribution lines go whatever the prompt said - this is the one place that guarantees it.
 */
export function messageFrom(reply: string, written = ''): string {
	return cleaned(reply, /```[^\n]*\n([\s\S]*?)\n?```/, written);
}

/**
 * What is left of a reply once the thinking, the fence taken as the answer, the lines that announce
 * it and the attribution lines are gone. A commit message takes a fence only where nothing but an
 * announcement comes before it - a body with a snippet of JSON in it was replaced by the snippet; a
 * description only one around the whole of it, since code in a description is its own.
 */
function cleaned(reply: string, fenced: RegExp, written = ''): string {
	let text = splitReasoning(reply, true).answer.replace(/\r\n/g, '\n').trim();
	const fence = fenced.exec(text);
	if (fence && text.slice(0, fence.index).split('\n').every(line => line.trim() === '' || ANNOUNCEMENT.test(line.trim()))) {
		text = fence[1];
	}
	const lines = text.split('\n');
	while (lines.length > 1 && ANNOUNCEMENT.test(lines[0].trim())) {
		lines.shift();
	}
	text = lines.join('\n').trim();
	// Quoted whole, as a string would be.
	if (/^"[^"]+"$/.test(text) || /^'[^']+'$/.test(text)) {
		text = text.slice(1, -1);
	}
	return tidy(withoutAttribution(text, written));
}

/**
 * The git trailers in what the box held - `Signed-off-by: ...`, `Refs: #12` - which are carried over
 * onto the message written, by code and not by asking.
 *
 * Only the trailers, and not the text around them: the box was handed to the model as "the author has
 * started the message, finish it" at first, and measured, qwen2.5-coder:7b wrote about what the box
 * said and not about the change - text left in it from before came back 2 of 2 times as a subject
 * with an invented body, and nothing about the diff. A trailer, though, is the author's and is no
 * sentence to finish: a `commit.template` puts a sign-off in the box after every commit.
 */
export function trailersOf(box: string): string[] {
	const paragraphs = box.replace(/\r\n/g, '\n').trim().split(/\n\s*\n/);
	const last = paragraphs[paragraphs.length - 1]?.split('\n').map(line => line.trim()).filter(line => line.length > 0) ?? [];
	return last.length > 0 && last.every(line => TRAILER.test(line)) ? last : [];
}

/**
 * `Key: value`, the form git reads a trailer in - with a key that is one: hyphenated, as nearly all
 * are (`Signed-off-by`, `Co-authored-by`, `Change-Id`), or one of the few single words used as one.
 * Any word would take `shop: a slow answer`, a subject in the style half of all repositories use.
 */
const TRAILER = /^(?:[A-Za-z][A-Za-z0-9]*-[A-Za-z0-9-]+|Refs|Fixes|Closes|Resolves|Bug|Cc|Issue|Ticket|Link|See)\s*:\s+\S/i;

/** The message with the trailers after it, as its last paragraph, each once. */
export function withTrailers(message: string, trailers: readonly string[]): string {
	const missing = trailers.filter(one => !message.split('\n').some(line => line.trim() === one));
	if (missing.length === 0) {
		return message;
	}
	const lines = message.split('\n');
	const endsInTrailers = lines.length > 1 && TRAILER.test(lines[lines.length - 1].trim()) && lines.slice(0, -1).some(line => line.trim() === '');
	return `${message}${endsInTrailers ? '\n' : '\n\n'}${missing.join('\n')}`;
}

/** A line that only says what follows: "Here is the commit message:", "**Commit message:**". */
const ANNOUNCEMENT = /^(?:\*\*|#+\s*)?(?:(?:here(?:'s| is)(?: a| the| your)?|suggested|proposed)\s+)?(?:commit message|pull request description|pr description|description|title)\b[^\n]{0,40}:\s*(?:\*\*)?$|^here(?:'s| is)\b[^\n]{0,80}:\s*$/i;

/** What the model is asked, split the way every chat wire splits it. */
export interface GitPrompt {
	readonly system: string;
	readonly user: string;
}

export interface CommitRequest {
	/** The diff, already fitted. */
	readonly diff: string;
	/** Whether that is what is staged, or everything, because nothing was. */
	readonly staged: boolean;
	/** The repository's recent messages, newest first. */
	readonly examples: readonly string[];
	readonly branch?: string;
	/** What the project says about itself, from `AGENTS.md` and the like. */
	readonly rules?: string;
}

/**
 * The prompt for a commit message.
 *
 * The house style is taught by showing it and asked for last. Measured on qwen2.5-coder:7b against
 * this repository's own history, whose first lines are all `area: a sentence` - see `notes/git.md`:
 * with the examples ahead of the diff and a sentence naming prefixes such as `fix:` as the thing to
 * copy, 0 of 6 messages kept the repository's prefix and every one came back a conventional commit,
 * the words of the instruction outweighing twelve real examples. With the diff first, the examples
 * after it and the instruction last, and no made-up prefix anywhere, 5 of 6 did. "Do not reuse any
 * of those messages" is there because at a larger budget one came back as the previous commit's
 * message word for word.
 */
export function commitPrompt(request: CommitRequest): GitPrompt {
	const system = [
		'You write git commit messages. Reply with the commit message and nothing else: no introduction, no code fence, no explanation after it.',
		'Never add a Co-authored-by or Signed-off-by line, or any line saying who or what wrote the message.',
		...(request.rules ? ['', 'This project says:', request.rules] : []),
	].join('\n');
	const asked = request.examples.length > 0
		? 'Write the commit message for the change above the way those messages are written: start the first line the same way they do, make it about as long, in the same language, and add a body only if they usually have one. Say what the change does as a whole and why, not which files it touches. Do not reuse any of those messages; they are about other changes.'
		: 'This repository has no commits yet to take a style from. Write a first line in the imperative mood ("Add ...", "Fix ..."), under 72 characters, and a body after a blank line only if the change needs explaining. Say what the change does as a whole and why, not which files it touches.';
	const user = [
		...(request.branch ? [`The branch is ${request.branch}.`, ''] : []),
		request.staged ? 'The change, as staged:' : 'Nothing is staged, so this is every change that committing would take:',
		'',
		request.diff,
		'',
		...(request.examples.length > 0
			? ['Recent commit messages in this repository, newest first:', '', ...request.examples.flatMap(one => ['-----', one]), '-----', '']
			: []),
		asked,
	].join('\n');
	return { system, user };
}

export interface DescriptionRequest {
	readonly diff: string;
	/** The messages of the commits in the range, oldest first. */
	readonly commits: readonly string[];
	readonly branch?: string;
	/** What the range is measured from, as a person would name it: `origin/main`, or a commit. */
	readonly base: string;
	/** The repository's pull request template, where it has one. */
	readonly template?: string;
	readonly rules?: string;
}

/** The prompt for the description of a pull request, from the commits on a branch and what they changed. */
export function descriptionPrompt(request: DescriptionRequest): GitPrompt {
	const system = [
		'You write the description of a pull request. Reply with it in Markdown and nothing else: no introduction, and no code fence around it.',
		'',
		'Start with the title, alone on the first line: one short line saying what the branch does, with no heading mark and no label before it. Then a blank line, then the description.',
		// With a template, its headings and nobody else's: asked for both, the model wrote both, and
		// opened with the template's first heading where the title should have been.
		request.template
			? 'This repository has a pull request template, given below. Write the description by filling it in: keep its headings and checklists in their order and add no headings of your own, answer each from the change, and leave a checklist item unticked where the change does not show it was done.'
			: `Write the description under three headings: ${SECTIONS.map(one => `"## ${one}"`).join(', ').replace(/, ([^,]*)$/, ' and $1')}.`,
		'Take it from the commit messages and the diff below, and do not invent tests, issue numbers or measurements that are not in them.',
		'Never add a line saying who or what wrote it.',
		...(request.rules ? ['', 'This project says:', request.rules] : []),
	].join('\n');
	const count = request.commits.length === 1 ? '1 commit' : `${request.commits.length} commits`;
	const user = [
		`${request.branch ? `The branch ${request.branch}` : 'This branch'} has ${count} on top of ${request.base}, oldest first:`,
		'',
		...request.commits.flatMap(one => ['-----', one]),
		'-----',
		'',
		...(request.template ? ['The template:', '', request.template, ''] : []),
		'What they changed:',
		'',
		request.diff,
		'',
		'Write the title, then the description.',
	].join('\n');
	return { system, user };
}

/** The headings a description is asked for where the repository has no template of its own. */
const SECTIONS = ['Why', 'What changed', 'How to try it'];

/** Headings a model writes of its own accord, which open a description and are not its title. */
const USUAL_SECTIONS = ['Summary', 'Overview', 'Description', 'Changes', 'Motivation', 'Context', 'Testing', 'Test plan', 'Details'];

/** The headings of a template, which a reply may open with where the title should be. */
export function headingsOf(template: string | undefined): string[] {
	return (template ?? '').split('\n').map(line => /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)?.[1]).filter((one): one is string => !!one);
}

/** What a pull request is measured against, from what the repository knows. */
export interface BaseCandidates {
	/** The branch this one is on. */
	readonly current?: string;
	/** What the git extension says this branch was made from, `origin/main` or the like. */
	readonly branchBase?: string;
	/** Where `origin/HEAD` points: the remote's own default branch. */
	readonly remoteHead?: string;
	/** Every local and remote-tracking branch, short names. */
	readonly branches: readonly string[];
	/** The remotes, so this branch's copy on any of them is known for what it is. */
	readonly remotes?: readonly string[];
}

/** The names a default branch goes by, in the order they are tried. */
const DEFAULT_BRANCHES = ['origin/main', 'origin/master', 'upstream/main', 'upstream/master', 'main', 'master', 'origin/develop', 'develop', 'trunk'];

/**
 * Which ref a branch's pull request is against.
 *
 * The git extension's own answer first - it reads `branch.<name>.vscode-merge-base` and the reflog's
 * "Created from", which is how it answers Compare with Merge Base - then the remote's default, then
 * the names a default branch goes by. The branch's own copy on a remote is never it, whatever the
 * remote is called: against `upstream/feat/x` a pull request would be only what has not been pushed
 * yet. Nothing, where the only candidate is the branch itself.
 */
export function baseFor(candidates: BaseCandidates): string | undefined {
	const known = new Set(candidates.branches);
	const copies = new Set(['origin', ...(candidates.remotes ?? [])].map(remote => `${remote}/${candidates.current}`));
	const notItself = (name: string | undefined) => name !== undefined && name !== '' && name !== candidates.current && !copies.has(name);
	if (notItself(candidates.branchBase)) {
		return candidates.branchBase;
	}
	if (notItself(candidates.remoteHead) && known.has(candidates.remoteHead!)) {
		return candidates.remoteHead;
	}
	return DEFAULT_BRANCHES.find(name => notItself(name) && known.has(name));
}

/** Where a repository keeps its pull request template, in the order GitHub looks. */
export const TEMPLATE_PATHS: readonly string[] = [
	'.github/pull_request_template.md', '.github/PULL_REQUEST_TEMPLATE.md',
	'pull_request_template.md', 'PULL_REQUEST_TEMPLATE.md',
	'docs/pull_request_template.md', 'docs/PULL_REQUEST_TEMPLATE.md',
	'.gitlab/merge_request_templates/Default.md',
];

/** A description as the model wrote it: its title where it wrote one, and the rest. */
export interface Description {
	readonly title?: string;
	readonly body: string;
}

/**
 * The title and the body of a description, split where the prompt asked the model to split it.
 *
 * A small model labels what it was asked for - `**Title:** ...`, a `**Description:**` line after it -
 * and the labels are taken off, since a pull request's title field already says it is the title.
 * A reply that opens with a section instead - one the prompt asked for, or one of the template's -
 * has no title, and is not given "Summary" as one: measured with a template in the prompt, the
 * model opened with the template's first heading 4 times in 5 however it was asked, so the title is
 * then asked for on its own (`titlePrompt`).
 */
export function descriptionFrom(reply: string, template?: string): Description | undefined {
	const text = cleaned(reply, /^```[^\n]*\n([\s\S]*?)\n?```$/);
	if (!text) {
		return undefined;
	}
	const sections = [...SECTIONS, ...USUAL_SECTIONS, ...headingsOf(template)].map(one => one.toLowerCase());
	const opening = /^#+\s*(.+?)\s*:?\s*$/.exec(text.split('\n')[0])?.[1].toLowerCase();
	if (opening !== undefined && sections.includes(opening)) {
		return { body: text };
	}
	const [first, ...rest] = text.split('\n');
	const title = first.replace(/^#+\s*/, '').replace(TITLE_LABEL, '').replace(/^\*\*(.*)\*\*$/, '$1').trim();
	const body = rest.join('\n').trim().replace(/^(\*\*)?description\s*:?\s*(\*\*)?\s*:?\s*\n/i, '').trim();
	return { title, body };
}

/** The document a description opens as: the title as its heading, then the rest. */
export function describedAs(title: string, body: string): string {
	return body === '' ? `# ${title}\n` : `# ${title}\n\n${body}\n`;
}

/** The prompt for the title alone, from the commits and the description already written. */
export function titlePrompt(commits: readonly string[], body: string): GitPrompt {
	return {
		system: 'You write the title of a pull request: one short line saying what it does, in the style of its commit messages. Reply with the title alone, with nothing before it and nothing after it.',
		user: ['Its commits, oldest first:', '', ...commits.map(one => one.split('\n')[0]), '', 'Its description:', '', body, '', 'The title:'].join('\n'),
	};
}

/** The one line a title is, out of what the model replied, or nothing. */
export function titleFrom(reply: string): string {
	return messageFrom(reply).split('\n')[0].replace(/^#+\s*/, '').replace(TITLE_LABEL, '').replace(/^\*\*(.*)\*\*$/, '$1').trim();
}

/**
 * The label a model puts before a title - `Title:`, `**Title:**`, `**Title**:`, or the word alone on
 * its line. The colon is what makes it a label: without one, "Titles wrap in the sidebar" is a title
 * that starts with the word.
 */
const TITLE_LABEL = /^(?:\*\*)?title\s*(?:\*\*)?\s*(?::\s*(?:\*\*)?\s*|$)/i;
