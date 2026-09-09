/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Git, spawned, for the worktree a background task works in.
//
// Every call is `spawn(git, argv)` with an argument list from `pure/tasks/gitPlan` and never a
// shell: a path with a space in it, a branch with a quote in it and a Windows drive letter are
// all one argument each and nothing here can become a second command. The git extension's own
// `Repository.createWorktree` is deliberately not used - it fires its setup without awaiting it
// and shows a modal when a dirty worktree is removed, and a background task can do neither.
//
// The environment every call gets is small and the same: no terminal prompt (a credential
// question with nobody to answer it hangs the task), no optional locks (a `status` must not
// stop the reader's own git in the main checkout), and `LC_ALL=C` so the sentences parsed
// below are the ones git prints in English. The hooks folder from `baseArgs` is on every call,
// and it is because `post-checkout` runs inside `worktree add` - measured: a hook that touched a
// file in the new checkout left it there, and with the folder pointed at an empty one it did not.
//
// Two things about where files are, both measured. git prints **real** paths in `worktree list`
// and `--show-toplevel`, so a path this class is handed is put through `realpath` before it is
// compared with anything git said - on this Mac `/tmp` is `/private/tmp` - and `samePath` is
// the only comparison used. And a worktree's admin dir is found by reading the `gitdir` file in
// each entry under `<common dir>/worktrees/` and matching the path written there, never by
// rebuilding it from the folder's basename: git suffixes a name that is already taken, and the
// common dir is not `<root>/.git` when the open folder is itself a worktree.
//
// One more, found by driving it: a `worktree add` that fails after the branch is made - a smudge
// filter that is not installed is enough - leaves the branch behind with no folder. So a branch
// this class made for an add that then failed is deleted before the failure is reported, and
// one it did not make is never touched.

import { ChildProcess, spawn as nodeSpawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as plan from '../pure/tasks/gitPlan';
import { NameStatusRow, NumstatRow, parseNameStatus, parseNumstat, parsePorcelain, parseWorktreeList, PorcelainEntry, WorktreeEntry } from '../pure/tasks/gitPlan';

const fsp = fs.promises;

/** The provenance file in a worktree's admin dir. The same name as `MARKER_FILE` in `pure/tasks/naming.ts`. */
export const MARKER_FILE = 'nexus-task.json';

const DEFAULT_TIMEOUT_MS = 60_000;
/** For the calls that walk a whole checkout - `worktree add`, `worktree remove`, the carry-in. */
const LONG_TIMEOUT_MS = 10 * 60_000;
const MOST_OUTPUT_BYTES = 64 * 1024 * 1024;
/** A patch of the reader's uncommitted changes, which may hold binaries. */
const MOST_PATCH_BYTES = 256 * 1024 * 1024;
const MOST_STDERR_CHARS = 64 * 1024;
const MOST_MESSAGE_CHARS = 600;

export interface GitRun {
	/** `null` when git was killed rather than exiting. */
	readonly code: number | null;
	/** Bytes, because a `--binary` diff is not text. */
	readonly stdout: Buffer;
	readonly stderr: string;
}

export interface RunOptions {
	readonly timeoutMs?: number;
	readonly mostBytes?: number;
	readonly stdin?: Buffer | string;
	/** Added to the call's environment, over the class's own. */
	readonly env?: NodeJS.ProcessEnv;
}

/** As much of `child_process.spawn` as this class uses; a test hands in a wrapper. */
export type SpawnLike = (command: string, args: readonly string[], options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly windowsHide: boolean }) => ChildProcess;

export interface WorktreeGitOptions {
	readonly gitPath: string;
	/** An empty folder; `core.hooksPath` points here on every call. */
	readonly hooksDir: string;
	/** The whole environment git runs with; `process.env` when not given. */
	readonly env?: NodeJS.ProcessEnv;
	readonly spawn?: SpawnLike;
}

export interface CarriedIn {
	/** Tracked files that differed from HEAD, staged or not. */
	readonly tracked: number;
	/** Untracked, non-ignored files copied byte for byte. */
	readonly untracked: number;
}

export interface Committed {
	/** False when there was nothing to commit; `head` is then the commit already there. */
	readonly committed: boolean;
	readonly head: string;
}

export interface Merged {
	readonly text: string;
	/** True when the text carries conflict markers. */
	readonly conflicted: boolean;
}

