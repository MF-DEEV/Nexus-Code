/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import {
	baseFor, commitPrompt, commitsWithin, countedDiff, describedAs, describeDiffWithin, descriptionFrom, descriptionPrompt, diffBetween, diffFrom, examplesFrom,
	FilePatch, headingsOf, isGenerated, messageFrom, messagesFrom, newFilePatch, NO_CHANGES, splitPatch, stagedDiff, titleFrom, titlePrompt, trailersOf, underFolder, withoutAttribution, withTrailers,
} from '../git';

/**
 * What git printed for a commit that touched one of everything, copied from a real run of
 * `stagedDiff()`: an edit ending without a newline, a binary, a name with an accent, a deletion, a
 * mode change, a pure rename, a name with a space (which git ends with a tab on the `---` and `+++`
 * lines) and a name with a tab in it (which git puts in quotes).
 */
const EVERYTHING = [
	'diff --git a/a.txt b/a.txt',
	'index 4cb29ea..a9beb14 100644',
	'--- a/a.txt',
	'+++ b/a.txt',
	'@@ -1,3 +1,3 @@',
	' one',
	'-two',
	'-three',
	'+TWO',
	'+three',
	'\\ No newline at end of file',
	'diff --git a/bin.dat b/bin.dat',
	'index bdc955b..8835708 100644',
	'Binary files a/bin.dat and b/bin.dat differ',
	'diff --git a/café.txt b/café.txt',
	'index a9074c7..ea17b16 100644',
	'--- a/café.txt',
	'+++ b/café.txt',
	'@@ -1 +1 @@',
	'-caf',
	'+cafe',
	'diff --git a/del.txt b/del.txt',
	'deleted file mode 100644',
	'index 286c5f5..0000000',
	'--- a/del.txt',
	'+++ /dev/null',
	'@@ -1 +0,0 @@',
	'-gone',
	'diff --git a/mode.sh b/mode.sh',
	'old mode 100644',
	'new mode 100755',
	'diff --git a/move.txt b/moved.txt',
	'similarity index 100%',
	'rename from move.txt',
	'rename to moved.txt',
	'diff --git a/my file.txt b/my file.txt',
	'index 2fa992c..fe5841d 100644',
	'--- a/my file.txt\t',
	'+++ b/my file.txt\t',
	'@@ -1 +1,2 @@',
	' keep',
	'+more',
	'diff --git "a/ta\\tb.txt" "b/ta\\tb.txt"',
	'index 8cc35a3..bac686b 100644',
	'--- "a/ta\\tb.txt"',
	'+++ "b/ta\\tb.txt"',
	'@@ -1 +1 @@',
	'-tab',
	'+tab2',
	'',
].join('\n');

