/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What git says about the reader's own repository, read as text: the diff, the messages, the branch.
//
// Everything here goes through the same `run` the background tasks spawn git with - an argv and no
// shell, `LC_ALL=C`, no terminal prompt, no hooks, a time limit and a cap on what it may print - and
// nothing here knows what an editor is, so the node tests run it against a real repository. Which
// repositories there are, and whether git may run in them at all, is `gitContext.ts`'s to say: this
// file is only ever handed a folder the git extension has already opened as one.

import * as fs from 'fs';
import * as path from 'path';
import {
	countedDiff, countedPatch, diffBetween, diffFrom, emptyTree, FilePatch, mergeBase, messagesFrom, messagesIn,
	newFilePatch, NotRead, recentMessages, remoteHead, remoteNames, splitPatch, stagedDiff, branchNames,
} from './pure/git';
import { parseNumstat } from './pure/tasks/gitPlan';
import type { GitRun, RunOptions } from './tasks/worktreeGit';

/** As much of `WorktreeGit` as this file uses; a test hands in the real one. */
export interface GitRunner {
	run(cwd: string, argv: readonly string[], options?: RunOptions): Promise<GitRun>;
	untrackedPaths(root: string): Promise<string[]>;
	verifyHead(cwd: string): Promise<string | undefined>;
}

/**
 * The most a diff may print before it is counted instead of read.
 *
 * Far more than any share of a prompt, which is tens of kilobytes: the fitter needs the whole diff to
 * choose what to show, and a diff of eight megabytes is a vendored folder or a regenerated asset,
 * where the names and the counts are all a model could use anyway.
 */
const MOST_DIFF_BYTES = 8 * 1024 * 1024;

/** A new file larger than this is named and not read. A model shown the first page of it is shown enough. */
const MOST_NEW_FILE_BYTES = 128 * 1024;

/** How many new files are read at most; the rest are named. A folder of fixtures dropped in is not forty reads. */
const MOST_NEW_FILES_READ = 40;

/** Where a byte of zero in the first stretch of a file says it is not text, as git itself decides. */
const BINARY_SNIFF_BYTES = 8000;

/** What a branch has on top of what it is measured against. */
export interface BranchChanges {
	/** The commit the branch left its base at. */
	readonly mergeBase: string;
	/** The messages of the commits since then, oldest first. */
	readonly commits: readonly string[];
	readonly files: readonly FilePatch[];
}

/** What committing now would take, and whether that is the staged changes or everything. */
export interface CommitChanges {
	readonly files: readonly FilePatch[];
	readonly staged: boolean;
}

/** The most commit messages a branch's description is written from. */
const MOST_BRANCH_COMMITS = 100;

export class GitText {

	constructor(private readonly git: GitRunner) { }

	/**
	 * Everything since the last commit, which is what `@git` and a review read: every tracked file
	 * against HEAD, staged or not, and the files git does not track yet as the diff adding them
	 * would show. In a repository with no commits yet, against a tree with nothing in it.
	 */
	async sinceLastCommit(root: string): Promise<FilePatch[]> {
		const [tracked, untracked] = await Promise.all([
			this.diff(root, diffFrom(await this.headOrEmpty(root))),
			this.untracked(root),
		]);
		return [...tracked, ...untracked];
	}

	/**
	 * What a commit made now would take: what is staged, where anything is. Where nothing is, the
	 * editor's smart commit takes every change - and the files git does not track yet as well,
	 * unless the reader has set it to take tracked files only, which `withUntracked` says.
	 */
	async forCommit(root: string, withUntracked: boolean): Promise<CommitChanges> {
		const staged = await this.diff(root, stagedDiff());
		if (staged.length > 0) {
			return { files: staged, staged: true };
		}
		const tracked = await this.diff(root, diffFrom(await this.headOrEmpty(root)));
		const untracked = withUntracked ? await this.untracked(root) : [];
		return { files: [...tracked, ...untracked], staged: false };
	}

	/** The last messages on this branch, newest first. None in a repository with no commits. */
	async recentMessages(root: string, most: number): Promise<string[]> {
		const ran = await this.git.run(root, recentMessages(most));
		return ran.code === 0 ? messagesFrom(ran.stdout.toString('utf8')) : [];
	}