/** A worktree of the repository whose admin dir carries a Nexus marker. */
export interface MarkedWorktree {
	readonly path: string;
	readonly adminDir: string;
	readonly marker: string;
	readonly head: string;
	readonly branch?: string;
	readonly prunable?: string;
}

/** A git call that did not do what was asked, with what git said about it. */
export class GitError extends Error {
	constructor(readonly argv: readonly string[], readonly code: number | null, readonly stderr: string) {
		super(describeFailure(argv, code, stderr));
		this.name = 'GitError';
	}
}

function describeFailure(argv: readonly string[], code: number | null, stderr: string): string {
	const words = argv.filter(one => !one.startsWith('-')).slice(0, 2).join(' ');
	const said = stderr.trim().slice(0, MOST_MESSAGE_CHARS);
	const how = code === null ? 'did not finish' : `exited ${code}`;
	return `git ${words} ${how}${said ? `: ${said}` : ''}`;
}

function kill(child: ChildProcess): void {
	try {
		child.kill(process.platform === 'win32' ? undefined : 'SIGKILL');
	} catch {
		// Already gone, which is what was wanted.
	}
}

function splitNul(text: string): string[] {
	const parts = text.split('\0');
	if (parts.length && parts[parts.length - 1] === '') {
		parts.pop();
	}
	return parts;
}

async function exists(filePath: string): Promise<boolean> {
	try {
		await fsp.lstat(filePath);
		return true;
	} catch {
		return false;
	}
}

/** A form of a path that two spellings of the same place agree on: real where it exists, resolved where it does not, case-folded on Windows. */
async function comparable(filePath: string): Promise<string> {
	let real: string;
	try {
		real = await fsp.realpath(filePath);
	} catch {
		real = path.resolve(filePath);
	}
	const trimmed = real.length > 1 ? real.replace(/[\\/]+$/, '') : real;
	return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

/** Runs one function with a scratch folder that is removed whatever happens inside it. */
async function withScratch<T>(work: (dir: string) => Promise<T>): Promise<T> {
	const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'nexus-git-'));
	try {
		return await work(dir);
	} finally {
		await fsp.rm(dir, { recursive: true, force: true });
	}
}

export class WorktreeGit {

	private readonly gitPath: string;
	private readonly hooksDir: string;
	private readonly env: NodeJS.ProcessEnv;
	private readonly spawn: SpawnLike;

	constructor(options: WorktreeGitOptions) {
		this.gitPath = options.gitPath;
		this.hooksDir = options.hooksDir;
		this.env = options.env ?? process.env;
		this.spawn = options.spawn ?? nodeSpawn;
	}

