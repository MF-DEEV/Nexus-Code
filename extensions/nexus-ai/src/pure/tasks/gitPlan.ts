/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What a background task asks git to do, written down as argument lists, and what git said, read
// back into records.
//
// Every command is a function returning `string[]` and never a string: these go to `spawn` as an
// argv, a path with a space in it is one argument, and nothing here can ever be a shell line. A
// test pins each list verbatim, so a flag that quietly goes missing is a red test rather than a
// worktree that behaves differently from the one that was measured.
//
// Three flags are on every commit and one is on every call, each because of something measured.
// `core.hooksPath` is pointed at an empty folder on **every** call, not only on commits: a
// `post-checkout` hook runs inside `git worktree add`, in a checkout with no `node_modules`, and
// the one in a husky repository fails there noisily - `--no-verify` never reaches it, since that
// flag skips only the commit hooks. `commit.gpgsign=false` because a signing prompt is a modal that
// nobody is sitting in front of. `--no-verify` because the hooks are written for the main checkout.
// And the identity fallback is added only where `user.name`/`user.email` are missing, since a
// commit with no identity may go through with a guessed one on one machine and refuse on another.
//
// The parsers read the `-z` forms wherever git has one, because a path with a newline in it is
// legal and a parser split on newlines then reads it as two files. Where git has no `-z`
// (`worktree list --porcelain`) the blocks are separated by blank lines, and the paths there are
// printed as git sees them - already real paths, which is what `samePath` compares.

/** Given to a commit when the repository has no identity of its own. */
export const IDENTITY_FALLBACK: readonly string[] = ['-c', 'user.name=Nexus Code', '-c', 'user.email=nexus@localhost'];

/** A signing prompt would hang an unattended commit. */
export const NO_SIGNING: readonly string[] = ['-c', 'commit.gpgsign=false'];

/**
 * Prepended to every git call a task makes.
 *
 * The hooks folder is one that is deliberately empty, so no hook of the repository's runs while
 * a task is working - `post-checkout` fires on `worktree add`, and a hook that needs `node_modules`
 * finds none in a fresh checkout. `core.longpaths` is for Windows, where a worktree path is the
 * repository's own with fifty characters added.
 */
export function baseArgs(hooksDir: string): string[] {
	return ['-c', 'core.hooksPath=' + hooksDir, '-c', 'core.longpaths=true'];
}

export function version(): string[] {
	return ['--version'];
}

export function topLevel(): string[] {
	return ['rev-parse', '--show-toplevel'];
}

export function verifyHead(): string[] {
	return ['rev-parse', '--verify', '-q', 'HEAD'];
}

/** Where the admin dirs live, which is not `<root>/.git` when the open folder is itself a worktree. */
export function commonDir(): string[] {
	return ['rev-parse', '--git-common-dir'];
}

export function identity(key: 'user.name' | 'user.email'): string[] {
	return ['config', key];
}

export function addWorktree(worktreePath: string, branch: string): string[] {
	return ['worktree', 'add', '-b', branch, worktreePath, 'HEAD'];
}

export function removeWorktree(worktreePath: string): string[] {
	return ['worktree', 'remove', '--force', worktreePath];
}

export function listWorktrees(): string[] {
	return ['worktree', 'list', '--porcelain'];
}

export function deleteBranch(name: string): string[] {
	return ['branch', '-D', name];
}

export function status(paths: readonly string[] = []): string[] {
	return ['status', '--porcelain', '-z', '--untracked-files=all', ...(paths.length ? ['--', ...paths] : [])];
}

export function untracked(): string[] {
	return ['ls-files', '--others', '--exclude-standard', '-z'];
}

/** Without `--directory`, so git enumerates the files itself rather than collapsing a folder. */
export function ignored(): string[] {
	return ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'];
}

export function diffFromHead(): string[] {
	return ['diff', '--binary', '--no-color', '--no-ext-diff', '--no-renames', 'HEAD'];
}

export function applyPatch(file: string): string[] {
	return ['apply', '--whitespace=nowarn', file];
}

