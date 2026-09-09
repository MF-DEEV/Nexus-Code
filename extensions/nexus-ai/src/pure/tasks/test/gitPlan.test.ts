/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import {
	addAll, addWorktree, APPLY_REASONS, applyPatch, baseArgs, branchExists, checkPatch, commit, commonDir, countsOf,
	deleteBranch, diffFromHead, head, identity, IDENTITY_FALLBACK, ignored, listWorktrees, mergeFile, nameStatus,
	NO_SIGNING, numstat, parseApplyOutput, parseNameStatus, parseNumstat, parsePorcelain, parseWorktreeList,
	patchBetween, planApply, removeWorktree, show, status, topLevel, untracked, verifyHead, version,
} from '../gitPlan';

suite('Nexus AI - what a task asks git', () => {

	test('every command, verbatim', () => {
		assert.deepStrictEqual({
			base: baseArgs('/store/no-hooks'),
			version: version(),
			topLevel: topLevel(),
			verifyHead: verifyHead(),
			commonDir: commonDir(),
			name: identity('user.name'),
			email: identity('user.email'),
			addWorktree: addWorktree('/repo.worktrees/nexus-fix-a1b2c3', 'nexus/fix-a1b2c3'),
			removeWorktree: removeWorktree('/repo.worktrees/nexus-fix-a1b2c3'),
			listWorktrees: listWorktrees(),
			deleteBranch: deleteBranch('nexus/fix-a1b2c3'),
			status: status(),
			statusOf: status(['src/a.ts', 'src/b.ts']),
			untracked: untracked(),
			ignored: ignored(),
			diffFromHead: diffFromHead(),
			applyPatch: applyPatch('/tmp/nexus-git-1/patch.diff'),
			checkPatch: checkPatch('/tmp/nexus-git-1/patch.diff'),
			addAll: addAll(),
			head: head(),
			numstat: numstat('abc123'),
			nameStatus: nameStatus('abc123'),
			patchBetween: patchBetween('abc123'),
			patchOf: patchBetween('abc123', ['src/a.ts']),
			show: show('abc123', 'src/a.ts'),
			branchExists: branchExists('nexus/fix-a1b2c3'),
			mergeFile: mergeFile('/t/ours', '/t/base', '/t/theirs'),
		}, {
			base: ['-c', 'core.hooksPath=/store/no-hooks', '-c', 'core.longpaths=true'],
			version: ['--version'],
			topLevel: ['rev-parse', '--show-toplevel'],
			verifyHead: ['rev-parse', '--verify', '-q', 'HEAD'],
			commonDir: ['rev-parse', '--git-common-dir'],
			name: ['config', 'user.name'],
			email: ['config', 'user.email'],
			addWorktree: ['worktree', 'add', '-b', 'nexus/fix-a1b2c3', '/repo.worktrees/nexus-fix-a1b2c3', 'HEAD'],
			removeWorktree: ['worktree', 'remove', '--force', '/repo.worktrees/nexus-fix-a1b2c3'],
			listWorktrees: ['worktree', 'list', '--porcelain'],
			deleteBranch: ['branch', '-D', 'nexus/fix-a1b2c3'],
			status: ['status', '--porcelain', '-z', '--untracked-files=all'],
			statusOf: ['status', '--porcelain', '-z', '--untracked-files=all', '--', 'src/a.ts', 'src/b.ts'],
			untracked: ['ls-files', '--others', '--exclude-standard', '-z'],
			ignored: ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'],
			diffFromHead: ['diff', '--binary', '--no-color', '--no-ext-diff', '--no-renames', 'HEAD'],
			applyPatch: ['apply', '--whitespace=nowarn', '/tmp/nexus-git-1/patch.diff'],
			checkPatch: ['apply', '--check', '--whitespace=nowarn', '/tmp/nexus-git-1/patch.diff'],
			addAll: ['add', '-A'],
			head: ['rev-parse', 'HEAD'],
			numstat: ['diff', '--numstat', '-z', '--no-renames', 'abc123', 'HEAD'],
			nameStatus: ['diff', '--name-status', '-z', '--no-renames', 'abc123', 'HEAD'],
			patchBetween: ['diff', '--binary', '--no-color', '--no-ext-diff', '--no-renames', 'abc123', 'HEAD'],
			patchOf: ['diff', '--binary', '--no-color', '--no-ext-diff', '--no-renames', 'abc123', 'HEAD', '--', 'src/a.ts'],
			show: ['show', 'abc123:src/a.ts'],
			branchExists: ['rev-parse', '--verify', '-q', 'refs/heads/nexus/fix-a1b2c3'],
			mergeFile: ['merge-file', '-p', '-L', 'yours', '-L', 'base', '-L', 'task', '/t/ours', '/t/base', '/t/theirs'],
		});
	});

	test('a commit is quiet, unsigned and unhooked, and signed as Nexus only where the repository has nobody', () => {
		assert.deepStrictEqual({
			withIdentity: commit('nexus: turn 1 — fix the tests', false),
			without: commit('nexus: turn 1 — fix the tests', true),
			signing: NO_SIGNING,
			fallback: IDENTITY_FALLBACK,
		}, {
			withIdentity: ['-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-m', 'nexus: turn 1 — fix the tests'],
			without: ['-c', 'commit.gpgsign=false', '-c', 'user.name=Nexus Code', '-c', 'user.email=nexus@localhost', 'commit', '-q', '--no-verify', '-m', 'nexus: turn 1 — fix the tests'],
			signing: ['-c', 'commit.gpgsign=false'],
			fallback: ['-c', 'user.name=Nexus Code', '-c', 'user.email=nexus@localhost'],
		});
	});

	test('the ignored listing does not collapse folders, so git names every file itself', () => {
		assert.strictEqual(ignored().includes('--directory'), false);
	});

	test('numstat: a binary row is a file and not a count of lines', () => {
		const rows = parseNumstat('12\t3\tsrc/a.ts\0-\t-\tassets/logo.png\x000\t4\tsrc/with\ttab.ts\0');
		assert.deepStrictEqual({ rows, counts: countsOf(rows), empty: parseNumstat('') }, {
			rows: [
				{ path: 'src/a.ts', added: 12, removed: 3, binary: false },
				{ path: 'assets/logo.png', added: 0, removed: 0, binary: true },
				{ path: 'src/with\ttab.ts', added: 0, removed: 4, binary: false },
			],
			counts: { files: 3, added: 12, removed: 7 },
			empty: [],
		});
	});

	test('name-status: added, changed, deleted, a type change as a change, and a rename as what it stands for', () => {
		assert.deepStrictEqual(parseNameStatus('A\0src/new.ts\0M\0src/a.ts\0D\0src/old.ts\0T\0link\0R100\0src/from.ts\0src/to.ts\0'), [
			{ path: 'src/new.ts', kind: 'A' },
			{ path: 'src/a.ts', kind: 'M' },
			{ path: 'src/old.ts', kind: 'D' },
			{ path: 'link', kind: 'M' },
			{ path: 'src/from.ts', kind: 'D' },
			{ path: 'src/to.ts', kind: 'A' },
		]);
	});

	test('porcelain: staged, unstaged, both, untracked, and a staged rename carrying where it came from', () => {
		assert.deepStrictEqual(parsePorcelain(' M src/a.ts\0A  src/staged.ts\0AM src/both.ts\0R  src/to.ts\0src/from.ts\0?? notes with space.txt\0'), [
			{ path: 'src/a.ts', index: ' ', worktree: 'M' },
			{ path: 'src/staged.ts', index: 'A', worktree: ' ' },
			{ path: 'src/both.ts', index: 'A', worktree: 'M' },
			{ path: 'src/to.ts', index: 'R', worktree: ' ', from: 'src/from.ts' },
			{ path: 'notes with space.txt', index: '?', worktree: '?' },
		]);
	});

	test('worktree list: the main one first, then a locked detached one and a prunable one, as printed', () => {
		const text = [
			'worktree /work/repo',
			'HEAD 9cfb030f89545e5885a28873b5a12884a1ffecb4',
			'branch refs/heads/main',
			'',
			'worktree /work/repo.worktrees/nexus-fix-a1b2c3',
			'HEAD 1111111111111111111111111111111111111111',
			'detached',
			'locked',
			'',
			'worktree /work/repo.worktrees/nexus-gone-d4e5f6',
			'HEAD 2222222222222222222222222222222222222222',
			'branch refs/heads/nexus/gone-d4e5f6',
			'prunable gitdir file points to non-existent location',
			'',
			'worktree /work/repo.worktrees/nexus-held-778899',
			'HEAD 3333333333333333333333333333333333333333',
			'branch refs/heads/nexus/held-778899',
			'locked being used by task 778899',
			'',
			'',
		].join('\n');
		assert.deepStrictEqual(parseWorktreeList(text), [
			{ path: '/work/repo', head: '9cfb030f89545e5885a28873b5a12884a1ffecb4', branch: 'refs/heads/main', detached: false, bare: false },
			{ path: '/work/repo.worktrees/nexus-fix-a1b2c3', head: '1111111111111111111111111111111111111111', detached: true, bare: false, locked: '' },
			{ path: '/work/repo.worktrees/nexus-gone-d4e5f6', head: '2222222222222222222222222222222222222222', branch: 'refs/heads/nexus/gone-d4e5f6', detached: false, bare: false, prunable: 'gitdir file points to non-existent location' },
			{ path: '/work/repo.worktrees/nexus-held-778899', head: '3333333333333333333333333333333333333333', branch: 'refs/heads/nexus/held-778899', detached: false, bare: false, locked: 'being used by task 778899' },
		]);
	});

	test('apply output: the paths that conflicted and the paths that failed, each once', () => {
		const stderr = [
			'error: patch failed: src/a.ts:1',
			'error: src/a.ts: patch does not apply',
			'error: src/new.ts: already exists in working directory',
			'Falling back to three-way merge...',
			'Applied patch to \'src/b.ts\' with conflicts.',
			'Applied patch to \'src/c.ts\' cleanly.',
			'U src/b.ts',
			'',
		].join('\n');
		assert.deepStrictEqual(parseApplyOutput(stderr), { conflicted: ['src/b.ts'], failed: ['src/a.ts', 'src/new.ts'] });
	});

	test('planApply: every reason, in the order they are decided', () => {
		const plan = planApply({
			touched: [
				{ path: 'src/gone.ts', kind: 'D' },
				{ path: 'assets/logo.png', kind: 'M', binary: true },
				{ path: 'src/open.ts', kind: 'M' },
				{ path: 'src/new.ts', kind: 'A' },
				{ path: 'src/edited.ts', kind: 'M' },
				{ path: 'src/clean.ts', kind: 'M' },
				{ path: 'src/fresh.ts', kind: 'A' },
				{ path: 'src/old.ts', kind: 'D' },
			],
			dirtyOnDisk: new Set(['src/new.ts', 'src/edited.ts', 'src/open.ts']),
			dirtyInEditor: new Set(['src/open.ts']),
			existsInMain: new Set(['assets/logo.png', 'src/open.ts', 'src/new.ts', 'src/edited.ts', 'src/clean.ts', 'src/old.ts']),
			unchangedSinceBase: new Set(),
		});
		assert.deepStrictEqual(plan, {
			apply: ['src/clean.ts', 'src/fresh.ts', 'src/old.ts'],
			refused: [
				{ path: 'assets/logo.png', because: 'binary files are not applied; Keep the branch has it' },
				{ path: 'src/open.ts', because: 'you have unsaved changes in it' },
				{ path: 'src/new.ts', because: 'the task made it, but a file with that name is already in the workspace' },
				{ path: 'src/edited.ts', because: 'it has changes in the workspace that are not committed' },
			],
			skipped: [
				{ path: 'src/gone.ts', because: 'it is already gone' },
			],
		});
		assert.deepStrictEqual(Object.values(APPLY_REASONS), [...plan.refused.map(one => one.because), ...plan.skipped.map(one => one.because)]);
	});

	test('planApply: a file whose text is still the base the patch is against is not in the way', () => {
		assert.deepStrictEqual(planApply({
			touched: [{ path: 'src/a.ts', kind: 'M' }, { path: 'src/b.ts', kind: 'M' }],
			dirtyOnDisk: new Set(['src/a.ts', 'src/b.ts']),
			dirtyInEditor: new Set(),
			existsInMain: new Set(['src/a.ts', 'src/b.ts']),
			unchangedSinceBase: new Set(['src/a.ts']),
		}), {
			apply: ['src/a.ts'],
			refused: [{ path: 'src/b.ts', because: 'it has changes in the workspace that are not committed' }],
			skipped: [],
		});
	});
});