	/**
	 * One git call. Resolves with whatever git did, including a non-zero exit; rejects only where
	 * git could not be run, ran out of time, or printed more than the caller allowed for.
	 */
	run(cwd: string, argv: readonly string[], options: RunOptions = {}): Promise<GitRun> {
		const args = [...plan.baseArgs(this.hooksDir), ...argv];
		const env: NodeJS.ProcessEnv = { ...this.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', ...options.env };
		const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		const mostBytes = options.mostBytes ?? MOST_OUTPUT_BYTES;
		return new Promise<GitRun>((resolve, reject) => {
			let child: ChildProcess;
			try {
				child = this.spawn(this.gitPath, args, { cwd, env, windowsHide: true });
			} catch (error) {
				reject(new GitError(argv, null, error instanceof Error ? error.message : String(error)));
				return;
			}
			const chunks: Buffer[] = [];
			let bytes = 0;
			let stderr = '';
			let cut: string | undefined;
			let settled = false;
			const timer = setTimeout(() => {
				cut = `did not finish within ${Math.round(timeoutMs / 1000)} s`;
				kill(child);
			}, timeoutMs);
			const finish = (outcome: () => void) => {
				if (settled) {
					return;
				}
				settled = true;
				clearTimeout(timer);
				outcome();
			};
			child.stdout?.on('data', (chunk: Buffer) => {
				if (cut) {
					return;
				}
				if (bytes + chunk.length > mostBytes) {
					cut = `printed more than ${mostBytes} bytes`;
					kill(child);
					return;
				}
				chunks.push(chunk);
				bytes += chunk.length;
			});
			child.stderr?.on('data', (chunk: Buffer) => {
				if (stderr.length < MOST_STDERR_CHARS) {
					stderr += chunk.toString('utf8');
				}
			});
			child.on('error', error => finish(() => reject(new GitError(argv, null, error.message))));
			child.on('close', code => finish(() => cut
				? reject(new GitError(argv, code, cut))
				: resolve({ code, stdout: Buffer.concat(chunks), stderr })));
			if (child.stdin) {
				child.stdin.on('error', () => { /* git closed its end first, which is its business */ });
				child.stdin.end(options.stdin);
			}
		});
	}

	private async ok(cwd: string, argv: readonly string[], options?: RunOptions): Promise<GitRun> {
		const ran = await this.run(cwd, argv, options);
		if (ran.code !== 0) {
			throw new GitError(argv, ran.code, ran.stderr);
		}
		return ran;
	}

	private async text(cwd: string, argv: readonly string[], options?: RunOptions): Promise<string> {
		return (await this.ok(cwd, argv, options)).stdout.toString('utf8').trim();
	}

	/** What `git --version` says after the words `git version`, or nothing where git could not be run. */
	async version(): Promise<string | undefined> {
		try {
			const said = await this.text(os.tmpdir(), plan.version());
			return said.startsWith('git version ') ? said.slice('git version '.length) : said;
		} catch {
			return undefined;
		}
	}

	/** The root of the repository `cwd` is in, or nothing where it is not in one. */
	async topLevel(cwd: string): Promise<string | undefined> {
		const ran = await this.run(cwd, plan.topLevel());
		return ran.code === 0 ? path.resolve(ran.stdout.toString('utf8').trim()) : undefined;
	}

	/** The path with every link followed, which is the form git prints. */
	async realRoot(filePath: string): Promise<string> {
		return fsp.realpath(filePath);
	}

	async samePath(a: string, b: string): Promise<boolean> {
		return (await comparable(a)) === (await comparable(b));
	}

	/** The HEAD commit, or nothing in a repository with no commits yet. */
	async verifyHead(cwd: string): Promise<string | undefined> {
		const ran = await this.run(cwd, plan.verifyHead());
		return ran.code === 0 ? ran.stdout.toString('utf8').trim() : undefined;
	}

	/** Where the repository's admin dirs live, absolute and real. */
	async commonDir(cwd: string): Promise<string> {
		const said = await this.text(cwd, plan.commonDir());
		const resolved = path.resolve(cwd, said);
		try {
			return await fsp.realpath(resolved);
		} catch {
			return resolved;
		}
	}

	/** A file check rather than a git call: a `.gitmodules` at the root is what makes a second checkout experimental. */
	async hasSubmodules(root: string): Promise<boolean> {
		return exists(path.join(root, '.gitmodules'));
	}

	async status(cwd: string, paths: readonly string[] = []): Promise<PorcelainEntry[]> {
		return parsePorcelain((await this.ok(cwd, plan.status(paths))).stdout.toString('utf8'));
	}

	/** Whether the repository knows who commits in it; without both halves a commit gets the fallback identity. */
	async hasIdentity(cwd: string): Promise<boolean> {
		const name = await this.run(cwd, plan.identity('user.name'));
		const email = await this.run(cwd, plan.identity('user.email'));
		return name.code === 0 && email.code === 0;
	}

	/** Everything that differs from HEAD, staged or not, as a binary-safe patch. Empty when nothing does. */
	async diffFromHead(root: string): Promise<Buffer> {
		return (await this.ok(root, plan.diffFromHead(), { mostBytes: MOST_PATCH_BYTES, timeoutMs: LONG_TIMEOUT_MS })).stdout;
	}

	async untrackedPaths(root: string): Promise<string[]> {
		return splitNul((await this.ok(root, plan.untracked())).stdout.toString('utf8'));
	}

	async ignoredPaths(root: string): Promise<string[]> {
		return splitNul((await this.ok(root, plan.ignored(), { timeoutMs: LONG_TIMEOUT_MS })).stdout.toString('utf8'));
	}

	/**
	 * Makes the worktree on a new branch at HEAD.
	 *
	 * `GIT_LFS_SKIP_SMUDGE` so a checkout of a repository with LFS files cannot fail on a filter
	 * that is not installed - the files are pointers in the copy, and the caller says so. A failure
	 * after the branch was made leaves no branch behind; a branch that existed before the call is
	 * never deleted, whatever happened.
	 */
	async addWorktree(root: string, worktreePath: string, branch: string): Promise<void> {
		const hadBranch = await this.branchExists(root, branch);
		const argv = plan.addWorktree(worktreePath, branch);
		const ran = await this.run(root, argv, { env: { GIT_LFS_SKIP_SMUDGE: '1' }, timeoutMs: LONG_TIMEOUT_MS });
		if (ran.code === 0) {
			return;
		}
		if (!hadBranch && !(await exists(worktreePath)) && await this.branchExists(root, branch)) {
			await this.run(root, plan.deleteBranch(branch));
		}
		throw new GitError(argv, ran.code, ran.stderr);
	}

	private async listed(root: string, worktreePath: string): Promise<WorktreeEntry | undefined> {
		for (const entry of await this.listWorktrees(root)) {
			if (await this.samePath(entry.path, worktreePath)) {
				return entry;
			}
		}
		return undefined;
	}

	/** Every admin dir under the common dir, with the worktree its `gitdir` file names. */
	private async adminEntries(root: string): Promise<{ dir: string; worktree: string }[]> {
		const base = path.join(await this.commonDir(root), 'worktrees');
		let names: string[];
		try {
			names = await fsp.readdir(base);
		} catch {
			return [];
		}
		const entries: { dir: string; worktree: string }[] = [];
		for (const name of names) {
			try {
				const gitdir = (await fsp.readFile(path.join(base, name, 'gitdir'), 'utf8')).trim();
				entries.push({ dir: path.join(base, name), worktree: path.dirname(gitdir) });
			} catch {
				// Not an admin dir, or one git is halfway through making.
			}
		}
		return entries;
	}

	/** The admin dir of a registered worktree, or nothing where the path is not one of this repository's. */
	async adminDirOf(root: string, worktreePath: string): Promise<string | undefined> {
		const entry = await this.listed(root, worktreePath);
		if (!entry) {
			return undefined;
		}
		for (const admin of await this.adminEntries(root)) {
			if (await this.samePath(admin.worktree, entry.path)) {
				return admin.dir;
			}
		}
		return undefined;
	}

	async writeMarker(root: string, worktreePath: string, text: string): Promise<void> {
		const adminDir = await this.adminDirOf(root, worktreePath);
		if (!adminDir) {
			throw new Error(`${worktreePath} is not a worktree of ${root}, so there is nowhere to mark it`);
		}
		await fsp.writeFile(path.join(adminDir, MARKER_FILE), text, 'utf8');
	}

	async readMarker(root: string, worktreePath: string): Promise<string | undefined> {
		const adminDir = await this.adminDirOf(root, worktreePath);
		if (!adminDir) {
			return undefined;
		}
		try {
			return await fsp.readFile(path.join(adminDir, MARKER_FILE), 'utf8');
		} catch {
			return undefined;
		}
	}

	/**
	 * Copies the reader's uncommitted work into the worktree: tracked changes as one patch, untracked
	 * files byte for byte (a link as a link). Nothing in the main checkout is touched. A patch that
	 * will not apply is a `GitError` carrying git's own reason, and the caller takes the worktree down.
	 */
	async carryIn(root: string, worktree: string): Promise<CarriedIn> {
		const entries = await this.status(root);
		const untracked = entries.filter(one => one.index === '?' && one.worktree === '?').map(one => one.path);
		const tracked = entries.length - untracked.length;
		if (tracked > 0) {
			const patch = await this.diffFromHead(root);
			if (patch.length > 0) {
				const applied = await this.applyPatch(worktree, patch);
				if (applied.code !== 0) {
					throw new GitError(plan.applyPatch('<your uncommitted changes>'), applied.code, applied.stderr);
				}
			}
		}
		for (const relative of untracked) {
			const source = path.join(root, relative);
			const target = path.join(worktree, relative);
			await fsp.mkdir(path.dirname(target), { recursive: true });
			const stat = await fsp.lstat(source);
			if (stat.isSymbolicLink()) {
				await fsp.symlink(await fsp.readlink(source), target);
			} else {
				await fsp.copyFile(source, target);
			}
		}
		return { tracked, untracked: untracked.length };
	}

	/** `add -A`, then a commit only where that left something to commit. */
	async commitAll(worktree: string, message: string): Promise<Committed> {
		await this.ok(worktree, plan.addAll(), { timeoutMs: LONG_TIMEOUT_MS });
		if (!(await this.status(worktree)).length) {
			return { committed: false, head: await this.head(worktree) };
		}
		const needsIdentity = !(await this.hasIdentity(worktree));
		await this.ok(worktree, plan.commit(message, needsIdentity));
		return { committed: true, head: await this.head(worktree) };
	}

	async head(cwd: string): Promise<string> {
		return this.text(cwd, plan.head());
	}

	async numstat(worktree: string, base: string): Promise<NumstatRow[]> {
		return parseNumstat((await this.ok(worktree, plan.numstat(base))).stdout.toString('utf8'));
	}

	async nameStatus(worktree: string, base: string): Promise<NameStatusRow[]> {
		return parseNameStatus((await this.ok(worktree, plan.nameStatus(base))).stdout.toString('utf8'));
	}

	async patchBetween(worktree: string, base: string, paths: readonly string[] = []): Promise<Buffer> {
		return (await this.ok(worktree, plan.patchBetween(base, paths), { mostBytes: MOST_PATCH_BYTES })).stdout;
	}

	/** The bytes of one file at one commit. */
	async show(worktree: string, ref: string, filePath: string): Promise<Buffer> {
		return (await this.ok(worktree, plan.show(ref, filePath))).stdout;
	}

	/** Whether the patch would land on the working tree, with what git said about the files it would not land on. */
	async checkPatch(root: string, patch: Buffer): Promise<GitRun> {
		return withScratch(async dir => {
			const file = path.join(dir, 'patch.diff');
			await fsp.writeFile(file, patch);
			return this.run(root, plan.checkPatch(file));
		});
	}

	/** Applies to the working tree only - nothing is staged, so one undo in the editor takes it back. */
	async applyPatch(root: string, patch: Buffer): Promise<GitRun> {
		return withScratch(async dir => {
			const file = path.join(dir, 'patch.diff');
			await fsp.writeFile(file, patch);
			return this.run(root, plan.applyPatch(file), { timeoutMs: LONG_TIMEOUT_MS });
		});
	}

	/** A three-way merge of one file's text; the markers name `yours` and `task`. */
	async mergeFile(oursText: string, baseText: string, theirsText: string): Promise<Merged> {
		return withScratch(async dir => {
			const ours = path.join(dir, 'ours');
			const base = path.join(dir, 'base');
			const theirs = path.join(dir, 'theirs');
			await Promise.all([fsp.writeFile(ours, oursText, 'utf8'), fsp.writeFile(base, baseText, 'utf8'), fsp.writeFile(theirs, theirsText, 'utf8')]);
			const argv = plan.mergeFile(ours, base, theirs);
			const ran = await this.run(dir, argv);
			// git: the exit code is the number of conflicts, capped at 127, and negative on error.
			if (ran.code === null || ran.code < 0 || ran.code > 127) {
				throw new GitError(argv, ran.code, ran.stderr);
			}
			return { text: ran.stdout.toString('utf8'), conflicted: ran.code > 0 };
		});
	}

	/** Removes the folder and the registration; the branch stays. `--force` covers what is untracked or ignored in it. */
	async removeWorktree(root: string, worktreePath: string): Promise<void> {
		await this.ok(root, plan.removeWorktree(worktreePath), { timeoutMs: LONG_TIMEOUT_MS });
	}

	async deleteBranch(root: string, name: string): Promise<void> {
		await this.ok(root, plan.deleteBranch(name));
	}

	async listWorktrees(root: string): Promise<WorktreeEntry[]> {
		return parseWorktreeList((await this.ok(root, plan.listWorktrees())).stdout.toString('utf8'));
	}

	async branchExists(root: string, name: string): Promise<boolean> {
		return (await this.run(root, plan.branchExists(name))).code === 0;
	}

	/**
	 * Every worktree of the repository whose admin dir carries a Nexus marker, listed or prunable.
	 * A worktree without one was made by somebody else and is not in the answer, so nothing that
	 * reads this can ever act on it.
	 */
	async orphanWorktrees(root: string): Promise<MarkedWorktree[]> {
		const found: MarkedWorktree[] = [];
		const admins = await this.adminEntries(root);
		for (const entry of (await this.listWorktrees(root)).slice(1)) {
			for (const admin of admins) {
				if (!(await this.samePath(admin.worktree, entry.path))) {
					continue;
				}
				let marker: string;
				try {
					marker = await fsp.readFile(path.join(admin.dir, MARKER_FILE), 'utf8');
				} catch {
					break;
				}
				found.push({
					path: entry.path, adminDir: admin.dir, marker, head: entry.head,
					...(entry.branch !== undefined ? { branch: entry.branch } : {}),
					...(entry.prunable !== undefined ? { prunable: entry.prunable } : {}),
				});
				break;
			}
		}
		return found;
	}
}