export function checkPatch(file: string): string[] {
	return ['apply', '--check', '--whitespace=nowarn', file];
}

export function addAll(): string[] {
	return ['add', '-A'];
}

export function commit(message: string, needsIdentity: boolean): string[] {
	return [...NO_SIGNING, ...(needsIdentity ? IDENTITY_FALLBACK : []), 'commit', '-q', '--no-verify', '-m', message];
}

export function head(): string[] {
	return ['rev-parse', 'HEAD'];
}

export function numstat(base: string): string[] {
	return ['diff', '--numstat', '-z', '--no-renames', base, 'HEAD'];
}

export function nameStatus(base: string): string[] {
	return ['diff', '--name-status', '-z', '--no-renames', base, 'HEAD'];
}

export function patchBetween(base: string, paths: readonly string[] = []): string[] {
	return ['diff', '--binary', '--no-color', '--no-ext-diff', '--no-renames', base, 'HEAD', ...(paths.length ? ['--', ...paths] : [])];
}

export function show(ref: string, filePath: string): string[] {
	return ['show', `${ref}:${filePath}`];
}

export function branchExists(name: string): string[] {
	return ['rev-parse', '--verify', '-q', `refs/heads/${name}`];
}

/** The labels are what the conflict markers say: `yours` is the reader's text, `task` the task's. */
export function mergeFile(ours: string, base: string, theirs: string): string[] {
	return ['merge-file', '-p', '-L', 'yours', '-L', 'base', '-L', 'task', ours, base, theirs];
}

export interface NumstatRow {
	readonly path: string;
	readonly added: number;
	readonly removed: number;
	/** git prints `-` for both counts where it will not count lines. */
	readonly binary: boolean;
}

export interface ChangeCounts {
	readonly files: number;
	readonly added: number;
	readonly removed: number;
}

export type ChangeKind = 'A' | 'M' | 'D';

export interface NameStatusRow {
	readonly path: string;
	readonly kind: ChangeKind;
}

export interface PorcelainEntry {
	readonly path: string;
	/** The index column, `?` for untracked. */
	readonly index: string;
	/** The working tree column, `?` for untracked. */
	readonly worktree: string;
	/** Where a staged rename came from; the entry's own path is where it went. */
	readonly from?: string;
}

export interface WorktreeEntry {
	readonly path: string;
	readonly head: string;
	readonly branch?: string;
	readonly detached: boolean;
	readonly bare: boolean;
	/** Present when locked; the reason, or an empty string where none was given. */
	readonly locked?: string;
	/** Present when git would prune it, with git's reason. */
	readonly prunable?: string;
}

export interface ApplyOutput {
	/** Paths `apply --3way` wrote with conflict markers. */
	readonly conflicted: string[];
	/** Paths the patch could not be applied to. */
	readonly failed: string[];
}

function splitNul(text: string): string[] {
	const parts = text.split('\0');
	if (parts.length && parts[parts.length - 1] === '') {
		parts.pop();
	}
	return parts;
}

/** `diff --numstat -z --no-renames`: `added TAB removed TAB path NUL`, with `-` for a binary file. */
export function parseNumstat(text: string): NumstatRow[] {
	const rows: NumstatRow[] = [];
	for (const record of splitNul(text)) {
		const [added, removed, ...rest] = record.split('\t');
		const filePath = rest.join('\t');
		if (added === undefined || removed === undefined || !filePath) {
			continue;
		}
		const binary = added === '-' || removed === '-';
		rows.push({ path: filePath, added: binary ? 0 : Number(added), removed: binary ? 0 : Number(removed), binary });
	}
	return rows;
}

export function countsOf(rows: readonly NumstatRow[]): ChangeCounts {
	let added = 0;
	let removed = 0;
	for (const row of rows) {
		added += row.added;
		removed += row.removed;
	}
	return { files: rows.length, added, removed };
}

/**
 * `diff --name-status -z --no-renames`: `X NUL path NUL`.
 *
 * With `--no-renames` there is no `R` row, but one is read anyway as the deletion and the addition
 * it stands for, because a parser that meets one and guesses is worse than one that reads it. A
 * type change (`T`, a file that became a link) is a modification for every purpose here.
 */
