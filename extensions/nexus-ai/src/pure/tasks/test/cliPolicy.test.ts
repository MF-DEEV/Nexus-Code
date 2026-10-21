/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { ClaudeVerdict, insideRoot, judgeClaudeAction, linesTakenOut, WriteFacts } from '../cliPolicy';

const ROOT = '/work/repo.worktrees/nexus-fix';

function inside(path: string): string | undefined {
	if (!path.startsWith('/')) {
		return path;
	}
	return path.startsWith(`${ROOT}/`) ? path.slice(ROOT.length + 1) : undefined;
}

function judge(tool_name: string, input: Record<string, unknown>, write: WriteFacts = { inside: undefined, creating: false, removed: 0 }): string {
	const verdict: ClaudeVerdict = judgeClaudeAction({ tool_name, input }, { allowedCommands: ['npm test', 'git status'], inside, write: () => write });
	return verdict.verdict === 'ask' ? `ask ${verdict.kind} ${verdict.what}${verdict.offerAlways ? ' (always)' : ''}` : verdict.verdict;
}

suite('Nexus AI - what a task lets Claude Code do without asking', () => {

	test('reading inside the copy goes ahead, and reading outside it is asked about', () => {
		assert.deepStrictEqual([
			judge('Read', { file_path: `${ROOT}/src/a.ts` }),
			judge('Grep', { pattern: 'x' }),
			judge('Glob', { pattern: '**/*.ts', path: `${ROOT}/src` }),
			judge('Read', { file_path: '/Users/me/.ssh/id_rsa' }),
		], [
			'allow',
			'allow',
			'allow',
			'ask read /Users/me/.ssh/id_rsa',
		]);
	});

	test('a write inside the copy goes through the write guard, and one outside it never happens', () => {
		assert.deepStrictEqual([
			judge('Edit', { file_path: `${ROOT}/src/a.ts` }, { inside: 'src/a.ts', creating: false, removed: 3 }),
			judge('Write', { file_path: `${ROOT}/src/new.ts` }, { inside: 'src/new.ts', creating: true, removed: 0 }),
			judge('Write', { file_path: `${ROOT}/.env` }, { inside: '.env', creating: false, removed: 2 }),
			judge('Edit', { file_path: `${ROOT}/src/big.ts` }, { inside: 'src/big.ts', creating: false, removed: 400 }),
			judge('Write', { file_path: '/etc/hosts' }, { inside: undefined, creating: false, removed: 10 }),
		], [
			'allow',
			'allow',
			'ask replace .env',
			'ask change src/big.ts',
			'deny',
		]);
	});

	test('a command runs on the reader\'s list, is asked about otherwise, and is refused where the panel refuses it', () => {
		assert.deepStrictEqual([
			judge('Bash', { command: 'npm test -- --grep retries' }),
			judge('Bash', { command: 'git push origin main' }),
			judge('Bash', { command: 'rm -rf /' }),
		], [
			'allow',
			'ask command git push origin main (always)',
			'deny',
		]);
	});

	test('the network and anything without a rule are asked about; Claude Code\'s own planning is not', () => {
		assert.deepStrictEqual([
			judge('WebFetch', { url: 'https://example.com/docs' }),
			judge('WebSearch', { query: 'vitest retries' }),
			judge('mcp__github__create_issue', {}),
			judge('TodoWrite', { todos: [] }),
			judge('Task', { description: 'look around' }),
			// The task's own delegation tool, whose helper is held to these same rules.
			judge('mcp__nexus__delegate_task', { agent: 'reviewer', task: 'look' }),
		], [
			'ask fetch https://example.com/docs (always)',
			'ask use a web search for "vitest retries" (always)',
			'ask use mcp__github__create_issue (always)',
			'allow',
			'allow',
			'allow',
		]);
	});

	test('a read-only agent changes no file, inside the copy or out, and still reads and runs', () => {
		const readOnly = (tool_name: string, input: Record<string, unknown>, write: WriteFacts) => judgeClaudeAction({ tool_name, input }, { allowedCommands: ['npm test'], inside, write: () => write, readOnly: true }).verdict;
		assert.deepStrictEqual([
			readOnly('Write', { file_path: `${ROOT}/src/new.ts` }, { inside: 'src/new.ts', creating: true, removed: 0 }),
			readOnly('Edit', { file_path: `${ROOT}/src/a.ts` }, { inside: 'src/a.ts', creating: false, removed: 1 }),
			readOnly('Read', { file_path: `${ROOT}/src/a.ts` }, { inside: undefined, creating: false, removed: 0 }),
			readOnly('Bash', { command: 'npm test' }, { inside: undefined, creating: false, removed: 0 }),
		], ['deny', 'deny', 'allow', 'allow']);
	});

	test('where a path falls, relative to the copy, with the copy itself inside it', () => {
		const roots = ['/private/tmp/wt', '/tmp/wt'];
		assert.deepStrictEqual([
			insideRoot(roots, '/tmp/wt'),
			insideRoot(roots, '.'),
			insideRoot(roots, '/private/tmp/wt/src/a.ts'),
			insideRoot(roots, 'src/a.ts'),
			insideRoot(roots, '/tmp/wt/../other/a.ts'),
			insideRoot(roots, '/etc/hosts'),
			// A root-level search is a search of the copy, not a read outside it.
			judgeClaudeAction({ tool_name: 'Grep', input: { path: '/tmp/wt' } }, { allowedCommands: [], inside: file => insideRoot(roots, file), write: () => ({ inside: undefined, creating: false, removed: 0 }) }).verdict,
		], ['.', '.', 'src/a.ts', 'src/a.ts', undefined, undefined, 'allow']);
	});

	test('how many lines an edit takes out, where it says', () => {
		assert.deepStrictEqual([
			linesTakenOut('Edit', { old_string: 'a\nb\nc' }),
			linesTakenOut('MultiEdit', { edits: [{ old_string: 'a' }, { old_string: 'b\nc' }] }),
			linesTakenOut('Write', { content: 'x' }),
		], [3, 3, undefined]);
	});
});