	/** Where `origin/HEAD` points, every branch there is and every remote, for `baseFor` to choose from. */
	async branchRefs(root: string): Promise<{ remoteHead?: string; branches: string[]; remotes: string[] }> {
		const [head, names, remotes] = await Promise.all([
			this.git.run(root, remoteHead('origin')),
			this.git.run(root, branchNames()),
			this.git.run(root, remoteNames()),
		]);
		const pointed = head.code === 0 ? head.stdout.toString('utf8').trim() : '';
		const lines = (ran: GitRun) => ran.code === 0 ? ran.stdout.toString('utf8').split('\n').map(one => one.trim()).filter(one => one.length > 0) : [];
		return { ...(pointed ? { remoteHead: pointed } : {}), branches: lines(names), remotes: lines(remotes) };
	}

	/**
	 * What this branch has that `base` does not: the commits since the two parted, and what those
	 * commits changed. Measured from where they parted rather than from `base` as it is now, so
	 * work that landed on `main` since is not described as undone here. Nothing, where they share no
	 * history at all.
	 */
	async branch(root: string, base: string): Promise<BranchChanges | undefined> {
		const parted = await this.git.run(root, mergeBase(base, 'HEAD'));
		if (parted.code !== 0) {
			return undefined;
		}
		const from = parted.stdout.toString('utf8').trim();
		const [log, files] = await Promise.all([
			this.git.run(root, messagesIn(`${from}..HEAD`, MOST_BRANCH_COMMITS)),
			this.diff(root, diffBetween(from, 'HEAD')),
		]);
		return {
			mergeBase: from,
			commits: log.code === 0 ? messagesFrom(log.stdout.toString('utf8')) : [],
			files,
		};
	}

	/**
	 * A diff, split into files. One too large to read whole is counted instead, each file with its
	 * number of lines added and removed, so the model is still told what was touched and how much.
	 */
	private async diff(root: string, argv: readonly string[]): Promise<FilePatch[]> {
		let ran: GitRun;
		try {
			ran = await this.git.run(root, argv, { mostBytes: MOST_DIFF_BYTES });
		} catch {
			const counted = await this.git.run(root, countedDiff(argv));
			// A count that failed too is a failure, said as one: an empty list here was "nothing has
			// changed" to the model, about a diff too large to read.
			if (counted.code !== 0) {
				throw new Error(counted.stderr.trim() || `git diff --numstat exited ${counted.code}`);
			}
			return parseNumstat(counted.stdout.toString('utf8')).map(row => countedPatch(row.path, row.binary ? undefined : row.added, row.binary ? undefined : row.removed));
		}
		if (ran.code !== 0) {
			throw new Error(ran.stderr.trim() || `git diff exited ${ran.code}`);
		}
		return splitPatch(ran.stdout.toString('utf8'));
	}

	/** The files git does not track and does not ignore, as new-file diffs, the first few read. */
	private async untracked(root: string): Promise<FilePatch[]> {
		const paths = await this.git.untrackedPaths(root);
		return Promise.all(paths.map(async (one, at) => newFilePatch(one, at < MOST_NEW_FILES_READ ? await readNew(path.join(root, one)) : { unread: 'skipped' })));
	}

	/** HEAD, or before the first commit a tree with nothing in it - asked of git, since it depends on the hash the repository uses. */
	private async headOrEmpty(root: string): Promise<string> {
		if (await this.git.verifyHead(root)) {
			return 'HEAD';
		}
		const ran = await this.git.run(root, emptyTree(), { stdin: '' });
		return ran.stdout.toString('utf8').trim();
	}
}

/** A new file's text, or why it is not read: a zero byte near its start, more of it than is worth reading, a folder. */
async function readNew(filePath: string): Promise<string | NotRead> {
	try {
		// Not followed: git stores a link as the path it points at and shows that as its one line, and
		// following it would send whatever it points at - a key file in the home folder - to the model.
		const stat = await fs.promises.lstat(filePath);
		if (stat.isSymbolicLink()) {
			return await fs.promises.readlink(filePath);
		}
		if (stat.isDirectory()) {
			// What git lists for a repository of its own inside this one.
			return { unread: 'folder' };
		}
		if (!stat.isFile()) {
			return { unread: 'binary' };
		}
		if (stat.size > MOST_NEW_FILE_BYTES) {
			return { unread: 'large' };
		}
		const bytes = await fs.promises.readFile(filePath);
		if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
			return { unread: 'binary' };
		}
		return bytes.toString('utf8');
	} catch {
		// Gone between the listing and the read, or not ours to read. Named, not shown.
		return { unread: 'binary' };
	}
}
