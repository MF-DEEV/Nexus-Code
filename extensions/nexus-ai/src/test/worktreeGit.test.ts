/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// One of the two tests in this extension that run real git (the other is `gitText.test.ts`), on a
// real repository made under the temporary folder and removed after every case. The reader's own
// git configuration is kept out of it - `GIT_CONFIG_GLOBAL` names an empty file,
// `GIT_CONFIG_NOSYSTEM` is set and `HOME` is the temporary folder - because an `autocrlf`, a
// `gpgsign` or a `hooksPath` in somebody's dotfiles would otherwise decide what these cases see.
// Where there is no git at all the suite says so and skips, rather than failing a machine for a
// tool it does not have.

import * as assert from 'assert';
import { spawn as nodeSpawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { planApply } from '../pure/tasks/gitPlan';
import { GitError, MARKER_FILE, SpawnLike, WorktreeGit } from '../tasks/worktreeGit';

const fsp = fs.promises;

const GIT = process.env['NEXUS_TEST_GIT'] ?? 'git';

const A_ONE = 'export function total() {\n\treturn 0;\n}\n';
const A_TWO = 'export function total(prices: number[]) {\n\treturn 0;\n}\n';
const A_DIRTY = '// still thinking about this\nexport function total(prices: number[]) {\n\treturn 0;\n}\n';
const A_TASK = 'export function total(prices: number[]) {\n\tconst sum = prices.reduce((all, one) => all + one, 0);\n\treturn sum;\n}\n';
const A_TASK_MORE = A_TASK + 'export const VERSION = 2;\n';

/** A fake `git-lfs` smudge: passes the pointer through where the skip variable is set, as the real one does, and fails otherwise. */
const FAKE_SMUDGE = 'sh -c \'[ "$GIT_LFS_SKIP_SMUDGE" = "1" ] && exec cat; exit 1\'';

suite('Nexus AI - git behind a background task', function () {

	let tmp: string;
	let root: string;
	let hooksDir: string;
	let env: NodeJS.ProcessEnv;
	let git: WorktreeGit;

	async function write(base: string, relative: string, text: string): Promise<void> {
		const file = path.join(base, relative);
		await fsp.mkdir(path.dirname(file), { recursive: true });
		await fsp.writeFile(file, text, 'utf8');
	}

	async function read(base: string, relative: string): Promise<string> {
		return fsp.readFile(path.join(base, relative), 'utf8');
	}

	async function ok(cwd: string, argv: readonly string[]): Promise<string> {
		const ran = await git.run(cwd, argv);
		assert.strictEqual(ran.code, 0, `git ${argv.join(' ')}: ${ran.stderr}`);
		return ran.stdout.toString('utf8').trim();
	}

	/** git as the reader would run it - no hooks folder, no skip variable - to show a fixture bites. */
	function plain(cwd: string, argv: readonly string[]): Promise<{ code: number | null; stderr: string }> {
		return new Promise(resolve => {
			const child = nodeSpawn(GIT, argv, { cwd, env: { ...env, GIT_TERMINAL_PROMPT: '0' }, windowsHide: true });
			let stderr = '';
			child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
			child.on('close', code => resolve({ code, stderr }));
		});
	}

	function statusLines(entries: readonly { index: string; worktree: string; path: string }[]): string[] {
		return entries.map(one => `${one.index}${one.worktree} ${one.path}`).sort();
	}

	async function worktree(name: string): Promise<{ wt: string; base: string }> {
		const wt = path.join(tmp, `wt-${name}`);
		await git.addWorktree(root, wt, `nexus/${name}-abc123`);
		await git.carryIn(root, wt);
		const { head } = await git.commitAll(wt, 'nexus: base');
		return { wt, base: head };
	}

	suiteSetup(async function () {
		const version = await new WorktreeGit({ gitPath: GIT, hooksDir: os.tmpdir() }).version();
		if (!version) {
			console.log(`    skipped: \`${GIT} --version\` did not answer, so there is no git to drive`);
			this.skip();
		}
	});

	setup(async () => {
		tmp = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'nexus-wt-')));
		hooksDir = path.join(tmp, 'no-hooks');
		await fsp.mkdir(hooksDir);
		const globalConfig = path.join(tmp, 'gitconfig');
		await fsp.writeFile(globalConfig, '');
		env = {
			...process.env,
			GIT_CONFIG_GLOBAL: globalConfig,
			GIT_CONFIG_NOSYSTEM: '1',
			HOME: tmp,
			XDG_CONFIG_HOME: path.join(tmp, 'xdg'),
			GIT_AUTHOR_NAME: 'Nexus Test',
			GIT_AUTHOR_EMAIL: 'test@nexus.local',
			GIT_COMMITTER_NAME: 'Nexus Test',
			GIT_COMMITTER_EMAIL: 'test@nexus.local',
		};
		git = new WorktreeGit({ gitPath: GIT, hooksDir, env });
		root = path.join(tmp, 'repo');
		await fsp.mkdir(root);
		await ok(root, ['init', '-q']);
		await ok(root, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
		await write(root, 'src/a.ts', A_ONE);
		await write(root, 'README.md', 'hello\n');
		await ok(root, ['add', '-A']);
		await ok(root, ['commit', '-q', '-m', 'one']);
		await write(root, 'src/a.ts', A_TWO);
		await ok(root, ['add', '-A']);
		await ok(root, ['commit', '-q', '-m', 'two']);
	});

	teardown(async () => {
		await fsp.rm(tmp, { recursive: true, force: true });
	});

	test('a repository is told from a folder, an empty one from one with commits, and a link from its target', async () => {
		const plainFolder = path.join(tmp, 'plain');
		const emptyRepo = path.join(tmp, 'empty');
		const link = path.join(tmp, 'link-to-repo');
		await fsp.mkdir(plainFolder);
		await fsp.mkdir(emptyRepo);
		await ok(emptyRepo, ['init', '-q']);
		await fsp.symlink(root, link, process.platform === 'win32' ? 'junction' : 'dir');
		assert.deepStrictEqual({
			fromSubfolder: await git.samePath(await git.topLevel(path.join(root, 'src')) ?? '', root),
			notARepo: await git.topLevel(plainFolder),
			headOfEmpty: await git.verifyHead(emptyRepo),
			headOfRepo: (await git.verifyHead(root))?.length,
			realRootOfLink: await git.realRoot(link),
			linkIsSame: await git.samePath(link, root),
			commonDir: await git.commonDir(root),
		}, {
			fromSubfolder: true,
			notARepo: undefined,
			headOfEmpty: undefined,
			headOfRepo: 40,
			realRootOfLink: root,
			linkIsSame: true,
			commonDir: path.join(root, '.git'),
		});
	});

	test('a worktree starts from the files as they are, uncommitted changes and all, and the main checkout is untouched', async () => {
		await write(root, 'src/a.ts', A_DIRTY);
		await write(root, 'src/staged.ts', 'export const staged = 1;\n');
		await ok(root, ['add', 'src/staged.ts']);
		await write(root, 'notes.txt', 'untracked\n');
		const wt = path.join(tmp, 'wt-one');
		await git.addWorktree(root, wt, 'nexus/one-abc123');
		const carried = await git.carryIn(root, wt);
		const committed = await git.commitAll(wt, 'nexus: base');
		assert.deepStrictEqual({
			carried,
			committed: committed.committed,
			a: await read(wt, 'src/a.ts'),
			staged: await read(wt, 'src/staged.ts'),
			notes: await read(wt, 'notes.txt'),
			cleanAfter: (await git.status(wt)).length,
			mainStillDirty: statusLines(await git.status(root)),
			commits: await ok(wt, ['rev-list', '--count', 'HEAD']),
			subject: await ok(wt, ['log', '-1', '--format=%s']),
			baseIsHead: committed.head === await git.head(wt),
		}, {
			carried: { tracked: 2, untracked: 1 },
			committed: true,
			a: A_DIRTY,
			staged: 'export const staged = 1;\n',
			notes: 'untracked\n',
			cleanAfter: 0,
			mainStillDirty: [' M src/a.ts', '?? notes.txt', 'A  src/staged.ts'],
			commits: '3',
			subject: 'nexus: base',
			baseIsHead: true,
		});
	});

	test('a clean checkout carries nothing and commits nothing', async () => {
		const wt = path.join(tmp, 'wt-clean');
		await git.addWorktree(root, wt, 'nexus/clean-abc123');
		const carried = await git.carryIn(root, wt);
		const committed = await git.commitAll(wt, 'nexus: base');
		assert.deepStrictEqual({ carried, committed: committed.committed, head: committed.head === await git.head(root) }, {
			carried: { tracked: 0, untracked: 0 }, committed: false, head: true,
		});
	});

	test('the marker is written into the admin dir git keeps for the worktree, and read back from it', async () => {
		const { wt } = await worktree('two');
		await git.writeMarker(root, wt, '{"format":1,"task":"t2"}');
		const adminDir = await git.adminDirOf(root, wt);
		assert.deepStrictEqual({
			marker: await git.readMarker(root, wt),
			under: adminDir ? path.relative(await git.commonDir(root), adminDir).split(path.sep)[0] : undefined,
			file: adminDir ? fs.existsSync(path.join(adminDir, MARKER_FILE)) : false,
			notAWorktree: await git.adminDirOf(root, path.join(tmp, 'nowhere')),
			unmarked: await git.readMarker(root, root),
		}, {
			marker: '{"format":1,"task":"t2"}',
			under: 'worktrees',
			file: true,
			notAWorktree: undefined,
			unmarked: undefined,
		});
	});

	test('a turn committed in the worktree is counted against the base', async () => {
		const { wt, base } = await worktree('three');
		await write(wt, 'src/a.ts', A_TASK);
		await write(wt, 'src/new.ts', 'export const fresh = true;\n');
		const committed = await git.commitAll(wt, 'nexus: turn 1');
		assert.deepStrictEqual({
			committed: committed.committed,
			numstat: await git.numstat(wt, base),
			nameStatus: await git.nameStatus(wt, base),
			again: (await git.commitAll(wt, 'nexus: turn 2')).committed,
		}, {
			committed: true,
			numstat: [{ path: 'src/a.ts', added: 2, removed: 1, binary: false }, { path: 'src/new.ts', added: 1, removed: 0, binary: false }],
			nameStatus: [{ path: 'src/a.ts', kind: 'M' }, { path: 'src/new.ts', kind: 'A' }],
			again: false,
		});
	});

	test('show reads a file as it was at the base, after the worktree has moved on', async () => {
		const { wt, base } = await worktree('four');
		await write(wt, 'src/a.ts', A_TASK);
		await git.commitAll(wt, 'nexus: turn 1');
		assert.deepStrictEqual({
			atBase: (await git.show(wt, base, 'src/a.ts')).toString('utf8'),
			atHead: (await git.show(wt, 'HEAD', 'src/a.ts')).toString('utf8'),
		}, { atBase: A_TWO, atHead: A_TASK });
	});

	test('a patch between the base and the turn lands on a clean main checkout, unstaged', async () => {
		const { wt, base } = await worktree('five');
		await write(wt, 'src/a.ts', A_TASK);
		await git.commitAll(wt, 'nexus: turn 1');
		const patch = await git.patchBetween(wt, base);
		const checked = await git.checkPatch(root, patch);
		const applied = await git.applyPatch(root, patch);
		assert.deepStrictEqual({
			checked: checked.code,
			applied: applied.code,
			text: await read(root, 'src/a.ts'),
			status: statusLines(await git.status(root)),
			staged: await ok(root, ['diff', '--cached', '--name-only']),
		}, { checked: 0, applied: 0, text: A_TASK, status: [' M src/a.ts'], staged: '' });
	});

	test('the check refuses a main checkout whose touched file was changed, and names the file', async () => {
		const { wt, base } = await worktree('six');
		await write(wt, 'src/a.ts', A_TASK);
		await git.commitAll(wt, 'nexus: turn 1');
		const patch = await git.patchBetween(wt, base);
		await write(root, 'src/a.ts', A_DIRTY);
		const checked = await git.checkPatch(root, patch);
		assert.deepStrictEqual({
			refused: checked.code !== 0,
			named: checked.stderr.includes('src/a.ts'),
			untouched: await read(root, 'src/a.ts'),
		}, { refused: true, named: true, untouched: A_DIRTY });
	});

	test('merge-file: changes to different lines merge clean, the same line leaves markers named yours and task', async () => {
		const base = 'line1\nline2\nline3\n';
		const clean = await git.mergeFile('A\nline2\nline3\n', base, 'line1\nline2\nC\n');
		const conflict = await git.mergeFile('line1\nX\nline3\n', base, 'line1\nY\nline3\n');
		assert.deepStrictEqual({ clean, conflict }, {
			clean: { text: 'A\nline2\nC\n', conflicted: false },
			conflict: { text: 'line1\n<<<<<<< yours\nX\n=======\nY\n>>>>>>> task\nline3\n', conflicted: true },
		});
	});

	test('a second Apply of a continued task is measured from the first, and lands on what the first left', async () => {
		const { wt, base } = await worktree('eight');
		await write(wt, 'src/a.ts', A_TASK);
		await git.commitAll(wt, 'nexus: turn 1');
		await git.applyPatch(root, await git.patchBetween(wt, base));
		const appliedHead = await git.head(wt);
		await write(wt, 'src/a.ts', A_TASK_MORE);
		await git.commitAll(wt, 'nexus: turn 2');
		// What the manager works out before the second Apply: the file is dirty in the main
		// checkout, and dirty only because the first Apply wrote it.
		const dirtyOnDisk = new Set((await git.status(root, ['src/a.ts'])).map(one => one.path));
		const unchangedSinceBase = new Set<string>();
		if ((await git.show(wt, appliedHead, 'src/a.ts')).toString('utf8') === await read(root, 'src/a.ts')) {
			unchangedSinceBase.add('src/a.ts');
		}
		const plan = planApply({
			touched: await git.nameStatus(wt, appliedHead), dirtyOnDisk, dirtyInEditor: new Set(), existsInMain: new Set(['src/a.ts']), unchangedSinceBase,
		});
		const patch = await git.patchBetween(wt, appliedHead, plan.apply);
		const checked = await git.checkPatch(root, patch);
		const applied = await git.applyPatch(root, patch);
		assert.deepStrictEqual({
			plan,
			checked: checked.code,
			applied: applied.code,
			text: await read(root, 'src/a.ts'),
			staged: await ok(root, ['diff', '--cached', '--name-only']),
		}, {
			plan: { apply: ['src/a.ts'], refused: [], skipped: [] },
			checked: 0,
			applied: 0,
			text: A_TASK_MORE,
			staged: '',
		});
	});

	test('removing a worktree with a linked node_modules removes the link and not what it points at', async () => {
		const { wt } = await worktree('nine');
		const deps = path.join(tmp, 'deps');
		await write(deps, 'left-alone.txt', 'dependency\n');
		await fsp.symlink(deps, path.join(wt, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
		const before = (await git.listWorktrees(root)).length;
		await git.removeWorktree(root, wt);
		assert.deepStrictEqual({
			before,
			after: (await git.listWorktrees(root)).length,
			folderGone: fs.existsSync(wt),
			targetKept: await read(deps, 'left-alone.txt'),
			branchKept: await git.branchExists(root, 'nexus/nine-abc123'),
		}, { before: 2, after: 1, folderGone: false, targetKept: 'dependency\n', branchKept: true });
		await git.deleteBranch(root, 'nexus/nine-abc123');
		assert.strictEqual(await git.branchExists(root, 'nexus/nine-abc123'), false);
	});

	test('the repository\'s hooks are live for the reader and never run for a task', async () => {
		const hooks = path.join(root, '.git', 'hooks');
		await fsp.mkdir(hooks, { recursive: true });
		await fsp.writeFile(path.join(hooks, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
		await fsp.writeFile(path.join(hooks, 'post-checkout'), '#!/bin/sh\ntouch "$PWD/hook-ran"\nexit 1\n', { mode: 0o755 });
		const readerCommit = await plain(root, ['commit', '-q', '--allow-empty', '-m', 'probe']);
		const { wt } = await worktree('ten');
		await write(wt, 'src/a.ts', A_TASK);
		const committed = await git.commitAll(wt, 'nexus: turn 1');
		assert.deepStrictEqual({
			hookStopsTheReader: readerCommit.code !== 0,
			postCheckoutRan: fs.existsSync(path.join(wt, 'hook-ran')),
			taskCommitted: committed.committed,
		}, { hookStopsTheReader: true, postCheckoutRan: false, taskCommitted: true });
	});

	test('a checkout with LFS files is made with the smudge filter skipped, and a failed one leaves no branch behind', async () => {
		await ok(root, ['config', 'filter.lfs.clean', 'cat']);
		await ok(root, ['config', 'filter.lfs.smudge', FAKE_SMUDGE]);
		await ok(root, ['config', 'filter.lfs.required', 'true']);
		await write(root, '.gitattributes', '*.bin filter=lfs -text\n');
		await write(root, 'data.bin', 'POINTER');
		await ok(root, ['add', '-A']);
		await ok(root, ['commit', '-q', '-m', 'lfs']);
		const wt = path.join(tmp, 'wt-lfs');
		await git.addWorktree(root, wt, 'nexus/lfs-abc123');

		// The same call with the variable taken out of git's environment is what the reader's own
		// `git worktree add` sees: the filter fails, the add fails, and git leaves the branch.
		const withoutSkip: SpawnLike = (command, args, options) => {
			const { GIT_LFS_SKIP_SMUDGE: _skip, ...rest } = options.env;
			return nodeSpawn(command, args, { ...options, env: rest });
		};
		const bare = new WorktreeGit({ gitPath: GIT, hooksDir, env, spawn: withoutSkip });
		const other = path.join(tmp, 'wt-lfs-bare');
		let failure: GitError | undefined;
		try {
			await bare.addWorktree(root, other, 'nexus/lfs-bare-abc123');
		} catch (error) {
			failure = error instanceof GitError ? error : undefined;
		}
		assert.deepStrictEqual({
			pointer: await read(wt, 'data.bin'),
			listed: (await git.listWorktrees(root)).length,
			failed: failure !== undefined,
			saidSmudge: failure?.stderr.includes('smudge') ?? false,
			folderLeft: fs.existsSync(other),
			branchLeft: await git.branchExists(root, 'nexus/lfs-bare-abc123'),
		}, { pointer: 'POINTER', listed: 2, failed: true, saidSmudge: true, folderLeft: false, branchLeft: false });
	});

	test('a branch that was there before a failed add is not the add\'s to delete', async () => {
		await ok(root, ['branch', 'nexus/taken-abc123']);
		let failure: GitError | undefined;
		try {
			await git.addWorktree(root, path.join(tmp, 'wt-taken'), 'nexus/taken-abc123');
		} catch (error) {
			failure = error instanceof GitError ? error : undefined;
		}
		assert.deepStrictEqual({ failed: failure !== undefined, branchKept: await git.branchExists(root, 'nexus/taken-abc123') }, { failed: true, branchKept: true });
	});

	test('submodules are read off .gitmodules', async () => {
		const before = await git.hasSubmodules(root);
		await write(root, '.gitmodules', '[submodule "lib"]\n\tpath = lib\n\turl = ../lib\n');
		assert.deepStrictEqual({ before, after: await git.hasSubmodules(root) }, { before: false, after: true });
	});

	test('the worktrees this product made are told from everybody else\'s by the marker alone', async () => {
		const { wt: ours } = await worktree('ours');
		const theirs = path.join(tmp, 'wt-theirs');
		await ok(root, ['worktree', 'add', '-q', '-b', 'somebody/else', theirs, 'HEAD']);
		await git.writeMarker(root, ours, '{"format":1,"task":"t13"}');
		const found = await git.orphanWorktrees(root);
		assert.deepStrictEqual({
			count: found.length,
			path: found[0] ? await git.samePath(found[0].path, ours) : false,
			marker: found[0]?.marker,
			branch: found[0]?.branch,
			head: found[0]?.head === await git.head(ours),
			adminDir: found[0] ? fs.existsSync(path.join(found[0].adminDir, MARKER_FILE)) : false,
			prunable: found[0]?.prunable,
		}, { count: 1, path: true, marker: '{"format":1,"task":"t13"}', branch: 'refs/heads/nexus/ours-abc123', head: true, adminDir: true, prunable: undefined });
	});

	test('a marked worktree whose folder is gone is still found, and said to be prunable', async () => {
		const { wt } = await worktree('lost');
		await git.writeMarker(root, wt, '{"format":1,"task":"t-lost"}');
		await fsp.rm(wt, { recursive: true, force: true });
		const found = await git.orphanWorktrees(root);
		assert.deepStrictEqual({ count: found.length, prunable: typeof found[0]?.prunable, adminDir: await git.adminDirOf(root, wt) === found[0]?.adminDir }, { count: 1, prunable: 'string', adminDir: true });
	});

	test('a repository with nobody named in it commits as Nexus Code', async () => {
		const { GIT_AUTHOR_NAME: _a, GIT_AUTHOR_EMAIL: _b, GIT_COMMITTER_NAME: _c, GIT_COMMITTER_EMAIL: _d, ...nobody } = env;
		const anonymous = new WorktreeGit({ gitPath: GIT, hooksDir, env: nobody });
		const { wt } = await worktree('nobody');
		await write(wt, 'src/a.ts', A_TASK);
		const committed = await anonymous.commitAll(wt, 'nexus: turn 1');
		assert.deepStrictEqual({
			hadIdentity: await anonymous.hasIdentity(wt),
			committed: committed.committed,
			author: await ok(wt, ['log', '-1', '--format=%an <%ae>']),
		}, { hadIdentity: false, committed: true, author: 'Nexus Code <nexus@localhost>' });
	});

	test('a git that cannot be run is an error that says so, not a hang', async () => {
		const missing = new WorktreeGit({ gitPath: path.join(tmp, 'no-such-git'), hooksDir, env });
		let failure: GitError | undefined;
		try {
			await missing.run(root, ['--version']);
		} catch (error) {
			failure = error instanceof GitError ? error : undefined;
		}
		assert.deepStrictEqual({ failed: failure !== undefined, code: failure?.code, version: await missing.version() }, { failed: true, code: null, version: undefined });
	});
});