export function parseNameStatus(text: string): NameStatusRow[] {
	const rows: NameStatusRow[] = [];
	const parts = splitNul(text);
	for (let i = 0; i + 1 < parts.length; i += 2) {
		const letter = parts[i].charAt(0);
		const filePath = parts[i + 1];
		if (letter === 'R' || letter === 'C') {
			const to = parts[i + 2];
			i += 1;
			if (letter === 'R') {
				rows.push({ path: filePath, kind: 'D' });
			}
			if (to !== undefined) {
				rows.push({ path: to, kind: 'A' });
			}
			continue;
		}
		rows.push({ path: filePath, kind: letter === 'A' ? 'A' : letter === 'D' ? 'D' : 'M' });
	}
	return rows;
}

/** `status --porcelain -z`: `XY SPACE path NUL`, and for a rename or copy the source path in a record of its own after it. */
export function parsePorcelain(text: string): PorcelainEntry[] {
	const entries: PorcelainEntry[] = [];
	const parts = splitNul(text);
	for (let i = 0; i < parts.length; i++) {
		const record = parts[i];
		if (record.length < 4 || record.charAt(2) !== ' ') {
			continue;
		}
		const index = record.charAt(0);
		const worktree = record.charAt(1);
		const filePath = record.slice(3);
		if (index === 'R' || index === 'C' || worktree === 'R' || worktree === 'C') {
			const from = parts[i + 1];
			i += 1;
			entries.push(from === undefined ? { path: filePath, index, worktree } : { path: filePath, index, worktree, from });
			continue;
		}
		entries.push({ path: filePath, index, worktree });
	}
	return entries;
}

/** `worktree list --porcelain`: one block per worktree, blank line between, the main worktree first. */
export function parseWorktreeList(text: string): WorktreeEntry[] {
	const entries: WorktreeEntry[] = [];
	for (const block of text.split(/\r?\n\r?\n/)) {
		const lines = block.split(/\r?\n/).filter(line => line.length > 0);
		if (!lines.length || !lines[0].startsWith('worktree ')) {
			continue;
		}
		let entry: WorktreeEntry = { path: lines[0].slice('worktree '.length), head: '', detached: false, bare: false };
		for (const line of lines.slice(1)) {
			const space = line.indexOf(' ');
			const word = space === -1 ? line : line.slice(0, space);
			const rest = space === -1 ? '' : line.slice(space + 1);
			switch (word) {
				case 'HEAD': entry = { ...entry, head: rest }; break;
				case 'branch': entry = { ...entry, branch: rest }; break;
				case 'detached': entry = { ...entry, detached: true }; break;
				case 'bare': entry = { ...entry, bare: true }; break;
				case 'locked': entry = { ...entry, locked: rest }; break;
				case 'prunable': entry = { ...entry, prunable: rest }; break;
			}
		}
		entries.push(entry);
	}
	return entries;
}

const CONFLICTED = /^Applied patch to '(?<path>.+)' with conflicts\.$/;
const PATCH_FAILED = /^error: patch failed: (?<path>.+):\d+$/;
const FILE_FAILED = /^error: (?<path>.+?): (?:patch does not apply|already exists in working directory|already exists in index|does not exist in index|does not match index|No such file or directory)$/;

/** What `git apply` said on stderr, read for the paths it names. Each path once, in the order first seen. */
export function parseApplyOutput(stderr: string): ApplyOutput {
	const conflicted: string[] = [];
	const failed: string[] = [];
	const add = (list: string[], filePath: string | undefined) => {
		if (filePath && !list.includes(filePath)) {
			list.push(filePath);
		}
	};
	for (const raw of stderr.split(/\r?\n/)) {
		const line = raw.trimEnd();
		add(conflicted, CONFLICTED.exec(line)?.groups?.['path']);
		add(failed, PATCH_FAILED.exec(line)?.groups?.['path'] ?? FILE_FAILED.exec(line)?.groups?.['path']);
	}
	return { conflicted, failed };
}

