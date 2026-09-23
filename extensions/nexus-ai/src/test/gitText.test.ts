/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What `@git`, the commit message and a branch's description read, read from a real repository made
// under the temporary folder, with the reader's own git configuration kept out as `worktreeGit.test`
// keeps it out. Where there is no git at all the suite says so and skips.

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GitRunner, GitText } from '../gitText';
import { describeDiffWithin, FilePatch } from '../pure/git';
import { WorktreeGit } from '../tasks/worktreeGit';

const fsp = fs.promises;

const GIT = process.env['NEXUS_TEST_GIT'] ?? 'git';

/** What a diff came to, as a person would list it. */
function listed(files: readonly FilePatch[]): string[] {
	return files.map(one => `${one.status} ${one.oldPath ? `${one.oldPath} -> ` : ''}${one.path} +${one.added} -${one.removed}${one.binary ? ' binary' : ''}`);
}

suite('Nexus AI - reading the reader\'s own repository', function () {

	let tmp: string;
	let root: string;
	let git: WorktreeGit;
	let text: GitText;

	async function write(relative: string, content: string | Buffer): Promise<void> {
		const file = path.join(root, relative);
		await fsp.mkdir(path.dirname(file), { recursive: true });
		await fsp.writeFile(file, content);
	}

	async function ok(argv: readonly string[], cwd = root): Promise<string> {
		const ran = await git.run(cwd, argv);
		assert.strictEqual(ran.code, 0, `git ${argv.join(' ')}: ${ran.stderr}`);
		return ran.stdout.toString('utf8').trim();
	}

	async function commit(message: string): Promise<void> {
		await ok(['add', '-A']);
		await ok(['commit', '-q', '-m', message]);
	}

	suiteSetup(async function () {
		if (!await new WorktreeGit({ gitPath: GIT, hooksDir: os.tmpdir() }).version()) {
			console.log(`    skipped: \`${GIT} --version\` did not answer, so there is no git to drive`);
			this.skip();
		}
	});

	setup(async () => {
		tmp = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'nexus-gittext-')));
		const hooksDir = path.join(tmp, 'no-hooks');
		await fsp.mkdir(hooksDir);
		const globalConfig = path.join(tmp, 'gitconfig');
		await fsp.writeFile(globalConfig, '');
		git = new WorktreeGit({
			gitPath: GIT, hooksDir, env: {
				...process.env,
				GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1', HOME: tmp, XDG_CONFIG_HOME: path.join(tmp, 'xdg'),
				GIT_AUTHOR_NAME: 'Nexus Test', GIT_AUTHOR_EMAIL: 'test@nexus.local', GIT_COMMITTER_NAME: 'Nexus Test', GIT_COMMITTER_EMAIL: 'test@nexus.local',
			},
		});
		text = new GitText(git);
		root = path.join(tmp, 'repo');
		await fsp.mkdir(root);
		await ok(['init', '-q']);
		await ok(['symbolic-ref', 'HEAD', 'refs/heads/main']);
		await write('src/cart.ts', 'export function total() {\n\treturn 0;\n}\n');
		await write('README.md', 'hello\n');
		await commit('cart: a total that is always zero');
		await write('src/cart.ts', 'export function total(prices: number[]) {\n\treturn 0;\n}\n');
		await commit('cart: take the prices');
	});

	teardown(async () => {
		await fsp.rm(tmp, { recursive: true, force: true });
	});

	test('since the last commit is staged, unstaged and new files together, a binary one named', async () => {
		await write('src/cart.ts', 'export function total(prices: number[]) {\n\treturn prices.length;\n}\n');
		await ok(['add', 'src/cart.ts']);
		await write('README.md', 'hello\nworld\n');
		await write('src/tax.ts', 'export const RATE = 0.23;\n');
		await write('logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]));
		const files = await text.sinceLastCommit(root);
		assert.deepStrictEqual({
			listed: listed(files),
			newFileShown: files.find(one => one.path === 'src/tax.ts')?.hunks,
		}, {
			listed: ['modified README.md +1 -0', 'modified src/cart.ts +1 -1', 'added logo.png +0 -0 binary', 'added src/tax.ts +1 -0'],
			newFileShown: ['@@ -0,0 +1,1 @@\n+export const RATE = 0.23;'],
		});
	});

	// Git stores a link as the path it points at. Followed, a link to a key outside the repository
	// would put the key in the prompt.
	test('a new symbolic link is shown as where it points, never as what it points at', async function () {
		const outside = path.join(tmp, 'credentials');
		await fsp.writeFile(outside, 'secret = do-not-send\n');
		try {
			await fsp.symlink(outside, path.join(root, 'creds'));
		} catch {
			// Windows without the right to make links.
			this.skip();
		}
		const files = await text.sinceLastCommit(root);
		assert.deepStrictEqual(files.find(one => one.path === 'creds')?.hunks, [`@@ -0,0 +1,1 @@\n+${outside}`]);
	});

	test('a commit takes what is staged; with nothing staged, everything - new files unless told not to', async () => {
		await write('README.md', 'hello\nworld\n');
		await write('src/tax.ts', 'export const RATE = 0.23;\n');
		const nothingStaged = await text.forCommit(root, true);
		const trackedOnly = await text.forCommit(root, false);
		await ok(['add', 'README.md']);
		const staged = await text.forCommit(root, true);
		assert.deepStrictEqual({
			nothingStaged: [nothingStaged.staged, listed(nothingStaged.files)],
			trackedOnly: listed(trackedOnly.files),
			staged: [staged.staged, listed(staged.files)],
		}, {
			nothingStaged: [false, ['modified README.md +1 -0', 'added src/tax.ts +1 -0']],
			trackedOnly: ['modified README.md +1 -0'],
			staged: [true, ['modified README.md +1 -0']],
		});
	});

	test('before the first commit the changes are read against a tree with nothing in it', async () => {
		const fresh = path.join(tmp, 'fresh');
		await fsp.mkdir(fresh);
		await ok(['init', '-q'], fresh);
		await fsp.writeFile(path.join(fresh, 'a.txt'), 'one\n');
		await fsp.writeFile(path.join(fresh, 'b.txt'), 'two\n');
		await ok(['add', 'a.txt'], fresh);
		assert.deepStrictEqual({
			since: listed(await text.sinceLastCommit(fresh)),
			forCommit: listed((await text.forCommit(fresh, true)).files),
			noMessages: await text.recentMessages(fresh, 10),
		}, {
			since: ['added a.txt +1 -0', 'added b.txt +1 -0'],
			forCommit: ['added a.txt +1 -0'],
			noMessages: [],
		});
	});

	test('what the reader\'s config says about diffs does not change what is read', async () => {
		// Each of these reshapes a bare `git diff`: no prefixes to read paths from, escapes in every
		// line, and a program that is not there asked to do the diffing.
		await ok(['config', 'diff.noprefix', 'true']);
		await ok(['config', 'color.diff', 'always']);
		await ok(['config', 'diff.external', 'nexus-no-such-program']);
		await write('src/cart.ts', 'export function total(prices: number[]) {\n\treturn prices.length;\n}\n');
		assert.deepStrictEqual(listed(await text.sinceLastCommit(root)), ['modified src/cart.ts +1 -1']);
	});

	test('the house style is the last messages, newest first, merges left out', async () => {
		await ok(['checkout', '-q', '-b', 'side']);
		await write('side.txt', 'side\n');
		await commit('side: one');
		await ok(['checkout', '-q', 'main']);
		await write('main.txt', 'main\n');
		await commit('main: after');
		await ok(['merge', '-q', '--no-ff', '-m', 'Merge branch side', 'side']);
		assert.deepStrictEqual(await text.recentMessages(root, 3), ['main: after', 'side: one', 'cart: take the prices']);
	});

	test('a branch is what it has on top of where it left its base, not what the base did since', async () => {
		await ok(['checkout', '-q', '-b', 'feat/tax']);
		await write('src/tax.ts', 'export const RATE = 0.23;\n');
		await commit('tax: a rate');
		await write('src/tax.ts', 'export const RATE = 0.23;\nexport const REDUCED = 0.08;\n');
		await commit('tax: a reduced rate');
		// Work that lands on main afterwards is not this branch undoing it.
		await ok(['checkout', '-q', 'main']);
		await write('README.md', 'hello from main\n');
		await commit('docs: say hello');
		await ok(['checkout', '-q', 'feat/tax']);
		const branch = await text.branch(root, 'main');
		const refs = await text.branchRefs(root);
		assert.deepStrictEqual({
			commits: branch?.commits,
			files: listed(branch?.files ?? []),
			refs,
			unrelated: await text.branch(root, 'no-such-branch'),
		}, {
			commits: ['tax: a rate', 'tax: a reduced rate'],
			files: ['added src/tax.ts +2 -0'],
			refs: { branches: ['feat/tax', 'main'], remotes: [] },
			unrelated: undefined,
		});
	});

	test('a diff too large to read is counted instead, each file with its lines', async () => {
		await write('src/cart.ts', 'export function total(prices: number[]) {\n\treturn prices.length;\n}\n');
		await write('README.md', 'hello\nworld\n');
		// The real git, refusing only the call that prints the diff, as `run` refuses one that prints too much.
		const tooLarge: GitRunner = {
			run: (cwd, argv, options) => argv.includes('--numstat') || !argv.includes('diff')
				? git.run(cwd, argv, options)
				: Promise.reject(new Error('git diff printed more than 8388608 bytes')),
			untrackedPaths: one => git.untrackedPaths(one),
			verifyHead: one => git.verifyHead(one),
		};
		const files = await new GitText(tooLarge).sinceLastCommit(root);
		assert.deepStrictEqual({
			listed: listed(files),
			said: describeDiffWithin(files, 1000),
		}, {
			listed: ['modified README.md +1 -0', 'modified src/cart.ts +1 -1'],
			said: '2 files changed, +2 -1.\n\n  README.md (+1 -0, counted: the whole diff could not be read)\n\n  src/cart.ts (+1 -1, counted: the whole diff could not be read)\n',
		});
	});

	// Counting failing too is a failure, not an empty list: empty is "nothing has changed" to the model.
	test('a diff that can neither be read nor counted is an error, not an empty change', async () => {
		await write('README.md', 'hello\nworld\n');
		const broken: GitRunner = {
			run: (cwd, argv, options) => argv.includes('diff') ? Promise.reject(new Error('did not finish within 60 s')) : git.run(cwd, argv, options),
			untrackedPaths: one => git.untrackedPaths(one),
			verifyHead: one => git.verifyHead(one),
		};
		const failing: GitRunner = { ...broken, run: (cwd, argv, options) => argv.includes('--numstat') ? git.run(cwd, ['diff', '--no-such-flag'], options) : broken.run(cwd, argv, options) };
		await assert.rejects(new GitText(failing).sinceLastCommit(root));
	});

	// A `.gitattributes` driver whose program is not installed, and a submodule shown as a log: each
	// of these made a bare diff fail or say nothing, and neither is what somebody set up for a model.
	test('a text conversion that cannot run and a submodule shown as a log do not hide the change', async () => {
		await write('.gitattributes', '*.doc diff=word\n');
		await write('a.doc', 'one\n');
		await commit('docs: a document');
		await ok(['config', 'diff.word.textconv', 'nexus-no-such-textconv']);
		await write('a.doc', 'two\n');
		const converted = listed(await text.sinceLastCommit(root));
		await commit('docs: change it');

		const inner = path.join(tmp, 'inner');
		await fsp.mkdir(inner);
		await ok(['init', '-q'], inner);
		await fsp.writeFile(path.join(inner, 'x.txt'), 'x\n');
		await ok(['add', '-A'], inner);
		await ok(['commit', '-q', '-m', 'inner'], inner);
		await ok(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner, 'sm']);
		await commit('sm: add it');
		await fsp.writeFile(path.join(root, 'sm', 'x.txt'), 'y\n');
		await ok(['add', '-A'], path.join(root, 'sm'));
		await ok(['commit', '-q', '-m', 'inner two'], path.join(root, 'sm'));
		await ok(['config', 'diff.submodule', 'log']);
		await ok(['add', 'sm']);
		const bumped = await text.forCommit(root, true);
		assert.deepStrictEqual({ converted, bumped: [bumped.staged, listed(bumped.files)] }, {
			converted: ['modified a.doc +1 -1'],
			bumped: [true, ['modified sm +1 -1']],
		});
	});
});
