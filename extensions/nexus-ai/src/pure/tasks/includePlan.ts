/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Which gitignored files a fresh worktree is given a copy of, and how the project is installed.
//
// A worktree is a checkout, and a checkout holds nothing git does not track: no `.env`, no
// `node_modules`, no local config. Two places already say which of those a copy should carry -
// the git extension's own `git.worktreeIncludeFiles` setting, and the `.worktreeinclude` file the
// other editors read - and both are honoured here rather than reinvented, so a reader who set one
// up for another tool has set it up for this one.
//
// **The listing comes from git, and nothing here walks a directory.** `git ls-files --others
// --ignored --exclude-standard -z`, without `--directory`, names every ignored file itself - one
// process, in C, over the same ignore rules the reader wrote - and the patterns are matched over
// that list. The first design walked collapsed directories with a skip list and a depth cap; the
// critique's simplification is the right one, because everything inside an ignored folder is
// ignored by definition and git already knows the whole set. A walk of our own is a second opinion
// about what is ignored, and a second opinion can only disagree with the first.
//
// What that listing is not is a list of files to copy: on this repository it is 161,981 entries,
// nearly all of them `node_modules` and `.build`. So nothing is copied that no pattern asked for,
// and the caps are there for the pattern that asks for too much. It is also not small enough to
// match carelessly: the patterns are tested against every entry, and the one pass over them was
// measured at 1.5 s before the regular expressions were rewritten (`withoutBacktrackingHead`) and
// 25 ms after, on the same listing and the same patterns.
//
// **The two sources read their patterns differently, on purpose.** A `.worktreeinclude` line is a
// gitignore line - that is the file's documented syntax - so `.env` in it means every `.env` at
// any depth, which is what the reader chose by writing it there. A setting glob is a glob as the
// editor reads globs, relative to the folder: `.env` is the root's `.env` and nothing else, and
// only `**/.env` reaches down. Read as a gitignore line instead, that same setting matched
// `node_modules/pkg/.env` in every package that ships one, and copied secrets nobody named.

import { globMatcher, normalisePath, parseGitignore } from '../index/ignore';

/** How many included files a worktree is given before copying stops and the row says so. */
export const MOST_INCLUDED_FILES = 5000;

/** How many bytes of included files. Checked by the caller as it copies, since only it can stat. */
export const MOST_INCLUDED_BYTES = 200 * 1024 * 1024;

/** What `planInclude` decided: the files to copy, and where it stopped if it did. */
export interface IncludePlan {
	/** Repository-relative paths with forward slashes, in the order git listed them. */
	readonly files: string[];
	/** The count copying stopped at, present only when more matched than the cap allows. */
	readonly stoppedAt?: number;
}

/** The command that installs this project's dependencies, and the file that said so. */
export interface InstallCommand {
	readonly command: string;
	/** The name at the root that decided it, as it is spelled on disk. */
	readonly lockfile: string;
}

/**
 * The patterns to copy by, from both sources.
 *
 * `worktreeIncludeText` is the root `.worktreeinclude`, undefined when there is no such file;
 * `settingGlobs` is `git.worktreeIncludeFiles` for the folder. A negation is skipped in both -
 * `parseGitignore` already does that for a line, and a glob is given the same treatment - because
 * this is a list of things to copy and there is nothing for `!` to take back.
 */
export function includePatterns(worktreeIncludeText: string | undefined, settingGlobs: readonly string[]): RegExp[] {
	const fromFile = worktreeIncludeText === undefined
		? []
		: parseGitignore(worktreeIncludeText.split(/\r?\n/).map(withoutLeadingStars).join('\n'));
	const fromSetting: RegExp[] = [];
	for (const glob of settingGlobs) {
		const trimmed = glob.trim();
		if (trimmed === '' || trimmed.startsWith('!') || trimmed.startsWith('#')) {
			continue;
		}
		fromSetting.push(globMatcher(asTheEditorReadsIt(trimmed)));
	}
	return [...fromFile, ...fromSetting].map(withoutBacktrackingHead);
}

/** The head `ignore.ts` gives an unanchored pattern, as it appears in `RegExp.source`. */
const ANY_DEPTH_HEAD = '(?:^|.*\\/)';

/**
 * The same pattern with a head the engine does not have to backtrack through.
 *
 * `ignore.ts` writes an unanchored pattern as `(?:^|.*\/)name`, which is right and is what the
 * indexer tests a few thousand paths with. Over the listing this module reads it is not: measured
 * on this repository's 161,981 ignored files, one such pattern took **584 ms**, because `.*` eats
 * the whole path and is then backed off to every slash in it, and three patterns from a
 * `.worktreeinclude` were 1.5 s of the extension host doing nothing else. `(?:^|\/)name` says the
 * same thing - a match at the start, or after a slash - as a search the engine slides along the
 * string, and took **7 ms**; over the same listing and three patterns the two disagreed on no
 * entry. A pattern without that head is returned as it is, so a change to how `ignore.ts` writes
 * its patterns can cost this speed and nothing else.
 */