export interface TouchedFile {
	readonly path: string;
	readonly kind: ChangeKind;
	/** From the numstat: a file git will not count lines of is not applied as text. */
	readonly binary?: boolean;
}

export interface ApplyInput {
	/** What the task changed, from `name-status` between the apply base and its HEAD. */
	readonly touched: readonly TouchedFile[];
	/** Paths `status --porcelain` lists in the workspace. */
	readonly dirtyOnDisk: ReadonlySet<string>;
	/** Paths open in an editor with unsaved changes. */
	readonly dirtyInEditor: ReadonlySet<string>;
	/** Paths that exist in the workspace right now. */
	readonly existsInMain: ReadonlySet<string>;
	/**
	 * Paths whose text in the workspace is exactly the text at the base this patch is against.
	 *
	 * Not the same question as "is it dirty". A task starts from the reader's files as they were,
	 * carried in and committed, so a file the reader had half-typed when they started it is dirty
	 * against `HEAD` and identical to the task's base - and refusing it would refuse the ordinary
	 * case, where somebody was in the middle of something when they delegated. After a first Apply
	 * the base moves to what that Apply wrote, and the same rule keeps its own output from reading
	 * as the reader's work.
	 */
	readonly unchangedSinceBase: ReadonlySet<string>;
}

export interface ApplyVerdict {
	readonly path: string;
	readonly because: string;
}

export interface ApplyPlan {
	readonly apply: string[];
	readonly refused: ApplyVerdict[];
	readonly skipped: ApplyVerdict[];
}

/** The one place the per-file reasons are written; the report reads them from here. */
export const APPLY_REASONS = {
	binary: 'binary files are not applied; Keep the branch has it',
	unsaved: 'you have unsaved changes in it',
	// Before the uncommitted check on purpose: a file the task made that is already in the
	// workspace is untracked there, which is "dirty" to git, and the nearer truth is the collision.
	alreadyThere: 'the task made it, but a file with that name is already in the workspace',
	uncommitted: 'it has changes in the workspace that are not committed',
	alreadyGone: 'it is already gone',
} as const;

/**
 * Which of the files a task touched may be written into the workspace, and why the rest may not.
 *
 * Decided per file, never for the task as a whole: a change of the reader's in one file is a
 * reason to leave that file alone and no reason at all to leave the other three. The reasons are
 * ordered by what the reader can do about them. A deletion of a file already gone is nothing to
 * do and is skipped rather than refused. A file the reader has open and unsaved is refused before
 * anything on disk is consulted, since disk is not where their change is. A file the task *made*
 * is refused by name when something already sits there, ahead of the plainer "not committed",
 * because an untracked file at that path is both and the first sentence says what happened. And a
 * file that is dirty on disk only because the previous Apply of this same task put it there is
 * not dirty in any sense that matters - that is the second Apply of a continued task, which is the
 * case this whole plan exists to let through.
 */
export function planApply(input: ApplyInput): ApplyPlan {
	const apply: string[] = [];
	const refused: ApplyVerdict[] = [];
	const skipped: ApplyVerdict[] = [];
	for (const file of input.touched) {
		if (file.kind === 'D' && !input.existsInMain.has(file.path)) {
			skipped.push({ path: file.path, because: APPLY_REASONS.alreadyGone });
		} else if (file.binary) {
			refused.push({ path: file.path, because: APPLY_REASONS.binary });
		} else if (input.dirtyInEditor.has(file.path)) {
			refused.push({ path: file.path, because: APPLY_REASONS.unsaved });
		} else if (file.kind === 'A' && input.existsInMain.has(file.path)) {
			refused.push({ path: file.path, because: APPLY_REASONS.alreadyThere });
		} else if (input.dirtyOnDisk.has(file.path) && !input.unchangedSinceBase.has(file.path)) {
			refused.push({ path: file.path, because: APPLY_REASONS.uncommitted });
		} else {
			apply.push(file.path);
		}
	}
	return { apply, refused, skipped };
}
