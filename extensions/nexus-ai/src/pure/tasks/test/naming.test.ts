/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import * as path from 'path';
import {
	applyTurnId, BASE_MESSAGE, branchNameFor, fallbackWorktreeFolderFor, MARKER_FILE, MARKER_FORMAT, markerText, parseMarker,
	shortId, slugOf, terminalNameFor, turnMessageFor, worktreeFolderFor, worktreeNameFor,
} from '../naming';

/** A path as this platform would join it, so the test reads the same on Windows. */
function joined(...parts: string[]): string {
	return parts.join(path.sep);
}

suite('Nexus AI - what a task\'s things are called', () => {

	test('a title becomes a name a filesystem takes', () => {
		assert.deepStrictEqual([
			slugOf('Fix the tests'),
			slugOf('  Add retries to the fetch helper!  '),
			slugOf('C:\\Users\\me\\thing.txt'),
			slugOf('a.b.c'),
			slugOf('trailing dot.'),
			slugOf('--Dashes--everywhere--'),
			slugOf('Poprawić żółty przycisk'),
			slugOf('Ünïcode naïve café'),
			slugOf('日本語のタイトル'),
			slugOf(''),
			slugOf('!!!'),
			slugOf('   '),
		], [
			'fix-the-tests',
			'add-retries-to-the-fetch-helper',
			'c-users-me-thing-txt',
			'a-b-c',
			'trailing-dot',
			'dashes-everywhere',
			'poprawic-zo-ty-przycisk',
			'unicode-naive-cafe',
			'task',
			'task',
			'task',
			'task',
		]);
	});

	test('a long title is cut at a word, a long word is cut anyway, and a cut lands on no dash', () => {
		assert.deepStrictEqual([
			slugOf('Make the checkout page load faster on slow connections'),
			slugOf('aaaaaaaaaa bbbbbbbbbb cccccccccc dd'),
			slugOf('aaaaaaaaaa bbbbbbbbbb ccccccccc ddd'),
			slugOf('a'.repeat(40)),
			slugOf(`${'a'.repeat(40)} short`),
			slugOf('a b c d e f g h i j k l m n o p q r s t u v w x y z'),
		], [
			'make-the-checkout-page-load',
			'aaaaaaaaaa-bbbbbbbbbb-cccccccccc',
			'aaaaaaaaaa-bbbbbbbbbb-ccccccccc',
			'a'.repeat(32),
			'a'.repeat(32),
			'a-b-c-d-e-f-g-h-i-j-k-l-m-n-o-p',
		]);
	});

	test('a name Windows refuses gets a word after it, and a name that merely starts like one does not', () => {
		assert.deepStrictEqual([
			slugOf('CON'), slugOf('nul'), slugOf('Aux'), slugOf('prn'), slugOf('COM1'), slugOf('lpt9'), slugOf('com0'),
			slugOf('console'), slugOf('con fix'), slugOf('nullable'), slugOf('com10'),
		], [
			'con-task', 'nul-task', 'aux-task', 'prn-task', 'com1-task', 'lpt9-task', 'com0-task',
			'console', 'con-fix', 'nullable', 'com10',
		]);
	});

	test('every slug is lower-case letters, digits and hyphens, never empty, never ending in a hyphen', () => {
		const titles = ['', ' ', '...', 'Über', 'x'.repeat(100), 'a-'.repeat(40), '-'.repeat(50), 'CON.', '\t\n', '🙂 emoji 🙂'];
		assert.deepStrictEqual(titles.map(slugOf).map(one => /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(one) && one.length <= 37), titles.map(() => true));
	});

	test('a short id is six characters of base36 from whatever randomness it is given', () => {
		const rolls = [0, 0.5, 0.999, 1, -1, 0.1];
		let at = 0;
		assert.deepStrictEqual([
			shortId(() => rolls[at++]),
			/^[0-9a-z]{6}$/.test(shortId()),
			shortId(() => 0),
			shortId(() => 0.9999999),
		], ['0izz03', true, '000000', 'zzzzzz']);
	});

	test('the branch, the folder and git\'s entry for it come from the same two pieces', () => {
		assert.deepStrictEqual([
			branchNameFor('fix-the-tests', 'a1b2c3'),
			worktreeNameFor('fix-the-tests', 'a1b2c3'),
			worktreeFolderFor(joined('', 'home', 'u', 'repo'), 'fix-the-tests', 'a1b2c3'),
			worktreeFolderFor(joined('', 'home', 'u', 'repo', ''), 'fix-the-tests', 'a1b2c3'),
		], [
			'nexus/fix-the-tests-a1b2c3',
			'nexus-fix-the-tests-a1b2c3',
			joined('', 'home', 'u', 'repo.worktrees', 'nexus-fix-the-tests-a1b2c3'),
			joined('', 'home', 'u', 'repo.worktrees', 'nexus-fix-the-tests-a1b2c3'),
		]);
	});

	test('the fallback folder is under the extension\'s storage, keyed by the repository\'s real path', () => {
		assert.deepStrictEqual([
			fallbackWorktreeFolderFor(joined('', 'store'), '/home/u/repo', 'fix', 'a1b2c3'),
			fallbackWorktreeFolderFor(joined('', 'store'), '/home/u/repo', 'fix', 'a1b2c3') === fallbackWorktreeFolderFor(joined('', 'store'), '/home/v/repo', 'fix', 'a1b2c3'),
		], [
			joined('', 'store', 'worktrees', 'd971d9f4', 'nexus-fix-a1b2c3'),
			false,
		]);
	});

	test('a terminal is named after the task, cut to fit its tab', () => {
		assert.deepStrictEqual([
			terminalNameFor('Fix the tests'),
			terminalNameFor('abcdefghijklmnopqrstuvwxyz1234'),
			terminalNameFor('abcdefghijklmnopqrstuvwxyz12345'),
			terminalNameFor('Add retries to the fetch helper and its tests'),
			terminalNameFor('Twenty eight characters here x'),
		], [
			'Nexus Task · Fix the tests',
			'Nexus Task · abcdefghijklmnopqrstuvwxyz1234',
			'Nexus Task · abcdefghijklmnopqrstuvwxyz123…',
			'Nexus Task · Add retries to the fetch help…',
			'Nexus Task · Twenty eight characters here x',
		]);
	});

	test('the commits say which turn they are, and how it ended when it did not end on its own', () => {
		assert.deepStrictEqual([
			BASE_MESSAGE,
			turnMessageFor(1, 'Fix the tests'),
			turnMessageFor(2, 'Fix the tests', 'stopped'),
			turnMessageFor(3, 'Fix the tests', 'interrupted'),
		], [
			'nexus: base — your files as they were when the task started',
			'nexus: turn 1 — Fix the tests',
			'nexus: turn 2 — Fix the tests (stopped)',
			'nexus: turn 3 — Fix the tests (interrupted)',
		]);
	});

	test('the marker is written format first and read back whole', () => {
		const marker = { taskId: 't1', createdAt: 1700000000000, repoRoot: '/home/u/repo' };
		assert.deepStrictEqual([MARKER_FILE, MARKER_FORMAT, markerText(marker), parseMarker(markerText(marker))], [
			'nexus-task.json',
			1,
			'{\n  "format": 1,\n  "taskId": "t1",\n  "createdAt": 1700000000000,\n  "repoRoot": "/home/u/repo"\n}\n',
			marker,
		]);
	});

	test('anything that is not a marker reads as nothing, and extra fields are ignored', () => {
		assert.deepStrictEqual([
			parseMarker(''),
			parseMarker('nope'),
			parseMarker('[]'),
			parseMarker('null'),
			parseMarker('42'),
			parseMarker('{}'),
			parseMarker('{"format":2,"taskId":"t1","createdAt":1,"repoRoot":"/r"}'),
			parseMarker('{"format":1,"createdAt":1,"repoRoot":"/r"}'),
			parseMarker('{"format":1,"taskId":"","createdAt":1,"repoRoot":"/r"}'),
			parseMarker('{"format":1,"taskId":"t1","createdAt":"1","repoRoot":"/r"}'),
			parseMarker('{"format":1,"taskId":"t1","createdAt":1,"repoRoot":""}'),
			parseMarker('{"format":1,"taskId":"t1","createdAt":1,"repoRoot":"/r","link":"node_modules"}'),
		], [
			undefined, undefined, undefined, undefined, undefined, undefined,
			undefined, undefined, undefined, undefined, undefined,
			{ taskId: 't1', createdAt: 1, repoRoot: '/r' },
		]);
	});

	test('an Apply is a turn with a stable name', () => {
		assert.deepStrictEqual([applyTurnId('t1', 1), applyTurnId('t1', 2)], ['apply-t1-1', 'apply-t1-2']);
	});
});