/** A file of `hunks` hunks, each `lines` lines added, for the fitter. */
function patch(path: string, hunks: number, lines: number): FilePatch {
	const body = Array.from({ length: hunks }, (_, hunk) =>
		[`@@ -${hunk * 100 + 1},0 +${hunk * 100 + 1},${lines} @@`, ...Array.from({ length: lines }, (_, line) => `+const value${hunk}_${line} = ${line};`)].join('\n'));
	return { path, status: 'modified', binary: false, added: hunks * lines, removed: 0, header: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}`, hunks: body };
}

suite('Nexus AI - the reader\'s own changes', () => {

	test('a diff is split into its files, each named and counted as git printed it', () => {
		assert.deepStrictEqual(splitPatch(EVERYTHING).map(({ path, oldPath, status, binary, added, removed, hunks }) => ({ path, oldPath, status, binary, added, removed, hunks: hunks.length })), [
			// The marker about the missing newline is neither an added nor a removed line.
			{ path: 'a.txt', oldPath: undefined, status: 'modified', binary: false, added: 2, removed: 2, hunks: 1 },
			{ path: 'bin.dat', oldPath: undefined, status: 'modified', binary: true, added: 0, removed: 0, hunks: 0 },
			{ path: 'café.txt', oldPath: undefined, status: 'modified', binary: false, added: 1, removed: 1, hunks: 1 },
			{ path: 'del.txt', oldPath: undefined, status: 'deleted', binary: false, added: 0, removed: 1, hunks: 1 },
			{ path: 'mode.sh', oldPath: undefined, status: 'modified', binary: false, added: 0, removed: 0, hunks: 0 },
			{ path: 'moved.txt', oldPath: 'move.txt', status: 'renamed', binary: false, added: 0, removed: 0, hunks: 0 },
			// Not `my file.txt\t`: the tab git adds after a name with a space in it is not part of it.
			{ path: 'my file.txt', oldPath: undefined, status: 'modified', binary: false, added: 1, removed: 0, hunks: 1 },
			{ path: 'ta\tb.txt', oldPath: undefined, status: 'modified', binary: false, added: 1, removed: 1, hunks: 1 },
		]);
	});

	test('a name with " b/" in it is read whole, and one git escaped as bytes is read as the letters they are', () => {
		const odd = splitPatch('diff --git a/x b/y.ts b/x b/y.ts\nold mode 100644\nnew mode 100755\n');
		const escaped = splitPatch('diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"\nold mode 100644\nnew mode 100755\n');
		assert.deepStrictEqual([odd[0].path, escaped[0].path], ['x b/y.ts', 'café.txt']);
	});

	// Copied from a real run of `stagedDiff()`: with `core.quotepath=off` git still quotes a name with a
	// quote in it, and writes an emoji inside the quotes as itself - two UTF-16 units, not one.
	test('a quoted name keeps a letter outside the basic plane, on the diff line and on the +++ line', () => {
		const [pure, edited] = splitPatch([
			'diff --git "a/e😀\\"q.txt" "b/e😀\\"q.txt"', 'old mode 100644', 'new mode 100755',
			'diff --git "a/added b/q\\"😀.ts" "b/added b/q\\"😀.ts"', 'new file mode 100644', 'index 0000000..8cc35a3', '--- /dev/null', '+++ "b/added b/q\\"😀.ts"', '@@ -0,0 +1 @@', '+fresh',
			'',
		].join('\n'));
		assert.deepStrictEqual([pure.path, edited.path], ['e😀"q.txt', 'added b/q"😀.ts']);
	});

	test('several hunks stay apart, and a line inside one that starts like a header is still a line', () => {
		const [file] = splitPatch([
			'diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts',
			'@@ -1,2 +1,2 @@', '-old', '+new', ' same',
			'@@ -10,1 +10,2 @@', ' ten', '+++counter;',
			'',
		].join('\n'));
		assert.deepStrictEqual({ hunks: file.hunks.length, added: file.added, removed: file.removed, second: file.hunks[1] }, {
			hunks: 2, added: 2, removed: 1, second: '@@ -10,1 +10,2 @@\n ten\n+++counter;',
		});
	});

	test('every diff names its own flags, so the reader\'s config cannot reshape what is parsed', () => {
		const flags = ['--no-color', '--no-ext-diff', '--no-textconv', '--submodule=short', '-M', '--src-prefix=a/', '--dst-prefix=b/'];
		assert.deepStrictEqual({
			staged: stagedDiff(),
			fromHead: diffFrom('HEAD'),
			between: diffBetween('abc', 'HEAD'),
			// Counted, the showing flags go and the counting ones come; what is compared stays.
			counted: countedDiff(stagedDiff()),
		}, {
			staged: ['-c', 'core.quotepath=off', 'diff', ...flags, '--cached'],
			fromHead: ['-c', 'core.quotepath=off', 'diff', ...flags, 'HEAD'],
			between: ['-c', 'core.quotepath=off', 'diff', ...flags, 'abc', 'HEAD'],
			counted: ['-c', 'core.quotepath=off', 'diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--cached'],
		});
	});

	test('a new file is shown as adding it would show it, and one that cannot be read is named', () => {
		const text = newFilePatch('src/new.ts', 'export const a = 1;\nexport const b = 2;\n');
		assert.deepStrictEqual({
			text: [text.status, text.added, text.hunks],
			empty: newFilePatch('empty.txt', '').hunks,
			binary: [newFilePatch('logo.png', { unread: 'binary' }).binary, describeDiffWithin([newFilePatch('logo.png', { unread: 'binary' })], 1000).includes('a binary file, not shown')],
			large: describeDiffWithin([newFilePatch('dump.sql', { unread: 'large' })], 1000).includes('too large to show'),
			// Past the ones read, and a repository of its own inside this one, each said as what it is.
			skipped: describeDiffWithin([newFilePatch('notes.txt', { unread: 'skipped' })], 1000).includes('new file (not yet added to git), not read: only the first new files are'),
			folder: describeDiffWithin([newFilePatch('nested/', { unread: 'folder' })], 1000).includes('a folder, not read'),
		}, {
			text: ['added', 2, ['@@ -0,0 +1,2 @@\n+export const a = 1;\n+export const b = 2;']],
			empty: [],
			binary: [true, true],
			large: true,
			skipped: true,
			folder: true,
		});
	});

	test('a diff that fits is sent whole, under the count of what changed', () => {
		const files = splitPatch(EVERYTHING);
		const text = describeDiffWithin(files, 100000, 'Changes since the last commit:');
		assert.deepStrictEqual({
			starts: text.startsWith('Changes since the last commit:\n8 files changed, +5 -5.\n\n'),
			everything: files.every(one => text.includes(one.header)),
		}, { starts: true, everything: true });
	});

	test('nothing changed is said, since it is the answer to the question', () => {
		assert.strictEqual(describeDiffWithin([], 1000), NO_CHANGES);
	});

	test('a diff that does not fit keeps the count and the files people write, and loses the lockfile first', () => {
		const files = [patch('package-lock.json', 1, 400), patch('src/cart.ts', 2, 10), patch('src/total.ts', 1, 10)];
		const text = describeDiffWithin(files, 1500);
		assert.deepStrictEqual({
			fits: text.length <= 1500,
			counted: text.startsWith('3 files changed, +430 -0; of these 2 shown in full, 1 named only.'),
			cart: text.includes('+const value1_9 = 9;'),
			total: text.includes('diff --git a/src/total.ts'),
			lockfileNamed: text.includes('Not shown:\n  package-lock.json (+400 -0, generated)'),
			lockfileNotShown: !text.includes('diff --git a/package-lock.json'),
		}, { fits: true, counted: true, cart: true, total: true, lockfileNamed: true, lockfileNotShown: true });
	});

	test('a file too large for what is left is cut between hunks, and says how many it left out', () => {
		const text = describeDiffWithin([patch('src/big.ts', 5, 20)], 1400);
		assert.deepStrictEqual({
			fits: text.length <= 1400,
			counted: text.startsWith('1 file changed, +100 -0; it is 0 shown in full, 1 in part.'),
			firstHunk: text.includes('+const value0_19 = 19;'),
			note: /\.\.\. \(\d more hunks of src\/big\.ts not shown\)/.test(text),
			// Every hunk that is there is there whole: twenty lines each.
			wholeHunks: (text.match(/^\+const value/gm) ?? []).length % 20 === 0,
		}, { fits: true, counted: true, firstHunk: true, note: true, wholeHunks: true });
	});

	test('one enormous hunk is cut at a line rather than dropped, and says so', () => {
		const text = describeDiffWithin([patch('src/generated-by-hand.ts', 1, 500)], 1200);
		assert.deepStrictEqual({
			fits: text.length <= 1200,
			start: text.includes('+const value0_0 = 0;'),
			note: /\.\.\. \(\d+ more lines of this hunk of src\/generated-by-hand\.ts not shown\)/.test(text),
			noHalfLines: text.split('\n').every(line => line === '' || /^(\+const value0_\d+ = \d+;|diff --git .*|--- .*|\+\+\+ .*|@@ .*|\.\.\. .*|1 file .*)$/.test(line)),
		}, { fits: true, start: true, note: true, noHalfLines: true });
	});

	test('a budget smaller than the list still keeps the count at the top', () => {
		const files = Array.from({ length: 200 }, (_, at) => patch(`src/file${at}.ts`, 1, 3));
		const text = describeDiffWithin(files, 400);
		assert.deepStrictEqual({ fits: text.length <= 400, counted: text.startsWith('200 files changed, +600 -0') }, { fits: true, counted: true });
	});

	test('hundreds of files of hundreds of hunks are fitted in no time', () => {
		const files = Array.from({ length: 300 }, (_, at) => patch(`src/file${at}.ts`, 50, 20));
		const started = Date.now();
		const text = describeDiffWithin(files, 20000);
		assert.deepStrictEqual({ fits: text.length <= 20000, quick: Date.now() - started < 2000 }, { fits: true, quick: true });
	});

	// Thirty thousand untracked files in a folder nobody ignored held the extension host for seven
	// seconds, in the last-resort cut of the list, which took a line off and joined again each time.
	test('a list of tens of thousands of files is cut in one pass', () => {
		const files = Array.from({ length: 40000 }, (_, at) => newFilePatch(`node_modules/package-${at}/index.js`, { unread: 'skipped' }));
		const started = Date.now();
		const text = describeDiffWithin(files, 7000);
		assert.deepStrictEqual({ fits: text.length <= 7000, quick: Date.now() - started < 1500, counted: text.startsWith('40000 files changed'), more: text.endsWith('... (and more files, not named here)') },
			{ fits: true, quick: true, counted: true, more: true });
	});

	test('in several repositories each path starts with its folder, in the header too', () => {
		const [file] = underFolder(splitPatch(EVERYTHING).slice(0, 1), 'api');
		const renamed = underFolder(splitPatch(EVERYTHING).filter(one => one.status === 'renamed'), 'we$&rd')[0];
		const spaced = underFolder(splitPatch('diff --git a/docs a/b.md b/docs a/b.md\n--- a/docs a/b.md\n+++ b/docs a/b.md\n@@ -1 +1 @@\n-x\n+y\n'), 'api')[0];
		const vendored = underFolder([patch('src/a.ts', 1, 1)], 'vendor')[0];
		assert.deepStrictEqual({
			plain: [file.path, file.header.split('\n')[0], file.header.split('\n')[3]],
			// A rename's own lines too, and a `$&` in a folder's name is a folder's name.
			renamed: renamed.header.split('\n').filter(line => /^(diff|rename)/.test(line)),
			// A path with ` a/` in it gets the folder once, at its start.
			spaced: spaced.header.split('\n')[0],
			// What a tool wrote is decided inside the repository: a repository called vendor is not all generated.
			vendored: describeDiffWithin([vendored], 10).includes('generated'),
		}, {
			plain: ['api/a.txt', 'diff --git a/api/a.txt b/api/a.txt', '+++ b/api/a.txt'],
			renamed: ['diff --git a/we$&rd/move.txt b/we$&rd/moved.txt', 'rename from we$&rd/move.txt', 'rename to we$&rd/moved.txt'],
			spaced: 'diff --git a/api/docs a/b.md b/api/docs a/b.md',
			vendored: false,
		});
	});

	test('what people write by hand is told from what a tool wrote', () => {
		assert.deepStrictEqual(
			['package-lock.json', 'web/pnpm-lock.yaml', 'dist/app.js', 'app.min.js', 'src/__snapshots__/a.snap', 'go.sum', 'src/lock.ts', 'src/distance.ts', 'Cargo.toml', 'build/gulpfile.ts'].map(isGenerated),
			[true, true, true, true, true, true, false, false, false, false]);
	});

	test('what a model says is a commit message is the message alone, with nothing saying who wrote it', () => {
		assert.deepStrictEqual({
			fenced: messageFrom('Here is a commit message:\n\n```\nfix: keep the cart total a number\n```\n\nThis fixes the bug.'),
			announced: messageFrom('**Commit message:**\nai: say why nothing was read'),
			thought: messageFrom('<think>The diff changes the total.</think>\nfix: total starts at zero'),
			quoted: messageFrom('"docs: fix a typo"'),
			attributed: messageFrom('feat: add @git\n\nReads the diff since HEAD.\n\nCo-Authored-By: Claude <noreply@anthropic.com>\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\nSigned-off-by: Some Model <model@example.com>'),
			tidied: messageFrom('fix: one   \n\n\n\nbody line  \n'),
			// A sentence that is about a tool keeps its place; only a line that credits one goes.
			mentioned: messageFrom('fix: stop Copilot\'s chat from opening on startup'),
			// The author's own sign-off, in the box before the model was asked, stays; one it made up goes.
			theirs: messageFrom('fix: tabs in paths\n\nSigned-off-by: Dawid <d@example.com>\nCo-authored-by: A Model <m@example.com>', 'Signed-off-by: Dawid <d@example.com>'),
			// A fence inside the body is part of the body, not the message.
			bodyFence: messageFrom('config: accept a list of hosts\n\nThe setting now takes an array:\n\n```json\n"hosts": ["a"]\n```'),
		}, {
			fenced: 'fix: keep the cart total a number',
			announced: 'ai: say why nothing was read',
			thought: 'fix: total starts at zero',
			quoted: 'docs: fix a typo',
			attributed: 'feat: add @git\n\nReads the diff since HEAD.',
			tidied: 'fix: one\n\nbody line',
			mentioned: 'fix: stop Copilot\'s chat from opening on startup',
			theirs: 'fix: tabs in paths\n\nSigned-off-by: Dawid <d@example.com>',
			bodyFence: 'config: accept a list of hosts\n\nThe setting now takes an array:\n\n```json\n"hosts": ["a"]\n```',
		});
	});

	// Gitmoji histories open a subject with the robot; only the robot as a tagline is a credit.
	test('a robot that starts the subject or sits in a sentence is the message; a robot tagline is not', () => {
		assert.deepStrictEqual({
			subject: messageFrom('🤖 Fix the back button on Android\n\nThe handler ran twice.'),
			alone: messageFrom('🤖 Add the robot icon'),
			inBody: messageFrom('ai: draw the agent button\n\nThe 🤖 glyph replaces the old icon.'),
			example: examplesFrom(['🤖 Fix the back button on Android'], 5),
			tagline: withoutAttribution('fix: a\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n🤖 Co-authored by an assistant\n🤖'),
		}, {
			subject: '🤖 Fix the back button on Android\n\nThe handler ran twice.',
			alone: '🤖 Add the robot icon',
			inBody: 'ai: draw the agent button\n\nThe 🤖 glyph replaces the old icon.',
			example: ['🤖 Fix the back button on Android'],
			tagline: 'fix: a\n',
		});
	});

	test('the house style is the repository\'s own messages, with the credit lines taken out and each kept short', () => {
		const long = `feat: a long one\n\n${'A body line that goes on.\n'.repeat(40)}`;
		const examples = examplesFrom(['ai: first\n\nCo-authored-by: Someone <a@b.c>', '', 'fix: second', long, 'more'], 3);
		assert.deepStrictEqual({
			first: examples[0],
			count: examples.length,
			cut: examples[2].length < 450 && examples[2].endsWith('\n...'),
			split: messagesFrom('one\n\n\0two\0'),
			stripped: withoutAttribution('a\nCo-authored-by: x\nb'),
			none: examplesFrom(['ai: one'], 0),
		}, { first: 'ai: first', count: 3, cut: true, split: ['one', 'two'], stripped: 'a\nb', none: [] });
	});

	test('the prompt shows the house style and what is staged', () => {
		const prompt = commitPrompt({ diff: 'DIFF', staged: false, examples: ['ai: one', 'fix: two'], branch: 'feat/44-git', rules: 'Commits start with an area.' });
		const first = commitPrompt({ diff: 'DIFF', staged: true, examples: [] });
		const at = (text: string) => prompt.user.indexOf(text);
		assert.deepStrictEqual({
			examples: prompt.user.includes('-----\nai: one\n-----\nfix: two\n-----'),
			// Measured: the diff, then the examples, then what is asked. See `commitPrompt`.
			inOrder: at('DIFF') < at('-----\nai: one') && at('-----\nai: one') < at('Write the commit message') && prompt.user.endsWith('they are about other changes.'),
			houseStyle: prompt.user.includes('start the first line the same way they do'),
			noCredit: prompt.system.includes('Never add a Co-authored-by'),
			rules: prompt.system.includes('This project says:\nCommits start with an area.'),
			everything: prompt.user.includes('Nothing is staged, so this is every change that committing would take:\n\nDIFF'),
			branch: prompt.user.includes('The branch is feat/44-git.'),
			firstCommit: first.user.includes('no commits yet to take a style from') && first.user.startsWith('The change, as staged:'),
		}, { examples: true, inOrder: true, houseStyle: true, noCredit: true, rules: true, everything: true, branch: true, firstCommit: true });
	});

	// Measured: handed as a start to finish, text left in the box was what the message came back
	// about, 2 times of 2. Only its trailers are the author's to keep.
	test('from the box only its trailers are carried over, once, as the last paragraph', () => {
		assert.deepStrictEqual({
			template: trailersOf('\n\nSigned-off-by: Dawid <d@example.com>\n'),
			typed: trailersOf('shop: a slow answer'),
			// A subject in the `area: sentence` style has a trailer's shape and is not one.
			subjects: trailersOf('wip\n\nfix: tabs\nfeat: more'),
			mixed: trailersOf('wip\n\nSigned-off-by: Dawid <d@example.com>\nRefs: #44'),
			notAllTrailers: trailersOf('wip\n\nSigned-off-by: Dawid <d@example.com>\nand some prose'),
			added: withTrailers('fix: tabs\n\nThey were read as spaces.', ['Signed-off-by: Dawid <d@example.com>']),
			alreadyThere: withTrailers('fix: tabs\n\nSigned-off-by: Dawid <d@example.com>', ['Signed-off-by: Dawid <d@example.com>']),
			joinsTheirs: withTrailers('fix: tabs\n\nRefs: #44', ['Signed-off-by: Dawid <d@example.com>']),
			none: withTrailers('fix: tabs', []),
		}, {
			template: ['Signed-off-by: Dawid <d@example.com>'],
			typed: [],
			subjects: [],
			mixed: ['Signed-off-by: Dawid <d@example.com>', 'Refs: #44'],
			notAllTrailers: [],
			added: 'fix: tabs\n\nThey were read as spaces.\n\nSigned-off-by: Dawid <d@example.com>',
			alreadyThere: 'fix: tabs\n\nSigned-off-by: Dawid <d@example.com>',
			joinsTheirs: 'fix: tabs\n\nRefs: #44\nSigned-off-by: Dawid <d@example.com>',
			none: 'fix: tabs',
		});
	});

	test('a branch is described from its commits, its diff and the repository\'s template', () => {
		const prompt = descriptionPrompt({ diff: 'DIFF', commits: ['ai: one', 'ai: two'], branch: 'feat/44-git', base: 'origin/main', template: '## Summary\n- [ ] Tests' });
		assert.deepStrictEqual({
			said: prompt.user.startsWith('The branch feat/44-git has 2 commits on top of origin/main, oldest first:'),
			template: prompt.user.includes('The template:\n\n## Summary\n- [ ] Tests') && prompt.system.includes('filling it in') && !prompt.system.includes('"## Why"'),
			ownHeadings: descriptionPrompt({ diff: 'DIFF', commits: ['a'], base: 'main' }).system.includes('three headings: "## Why", "## What changed" and "## How to try it".'),
			diff: prompt.user.endsWith('What they changed:\n\nDIFF\n\nWrite the title, then the description.'),
			title: descriptionFrom('## Keep the cart total a number\n\nThe total started as a string.'),
			oneLine: descriptionFrom('Keep the cart total a number'),
			labelled: descriptionFrom('**Title:** Keep the cart total a number\n\n**Description:**\nThe total started as a string.'),
			// Code in a description is part of it; only a fence around the whole reply is taken off.
			withCode: descriptionFrom('Add a setting\n\n## What changed\n\n```json\n"a": true\n```\n\nDone.'),
			fenced: descriptionFrom('```markdown\nAdd a setting\n\n## Why\nBecause.\n```'),
			// A reply that opens at a section - one asked for, or the template's - has no title.
			untitled: descriptionFrom('## Why\nBecause.'),
			// A heading a model writes of its own accord is not a title either.
			overview: descriptionFrom('## Overview\nA discount.'),
			templateFirst: descriptionFrom('## Summary\n\nA discount.\n\n## Testing\n- [ ] Unit tests', '## Summary\n\n<!-- what -->\n\n## Testing\n- [ ] Unit tests'),
			headings: headingsOf('## Summary\ntext\n### Testing ###\n- [ ] x\n#not a heading'),
			document: describedAs('Add a discount', '## Summary\n\nA discount.'),
			titleAsked: titlePrompt(['discount: take a percentage off\n\nbody', 'discount: refuse a bad one'], 'BODY').user,
			titleOut: [titleFrom('**Title:** Add a discount\nmore'), titleFrom('# Add a discount'), titleFrom('')],
		}, {
			said: true, template: true, ownHeadings: true, diff: true,
			title: { title: 'Keep the cart total a number', body: 'The total started as a string.' },
			oneLine: { title: 'Keep the cart total a number', body: '' },
			labelled: { title: 'Keep the cart total a number', body: 'The total started as a string.' },
			withCode: { title: 'Add a setting', body: '## What changed\n\n```json\n"a": true\n```\n\nDone.' },
			fenced: { title: 'Add a setting', body: '## Why\nBecause.' },
			untitled: { body: '## Why\nBecause.' },
			overview: { body: '## Overview\nA discount.' },
			templateFirst: { body: '## Summary\n\nA discount.\n\n## Testing\n- [ ] Unit tests' },
			headings: ['Summary', 'Testing'],
			document: '# Add a discount\n\n## Summary\n\nA discount.\n',
			titleAsked: 'Its commits, oldest first:\n\ndiscount: take a percentage off\ndiscount: refuse a bad one\n\nIts description:\n\nBODY\n\nThe title:',
			titleOut: ['Add a discount', 'Add a discount', ''],
		});
	});

	// The label is a label because of its colon: a title may start with the word itself.
	test('a title that starts with the word "title" keeps it, and only a label is taken off', () => {
		assert.deepStrictEqual({
			described: [descriptionFrom('Titles wrap in the sidebar\n\n## Why\nThey overflowed.')?.title, descriptionFrom('Title bar: show the branch\n\n## Why\nAsked for.')?.title],
			asked: ['Titled sections in the outline', 'Title case for command labels', 'Title: Add a discount', '**Title**: Add a discount', '**Title**'].map(titleFrom),
		}, {
			described: ['Titles wrap in the sidebar', 'Title bar: show the branch'],
			asked: ['Titled sections in the outline', 'Title case for command labels', 'Add a discount', 'Add a discount', ''],
		});
	});

	// Thirty of this repository's commit messages filled the window and the diff went out empty.
	test('a branch\'s commits are fitted to their share: shortened, then by first line, then counted', () => {
		const long = (at: number) => `area: change ${at}\n\n${'A line of the body that explains it.\n'.repeat(30)}`;
		const all = Array.from({ length: 30 }, (_, at) => long(at));
		const roomy = commitsWithin(all.slice(0, 2), 5000);
		const tight = commitsWithin(all, 3000);
		const tiny = commitsWithin(all, 120);
		assert.deepStrictEqual({
			shortened: roomy.every(one => one.length < 450 && one.endsWith('\n...')),
			fits: tight.reduce((sum, one) => sum + one.length + 7, 0) <= 3000,
			firstLinesAfter: tight.some(one => /^area: change \d+$/.test(one)),
			tiny,
		}, { shortened: true, fits: true, firstLinesAfter: true, tiny: ['area: change 0', 'area: change 1', 'area: change 2', '... and 27 more commits'] });
	});

	test('a pull request is measured against the branch it was made from, never against itself or its own upstream', () => {
		const branches = ['main', 'feat/x', 'origin/main', 'origin/feat/x', 'origin/HEAD'];
		assert.deepStrictEqual({
			// What the git extension says first, as it answers Compare with Merge Base.
			extension: baseFor({ current: 'feat/x', branchBase: 'origin/develop', remoteHead: 'origin/main', branches }),
			remoteDefault: baseFor({ current: 'feat/x', remoteHead: 'origin/main', branches }),
			byName: baseFor({ current: 'feat/x', branches: ['master', 'feat/x'] }),
			// On main itself there is nothing to measure against but its own remote, which is not a base.
			onMain: baseFor({ current: 'main', remoteHead: 'origin/main', branches: ['main', 'origin/main'] }),
			nothing: baseFor({ current: 'feat/x', branches: ['feat/x', 'origin/feat/x'] }),
			// Its copy on a remote not called origin is still itself.
			otherRemote: baseFor({ current: 'feat/x', branchBase: 'upstream/feat/x', remotes: ['origin', 'upstream'], branches: ['main', 'upstream/feat/x'] }),
		}, { extension: 'origin/develop', remoteDefault: 'origin/main', byName: 'master', onMain: undefined, nothing: undefined, otherRemote: 'main' });
	});
});