function withoutBacktrackingHead(pattern: RegExp): RegExp {
	if (!pattern.source.startsWith(ANY_DEPTH_HEAD)) {
		return pattern;
	}
	return new RegExp(`(?:^|\\/)${pattern.source.slice(ANY_DEPTH_HEAD.length)}`, pattern.flags);
}

/**
 * `**` followed by a slash and a bare name is an unanchored name.
 *
 * The two mean the same thing in a gitignore, and only one of them is read exactly: `**` becomes
 * `.*`, which is allowed to swallow the end of a folder name, so `**\/.env` matched `local.env`
 * as readily as `.env`. Written as the bare name it is matched at a segment boundary. A remainder
 * with a slash in it is left as it was.
 */
function withoutLeadingStars(pattern: string): string {
	if (!pattern.startsWith('**/')) {
		return pattern;
	}
	const rest = pattern.slice(3);
	const bare = rest.endsWith('/') ? rest.slice(0, -1) : rest;
	return bare !== '' && !bare.includes('/') ? rest : pattern;
}

/**
 * A setting glob relative to the folder, as `RelativePattern` reads it: anchored unless it says
 * otherwise. A backslash is a separator, as the git extension itself reads the same setting,
 * because the paths it is tested against only ever have forward slashes.
 */
function asTheEditorReadsIt(glob: string): string {
	const forward = glob.replace(/\\/g, '/');
	if (forward.startsWith('**/')) {
		return withoutLeadingStars(forward);
	}
	return forward.startsWith('/') ? forward : `/${forward}`;
}

/** The paths in the NUL-separated output of `git ls-files -z`, empties dropped. */
export function ignoredFilesFrom(output: string): string[] {
	return output.split('\0').filter(one => one !== '');
}

/**
 * Which of the ignored files the patterns ask for, up to the cap.
 *
 * `ignoredFiles` is the output of `git ls-files --others --ignored --exclude-standard -z` in the
 * repository root, so every entry is already known to be ignored and nothing here asks git twice.
 * The order is git's, which is sorted, so the first five thousand of an over-large match are the
 * same five thousand every time.
 */
export function planInclude(ignoredFiles: readonly string[], patterns: readonly RegExp[], most = MOST_INCLUDED_FILES): IncludePlan {
	const files: string[] = [];
	if (patterns.length === 0) {
		return { files };
	}
	for (const entry of ignoredFiles) {
		const path = normalisePath(entry);
		// git lists a nested repository - a worktree parked inside the tree, a dependency that was
		// cloned rather than installed - as its folder with a trailing slash, even without
		// `--directory`, because it never looks inside one. That is not a file, and this copy does
		// not carry repositories.
		if (path === '' || path.endsWith('/')) {
			continue;
		}
		if (!patterns.some(one => one.test(path))) {
			continue;
		}
		if (files.length >= most) {
			return { files, stoppedAt: most };
		}
		files.push(path);
	}
	return { files };
}

/**
 * In order of precedence. A lockfile outranks the manifest beside it, and a package manager's own
 * lockfile outranks npm's, because a repository with both was installed with the specific one and
 * `npm ci` against a `pnpm-lock.yaml` refuses outright. Node before Python before the rest is the
 * order a mixed repository is most often really about.
 */
const INSTALLS: readonly { readonly names: readonly string[]; readonly command: string }[] = [
	{ names: ['pnpm-lock.yaml'], command: 'pnpm install --frozen-lockfile' },
	{ names: ['yarn.lock'], command: 'yarn install --frozen-lockfile' },
	{ names: ['bun.lockb', 'bun.lock'], command: 'bun install' },
	{ names: ['package-lock.json', 'npm-shrinkwrap.json'], command: 'npm ci' },
	{ names: ['package.json'], command: 'npm install' },
	{ names: ['uv.lock'], command: 'uv sync' },
	{ names: ['poetry.lock'], command: 'poetry install' },
	{ names: ['Pipfile.lock'], command: 'pipenv sync' },
	{ names: ['requirements.txt'], command: 'pip install -r requirements.txt' },
	{ names: ['Cargo.lock'], command: 'cargo build' },
	{ names: ['go.sum'], command: 'go mod download' },
	{ names: ['Gemfile.lock'], command: 'bundle install' },
	{ names: ['composer.lock'], command: 'composer install' },
];

/**
 * The install command the names at the repository root point to, or nothing.
 *
 * Nothing is run on the strength of this: it is named in the task's prompt so the agent knows what
 * to reach for when a command fails for want of a dependency, and it is the reader's own
 * `nexusAi.tasks.setupCommand` that installs anything. Names are compared without case because a
 * `cargo.lock` on a case-insensitive disk is the same file, and a right answer to a wrong spelling
 * costs nothing.
 */
export function detectInstall(namesAtRoot: readonly string[]): InstallCommand | undefined {
	const present = new Map<string, string>();
	for (const name of namesAtRoot) {
		if (!present.has(name.toLowerCase())) {
			present.set(name.toLowerCase(), name);
		}
	}
	for (const install of INSTALLS) {
		for (const name of install.names) {
			const found = present.get(name.toLowerCase());
			if (found !== undefined) {
				return { command: install.command, lockfile: found };
			}
		}
	}
	return undefined;
}
