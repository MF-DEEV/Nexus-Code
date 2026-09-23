/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { checkoutParagraph, namedFilesNote, noChecksNote, setupNote } from '../taskPrompt';

const WHERE = { repoName: 'orders-app', worktreePath: '/work/orders-app.worktrees/nexus-fix-the-tests-k3x9q2' };

const OPENING = 'This task runs in a fresh checkout of orders-app at /work/orders-app.worktrees/nexus-fix-the-tests-k3x9q2, on a branch of its own. '
	+ 'The reader\'s main checkout is elsewhere; nothing you do here reaches it until they apply your changes.';
const CLOSING = 'Do not start dev servers or watchers: a command that does not finish is stopped at the timeout.';

suite('Nexus AI - what a background task is told about where it is', () => {

	test('a fresh checkout, elsewhere, and no promise about dependencies where no install is known', () => {
		assert.strictEqual(checkoutParagraph(WHERE), `${OPENING} ${CLOSING}`);
	});

	test('the install command is named where one is known', () => {
		assert.strictEqual(
			checkoutParagraph({ ...WHERE, install: 'npm ci' }),
			`${OPENING} Dependencies may be missing in this checkout: if a command fails because something is not installed, run \`npm ci\` first and then carry on. ${CLOSING}`);
	});

	test('a linked node_modules replaces the install sentence rather than joining it', () => {
		assert.strictEqual(
			checkoutParagraph({ ...WHERE, install: 'npm ci', linked: ['node_modules'] }),
			`${OPENING} node_modules here is a link to the main checkout's, so do not run an install that would change it. ${CLOSING}`);
	});

	test('a link that is not node_modules changes nothing', () => {
		assert.strictEqual(
			checkoutParagraph({ ...WHERE, install: 'uv sync', linked: ['.venv'] }),
			`${OPENING} Dependencies may be missing in this checkout: if a command fails because something is not installed, run \`uv sync\` first and then carry on. ${CLOSING}`);
	});

	test('the files the reader named are a note on the question, one or many, or nothing', () => {
		assert.deepStrictEqual(
			[namedFilesNote([]), namedFilesNote(['src/cart.ts']), namedFilesNote(['src/cart.ts', 'src/tax.ts'])],
			[
				'',
				'\n\nThe reader named this file: src/cart.ts. Read it with read_file before you change anything.',
				'\n\nThe reader named these files: src/cart.ts, src/tax.ts. Read them with read_file before you change anything.',
			]);
	});

	/**
	 * A reader who points at a range or a folder rather than typing a name gets `src/cart.ts:12-48` or
	 * `src/cart/` in this list - a task gathers no context, so labels are all it can be told - and a
	 * model handed that without being told is a model looking for a file with a colon in its name.
	 * Said only where one is actually there, so the ordinary sentence above is the one it always was.
	 */
	test('a range and a folder are explained, and a plain path is not', () => {
		assert.deepStrictEqual([
			namedFilesNote(['src/cart.ts:12-48']),
			namedFilesNote(['src/cart.ts:12']),
			namedFilesNote(['src/cart/']),
			namedFilesNote(['src/cart.ts:12-48', 'src/cart/']),
			namedFilesNote(['checkout in src/cart.ts']),
			// As TypeScript labels a method.
			namedFilesNote(['total() in src/cart.ts']),
			// A folder with ` in ` in its name is a folder, not a declaration.
			namedFilesNote(['Work in progress/']),
		], [
			'\n\nThe reader named this file: src/cart.ts:12-48. Here `path:from-to` is those lines of that file. Read it with read_file before you change anything.',
			'\n\nThe reader named this file: src/cart.ts:12. Here `path:from-to` is those lines of that file. Read it with read_file before you change anything.',
			'\n\nThe reader named this file: src/cart/. Here a name ending in `/` is a folder. Read it with read_file before you change anything.',
			'\n\nThe reader named these files: src/cart.ts:12-48, src/cart/. Here `path:from-to` is those lines of that file, and a name ending in `/` is a folder. Read them with read_file before you change anything.',
			'\n\nThe reader named this file: checkout in src/cart.ts. Here `name in path` is that declaration in that file. Read it with read_file before you change anything.',
			'\n\nThe reader named this file: total() in src/cart.ts. Here `name in path` is that declaration in that file. Read it with read_file before you change anything.',
			'\n\nThe reader named this file: Work in progress/. Here a name ending in `/` is a folder. Read it with read_file before you change anything.',
		]);
	});

	test('a setup command that failed is reported with its exit, and one that never finished without one', () => {
		assert.deepStrictEqual(
			[setupNote(1, 'npm ci'), setupNote(127, 'pnpm install --frozen-lockfile'), setupNote(null, 'npm ci')],
			[
				'\n\nThe setup command `npm ci` exited 1; its output is in the task\'s terminal.',
				'\n\nThe setup command `pnpm install --frozen-lockfile` exited 127; its output is in the task\'s terminal.',
				'\n\nThe setup command `npm ci` did not finish; its output is in the task\'s terminal.',
			]);
	});

	test('a turn that changed files and ran no check says so, singular and plural', () => {
		assert.deepStrictEqual(
			[noChecksNote(0), noChecksNote(1), noChecksNote(3)],
			['', 'Changed 1 file. No tests or type check were run.', 'Changed 3 files. No tests or type check were run.']);
	});
});
