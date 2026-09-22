/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { CommandOutcome } from '../agent/commandRunner';
import type { AgentCodebaseSearch, Approval, ToolSettings } from '../agent/toolRunner';
import { DEFAULT_ALLOWED } from '../pure/commandSafety';
import { Hit, Rung } from '../pure/index/retrieval';
import { ToolCall } from '../pure/tools';
import { WORKTREE_TOOL_NAMES, WorktreeCommandRunner, WorktreeTools } from '../tasks/worktreeTools';

/** A runner that remembers what it was asked to run and answers from a script. */
class FakeRunner implements WorktreeCommandRunner {

	readonly ran: { command: string; timeoutMs: number; mostChars: number; inside?: string }[] = [];

	constructor(private readonly answer: Partial<CommandOutcome> = {}) { }

	async run(command: string, _signal: AbortSignal, timeoutMs: number, mostChars: number, inside?: string): Promise<CommandOutcome> {
		this.ran.push({ command, timeoutMs, mostChars, ...(inside ? { inside } : {}) });
		return { code: 0, output: '', ms: 12, timedOut: false, cancelled: false, ...this.answer };
	}
}

/** Answers questions from a queue and remembers each one, so a test can say what was asked. */
class Approver {

	readonly asked: { what: string; because: string; offerAlways: boolean }[] = [];
	readonly remembered: string[] = [];

	constructor(private readonly answers: Approval[] = []) { }

	readonly approve = async (what: string, because: string, offerAlways: boolean): Promise<Approval> => {
		this.asked.push({ what, because, offerAlways });
		return this.answers.shift() ?? 'run';
	};

	readonly remember = async (prefix: string): Promise<void> => {
		this.remembered.push(prefix);
	};
}

/** A whole-workspace search that answers from a table. */
class FakeCodebase implements AgentCodebaseSearch {

	readonly asked: { query: string; limit: number }[] = [];

	constructor(private readonly hits: readonly Hit[], private readonly rung: Rung = 'hybrid') { }

	async search(query: string, limit: number): Promise<{ hits: readonly Hit[]; rung: Rung; literal: boolean }> {
		this.asked.push({ query, limit });
		return { hits: this.hits, rung: this.rung, literal: true };
	}
}

const SETTINGS: ToolSettings = { allowedCommands: DEFAULT_ALLOWED, commandTimeoutMs: 5000, searchLimit: 50, codebaseHits: 8, problems: false, problemsWaitMs: 0 };

const NEVER = new AbortController().signal;

function call(name: string, args: Record<string, string> = {}): ToolCall {
	return { name, args, start: 0, end: 0 };
}

/** A temporary worktree holding the given files, and the tools rooted at it. */
interface Bench {
	readonly root: string;
	readonly tools: WorktreeTools;
	readonly runner: FakeRunner;
	readonly approver: Approver;
}

const made: string[] = [];

function bench(files: Record<string, string | Buffer>, options: { answers?: Approval[]; runner?: Partial<CommandOutcome>; settings?: Partial<ToolSettings>; codebase?: AgentCodebaseSearch } = {}): Bench {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-worktree-'));
	made.push(root);
	for (const [relative, content] of Object.entries(files)) {
		const at = path.join(root, ...relative.split('/'));
		fs.mkdirSync(path.dirname(at), { recursive: true });
		fs.writeFileSync(at, content);
	}
	const runner = new FakeRunner(options.runner);
	const approver = new Approver(options.answers);
	const tools = new WorktreeTools(root, runner, () => ({ ...SETTINGS, ...options.settings }), approver.approve, approver.remember, undefined, options.codebase);
	return { root, tools, runner, approver };
}

function onDisk(root: string, relative: string): string {
	return fs.readFileSync(path.join(root, ...relative.split('/')), 'utf8');
}

suite('Nexus AI - the agent\'s tools in a worktree', () => {

	teardown(() => {
		for (const root of made.splice(0)) {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	test('answers to the seven built-in names and hands anything else on', async () => {
		const { tools } = bench({});
		const withoutServers = await tools.run(call('get_problems'), NEVER);
		const served = new WorktreeTools(made[0], new FakeRunner(), () => SETTINGS, async () => 'run', async () => { }, async one => ({ ok: true, body: `served ${one.name}`, label: 'served' }));
		const withServers = await served.run(call('files__read', { path: 'x' }), NEVER);
		const missing = await tools.run({ ...call('read_file'), missing: ['path'] }, NEVER);

		assert.deepStrictEqual({ names: WORKTREE_TOOL_NAMES, withoutServers, withServers, missing }, {
			names: ['read_file', 'list_files', 'search_files', 'search_codebase', 'run_command', 'edit_file', 'write_file'],
			// No diagnostics in a worktree, so the name is not taught; one that arrives anyway is answered in words.
			withoutServers: { ok: false, body: 'There is no tool called get_problems any more. Use one of the tools you were given, or say what you could not do.', label: 'get_problems is not connected' },
			withServers: { ok: true, body: 'served files__read', label: 'served' },
			missing: { ok: false, body: 'That call is missing path. Write the call again with path in it.', label: 'read_file — missing path' },
		});
	});

	test('reads a whole file, a window of it, and says when there is nothing there', async () => {
		const { tools } = bench({ 'src/a.ts': 'one\ntwo\nthree\nfour' });
		const whole = await tools.run(call('read_file', { path: 'src/a.ts' }), NEVER);
		const window = await tools.run(call('read_file', { path: './src/a.ts', start: '2', end: '3' }), NEVER);
		const missing = await tools.run(call('read_file', { path: 'src/b.ts' }), NEVER);
		const past = await tools.run(call('read_file', { path: 'src/a.ts', start: '9' }), NEVER);
		const folder = await tools.run(call('read_file', { path: 'src' }), NEVER);

		assert.deepStrictEqual({ whole, window, missing, past, folder }, {
			whole: { ok: true, body: 'src/a.ts (4 lines)\n\none\ntwo\nthree\nfour', label: 'Read src/a.ts', detail: 'src/a.ts (4 lines)' },
			window: { ok: true, body: 'src/a.ts lines 2-3 of 4\n\ntwo\nthree', label: 'Read src/a.ts', detail: 'src/a.ts lines 2-3 of 4' },
			missing: { ok: false, body: 'There is no file at src/b.ts. Use search or list_files to find the right path.', label: 'src/b.ts is not there' },
			past: { ok: false, body: 'src/a.ts has only 4 lines, so line 9 is past the end.', label: 'src/a.ts is 4 lines' },
			folder: { ok: false, body: 'There is no file at src. Use search or list_files to find the right path.', label: 'src is not there' },
		});
	});

	test('a binary is not read, and a byte-order mark is not shown', async () => {
		const { tools } = bench({
			'img.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
			'marked.txt': '\uFEFFa\nb',
		});
		assert.deepStrictEqual({
			binary: await tools.run(call('read_file', { path: 'img.png' }), NEVER),
			marked: await tools.run(call('read_file', { path: 'marked.txt' }), NEVER),
		}, {
			binary: { ok: false, body: 'That file is binary or too large to read.', label: 'Could not read img.png' },
			marked: { ok: true, body: 'marked.txt (2 lines)\n\na\nb', label: 'Read marked.txt', detail: 'marked.txt (2 lines)' },
		});
	});

	test('refuses a path that leaves the worktree, however it is written', async () => {
		const { root, tools } = bench({ 'a.ts': 'x' });
		const labels: Record<string, string> = {};
		for (const written of ['../a.ts', '/etc/passwd', 'C:\\Windows\\x', '~/.ssh/id_rsa', 'src/../../a.ts', root + '/a.ts', '']) {
			labels[`read ${written}`] = (await tools.run(call('read_file', { path: written }), NEVER)).label;
			labels[`write ${written}`] = (await tools.run(call('write_file', { path: written, content: 'y' }), NEVER)).label;
			labels[`edit ${written}`] = (await tools.run(call('edit_file', { path: written, search: 'x', replace: 'y' }), NEVER)).label;
		}
		const listed = (await tools.run(call('list_files', { path: '..' }), NEVER)).label;
		const outside = fs.existsSync(path.join(root, '..', 'a.ts'));

		assert.deepStrictEqual({ labels, listed, outside, touched: [...tools.touched] }, {
			labels: {
				'read ../a.ts': 'Refused to read ../a.ts', 'write ../a.ts': 'Refused to write ../a.ts', 'edit ../a.ts': 'Refused to change ../a.ts',
				'read /etc/passwd': 'Refused to read /etc/passwd', 'write /etc/passwd': 'Refused to write /etc/passwd', 'edit /etc/passwd': 'Refused to change /etc/passwd',
				// Backslashes are read as separators, so the drive letter is what refuses it.
				'read C:\\Windows\\x': 'Refused to read C:/Windows/x', 'write C:\\Windows\\x': 'Refused to write C:/Windows/x', 'edit C:\\Windows\\x': 'Refused to change C:/Windows/x',
				'read ~/.ssh/id_rsa': 'Refused to read ~/.ssh/id_rsa', 'write ~/.ssh/id_rsa': 'Refused to write ~/.ssh/id_rsa', 'edit ~/.ssh/id_rsa': 'Refused to change ~/.ssh/id_rsa',
				'read src/../../a.ts': 'Refused to read src/../../a.ts', 'write src/../../a.ts': 'Refused to write src/../../a.ts', 'edit src/../../a.ts': 'Refused to change src/../../a.ts',
				// The worktree's own absolute path is still an absolute path: the model was taught relative ones.
				[`read ${root}/a.ts`]: `Refused to read ${root}/a.ts`, [`write ${root}/a.ts`]: `Refused to write ${root}/a.ts`, [`edit ${root}/a.ts`]: `Refused to change ${root}/a.ts`,
				'read ': 'Refused to read ', 'write ': 'Refused to write ', 'edit ': 'Refused to change ',
			},
			listed: 'Refused to list ..',
			outside: false,
			touched: [],
		});
	});

	test('lists folders before files, to a depth, and never walks into what is not source', async () => {
		const { tools } = bench({
			'src/a.ts': '', 'src/deep/b.ts': '', 'README.md': '', 'node_modules/x/index.js': '', '.git/HEAD': '', 'dist/out.js': '',
		});
		assert.deepStrictEqual({
			shallow: await tools.run(call('list_files'), NEVER),
			deeper: (await tools.run(call('list_files', { depth: '2' }), NEVER)).body,
			inside: (await tools.run(call('list_files', { path: 'src', depth: '3' }), NEVER)).body,
			empty: await tools.run(call('list_files', { path: 'nowhere' }), NEVER),
			prompt: await tools.listing('', 4, 400),
		}, {
			shallow: { ok: true, body: '. contains:\nsrc/\nREADME.md', label: 'Listed .', detail: 'src/\nREADME.md' },
			deeper: '. contains:\nsrc/\nsrc/deep/\nsrc/a.ts\nREADME.md',
			inside: 'src contains:\ndeep/\ndeep/b.ts\na.ts',
			empty: { ok: false, body: 'nowhere is empty, or is not a folder.', label: 'nowhere is empty' },
			prompt: ['src/', 'src/deep/', 'src/deep/b.ts', 'src/a.ts', 'README.md'],
		});
	});

	test('searches by word and by pattern, and narrows by a glob', async () => {
		const { tools } = bench({
			'src/a.ts': 'const total = 1;\nconst sum = total + 1;',
			'src/b.js': 'let total = 2;',
			'docs/n.md': 'total',
			'node_modules/m/index.js': 'total',
			'img.png': Buffer.from([0x00, 0x74, 0x6f, 0x74, 0x61, 0x6c]),
		});
		assert.deepStrictEqual({
			literal: await tools.run(call('search_files', { query: 'total' }), NEVER),
			pattern: (await tools.run(call('search_files', { query: '^const \\w+ =', regex: 'true' }), NEVER)).body,
			narrowed: (await tools.run(call('search_files', { query: 'total', glob: '**/*.ts' }), NEVER)).body,
			braces: (await tools.run(call('search_files', { query: 'total', glob: 'src/*.{ts,js}' }), NEVER)).label,
			miss: await tools.run(call('search_files', { query: 'nowhere' }), NEVER),
			bad: await tools.run(call('search_files', { query: '(', regex: 'yes' }), NEVER),
			empty: await tools.run(call('search_files', { query: ' ' }), NEVER),
		}, {
			// A folder's own files before its subfolders, and neither node_modules nor a binary looked at.
			literal: {
				ok: true,
				body: '4 matches for total:\ndocs/n.md:1: total\nsrc/a.ts:1: const total = 1;\nsrc/a.ts:2: const sum = total + 1;\nsrc/b.js:1: let total = 2;',
				label: 'Searched for total — 4 hits',
				detail: 'docs/n.md:1: total\nsrc/a.ts:1: const total = 1;\nsrc/a.ts:2: const sum = total + 1;\nsrc/b.js:1: let total = 2;',
			},
			pattern: '2 matches for ^const \\w+ =:\nsrc/a.ts:1: const total = 1;\nsrc/a.ts:2: const sum = total + 1;',
			narrowed: '2 matches for total:\nsrc/a.ts:1: const total = 1;\nsrc/a.ts:2: const sum = total + 1;',
			braces: 'Searched for total — 3 hits',
			miss: { ok: true, body: 'Nothing matches nowhere in **/*.', label: 'No match for nowhere', detail: 'searched 4 files' },
			bad: { ok: false, body: 'That is not a valid regular expression: Invalid regular expression: /(/i: Unterminated group', label: 'Bad pattern' },
			empty: { ok: false, body: 'The query was empty.', label: 'Empty search' },
		});
	});

	test('a search says when it stopped early, at a hundred hits or at the file limit', async () => {
		const { tools } = bench({
			'big.txt': Array.from({ length: 150 }, () => 'needle').join('\n'),
			'other.txt': 'needle',
		}, { settings: { searchLimit: 1 } });
		const capped = await tools.run(call('search_files', { query: 'needle' }), NEVER);
		const limited = await tools.run(call('search_files', { query: 'absent', glob: '*.txt' }), NEVER);

		assert.deepStrictEqual({
			hits: capped.detail?.split('\n').length,
			tail: capped.body.slice(capped.body.lastIndexOf('\n')),
			label: capped.label,
			limited,
		}, {
			hits: 100,
			tail: '\n… stopped at 100 matches; narrow the query or the glob.',
			label: 'Searched for needle — 100 hits',
			limited: { ok: true, body: 'Nothing matches absent in *.txt. Only the first 1 files matching *.txt were looked at, so narrow the glob and try again.', label: 'No match for absent', detail: 'searched 1 files' },
		});
	});

	test('changes a file where the lines are, and re-indents where they nearly are', async () => {
		const { root, tools, approver } = bench({ 'src/a.ts': 'function f() {\n\treturn 0;\n}\n' });
		const exact = await tools.run(call('edit_file', { path: 'src/a.ts', search: '\treturn 0;', replace: '\treturn 1;' }), NEVER);
		const afterExact = onDisk(root, 'src/a.ts');
		const loose = await tools.run(call('edit_file', { path: 'src/a.ts', search: 'return 1;', replace: 'const two = 2;\nreturn two;' }), NEVER);
		const afterLoose = onDisk(root, 'src/a.ts');

		assert.deepStrictEqual({ exact, afterExact, loose, afterLoose, touched: [...tools.touched], asked: approver.asked }, {
			exact: { ok: true, body: 'src/a.ts changed: 1 line replaced with 1.', label: 'Changed src/a.ts', detail: '-1 +1', wrote: 'src/a.ts' },
			afterExact: 'function f() {\n\treturn 1;\n}\n',
			loose: { ok: true, body: 'src/a.ts changed: 1 line replaced with 2. The lines were found only after ignoring indentation, and the replacement was re-indented to match the file.', label: 'Changed src/a.ts', detail: '-1 +2', wrote: 'src/a.ts' },
			afterLoose: 'function f() {\n\tconst two = 2;\n\treturn two;\n}\n',
			touched: ['src/a.ts'],
			// An ordinary file is changed without anybody being asked.
			asked: [],
		});
	});

	test('refuses an edit it cannot place and shows what it looked for', async () => {
		const { root, tools } = bench({ 'src/a.ts': 'a\nb\na\n', 'img.png': Buffer.from([0x00, 0x01]) });
		assert.deepStrictEqual({
			ambiguous: await tools.run(call('edit_file', { path: 'src/a.ts', search: 'a', replace: 'c' }), NEVER),
			notFound: await tools.run(call('edit_file', { path: 'src/a.ts', search: 'zzz', replace: 'c' }), NEVER),
			missing: await tools.run(call('edit_file', { path: 'src/b.ts', search: 'a', replace: 'c' }), NEVER),
			binary: await tools.run(call('edit_file', { path: 'img.png', search: 'a', replace: 'c' }), NEVER),
			empty: await tools.run(call('edit_file', { path: 'src/a.ts', search: ' ', replace: 'c' }), NEVER),
			untouched: onDisk(root, 'src/a.ts'),
			touched: [...tools.touched],
		}, {
			ambiguous: {
				ok: false,
				body: 'That edit was not applied: those lines appear more than once, so there is no telling which was meant. Read src/a.ts again and quote the lines exactly as they are.',
				label: 'Could not change src/a.ts',
				detail: 'those lines appear more than once, so there is no telling which was meant\n\nIt looked for:\na',
			},
			notFound: {
				ok: false,
				body: 'That edit was not applied: the lines it asked to change are not in the file. Read src/a.ts again and quote the lines exactly as they are.',
				label: 'Could not change src/a.ts',
				detail: 'the lines it asked to change are not in the file\n\nIt looked for:\nzzz',
			},
			missing: {
				ok: false,
				body: 'That edit was not applied: that file is not in the workspace. Read src/b.ts again and quote the lines exactly as they are.',
				label: 'Could not change src/b.ts',
				detail: 'that file is not in the workspace\n\nIt looked for:\na',
			},
			binary: {
				ok: false,
				body: 'That edit was not applied: that file is binary or too large to change. Read img.png again and quote the lines exactly as they are.',
				label: 'Could not change img.png',
				detail: 'that file is binary or too large to change\n\nIt looked for:\na',
			},
			empty: { ok: false, body: 'edit_file needs the lines that are in the file now. To make a new file use write_file.', label: 'Refused an empty edit to src/a.ts' },
			untouched: 'a\nb\na\n',
			touched: [],
		});
	});

	test('asks before touching a guarded file, and no is no', async () => {
		const { root, tools, approver } = bench({ '.env': 'A=1\n' }, { answers: ['skip', 'run', 'skip', 'run'] });
		const declined = await tools.run(call('edit_file', { path: '.env', search: 'A=1', replace: 'A=2' }), NEVER);
		const untouched = onDisk(root, '.env');
		const allowed = await tools.run(call('edit_file', { path: '.env', search: 'A=1', replace: 'A=2' }), NEVER);
		const changed = onDisk(root, '.env');
		const declinedWrite = await tools.run(call('write_file', { path: '.env', content: 'A=3\n' }), NEVER);
		const created = await tools.run(call('write_file', { path: 'deploy/.env.local', content: 'B=1' }), NEVER);

		assert.deepStrictEqual({ declined, untouched, allowed, changed, declinedWrite, created, asked: approver.asked, touched: [...tools.touched] }, {
			declined: { ok: false, declined: true, body: 'The person said no to changing .env.', label: 'Did not change .env', detail: 'this file usually holds secrets' },
			untouched: 'A=1\n',
			allowed: { ok: true, body: '.env changed: 1 line replaced with 1.', label: 'Changed .env', detail: '-1 +1', wrote: '.env' },
			changed: 'A=2\n',
			declinedWrite: { ok: false, declined: true, body: 'The person said no to writing .env.', label: 'Did not write .env', detail: 'this file usually holds secrets' },
			created: { ok: true, body: 'deploy/.env.local created — 1 line.', label: 'Created deploy/.env.local', wrote: 'deploy/.env.local', created: true },
			// A change to a file is asked without "always" on offer; a command is (below).
			asked: [
				{ what: 'change .env', because: 'this file usually holds secrets', offerAlways: false },
				{ what: 'change .env', because: 'this file usually holds secrets', offerAlways: false },
				{ what: 'replace .env', because: 'this file usually holds secrets', offerAlways: false },
				{ what: 'create deploy/.env.local', because: 'this file usually holds secrets', offerAlways: false },
			],
			touched: ['.env', 'deploy/.env.local'],
		});
	});

	test('keeps a byte-order mark where the file had one', async () => {
		const { root, tools } = bench({ 'marked.txt': '\uFEFFa\nb', 'plain.txt': 'a\nb' });
		await tools.run(call('edit_file', { path: 'marked.txt', search: 'a', replace: 'c' }), NEVER);
		await tools.run(call('edit_file', { path: 'plain.txt', search: 'a', replace: 'c' }), NEVER);
		await tools.run(call('write_file', { path: 'marked.txt', content: 'whole' }), NEVER);
		const rewritten = fs.readFileSync(path.join(root, 'marked.txt'));

		assert.deepStrictEqual({
			marked: [...fs.readFileSync(path.join(root, 'marked.txt')).subarray(0, 3)],
			plain: onDisk(root, 'plain.txt'),
			rewritten: rewritten.subarray(3).toString('utf8'),
			rewrittenMark: [...rewritten.subarray(0, 3)],
		}, {
			marked: [0xef, 0xbb, 0xbf],
			plain: 'c\nb',
			rewritten: 'whole',
			rewrittenMark: [0xef, 0xbb, 0xbf],
		});
	});

	test('writes a new file, folders and all, and says when it would change nothing', async () => {
		const { root, tools, approver } = bench({});
		const created = await tools.run(call('write_file', { path: 'src/new/deep/x.ts', content: 'hi\nthere' }), NEVER);
		const onDiskAfter = onDisk(root, 'src/new/deep/x.ts');
		const same = await tools.run(call('write_file', { path: 'src/new/deep/x.ts', content: 'hi\nthere' }), NEVER);
		const replaced = await tools.run(call('write_file', { path: 'src/new/deep/x.ts', content: 'bye' }), NEVER);
		const emptied = await tools.run(call('write_file', { path: 'src/new/empty.ts', content: '' }), NEVER);
		const folder = await tools.run(call('write_file', { path: 'src/new', content: 'x' }), NEVER);

		assert.deepStrictEqual({ created, onDiskAfter, same, replaced, emptied, folder: folder.label, asked: approver.asked, touched: [...tools.touched] }, {
			created: { ok: true, body: 'src/new/deep/x.ts created — 2 lines.', label: 'Created src/new/deep/x.ts', wrote: 'src/new/deep/x.ts', created: true },
			onDiskAfter: 'hi\nthere',
			same: { ok: false, body: 'src/new/deep/x.ts was not written: the file already says exactly that', label: 'Could not write src/new/deep/x.ts', detail: 'the file already says exactly that' },
			replaced: { ok: true, body: 'src/new/deep/x.ts replaced — 1 line.', label: 'Rewrote src/new/deep/x.ts', wrote: 'src/new/deep/x.ts' },
			emptied: { ok: true, body: 'src/new/empty.ts created — 0 lines.', label: 'Created src/new/empty.ts', wrote: 'src/new/empty.ts', created: true },
			folder: 'Could not write src/new',
			// A new file in the workspace is what the task was set to make: no question.
			asked: [],
			touched: ['src/new/deep/x.ts', 'src/new/empty.ts'],
		});
	});

	test('refuses a forbidden command whatever the list says', async () => {
		const { tools, runner, approver } = bench({}, { settings: { allowedCommands: ['sudo', 'rm'] } });
		assert.deepStrictEqual({
			refused: await tools.run(call('run_command', { command: 'sudo rm -rf /' }), NEVER),
			wiped: (await tools.run(call('run_command', { command: 'rm -rf ../' }), NEVER)).label,
			empty: await tools.run(call('run_command', { command: '  ' }), NEVER),
			ran: runner.ran,
			asked: approver.asked,
		}, {
			refused: {
				ok: false,
				body: 'That command was refused and did not run: it asks for administrator rights. Do not try it again; do the work another way or say you cannot.',
				label: 'Refused `sudo rm -rf /`',
				detail: 'it asks for administrator rights',
			},
			wiped: 'Refused `rm -rf ../`',
			empty: { ok: false, body: 'There was no command to run.', label: 'Empty command' },
			ran: [],
			asked: [],
		});
	});

	test('asks about an unknown command, remembers an always, and takes no for an answer', async () => {
		const { tools, runner, approver } = bench({}, { answers: ['always', 'skip', 'run'] });
		const labels: string[] = [];
		const always = await tools.run(call('run_command', { command: 'make lint' }), NEVER, label => labels.push(label));
		const declined = await tools.run(call('run_command', { command: 'make docs' }), NEVER, label => labels.push(label));
		const once = await tools.run(call('run_command', { command: 'make\nclean' }), NEVER);

		assert.deepStrictEqual({ always: always.label, declined, once: once.label, labels, ran: runner.ran.map(one => one.command), asked: approver.asked, remembered: approver.remembered }, {
			always: 'Ran `make lint` — exited 0',
			declined: { ok: false, declined: true, body: 'The person said no to `make docs`, so it did not run.', label: 'Did not run `make docs`', detail: 'you said no' },
			// A newline in a command is a space: a model writes one and a shell would read it as two commands.
			once: 'Ran `make clean` — exited 0',
			labels: ['Waiting for you to allow `make lint`', 'Waiting for you to allow `make docs`'],
			ran: ['make lint', 'make clean'],
			// A command, unlike a change to a file, is worth an "always".
			asked: [
				{ what: 'make lint', because: 'it is not on the list of commands that run by themselves', offerAlways: true },
				{ what: 'make docs', because: 'it is not on the list of commands that run by themselves', offerAlways: true },
				{ what: 'make clean', because: 'it is not on the list of commands that run by themselves', offerAlways: true },
			],
			remembered: ['make lint'],
		});
	});

	test('runs an allowed command in the worktree and says how it ended', async () => {
		const passing = bench({}, { runner: { output: '  4 passing\n' } });
		const failing = bench({}, { runner: { code: 1, output: '1 failing' } });
		const timedOut = bench({}, { runner: { code: null, timedOut: true }, settings: { commandTimeoutMs: 250 } });
		const stopped = bench({}, { runner: { code: null, cancelled: true } });
		const unstartable = bench({}, { runner: { failed: 'there is no folder open to run it in' } });

		assert.deepStrictEqual({
			passing: await passing.tools.run(call('run_command', { command: 'npm test' }), NEVER),
			failing: await failing.tools.run(call('run_command', { command: 'npm test' }), NEVER),
			timedOut: (await timedOut.tools.run(call('run_command', { command: 'npm test' }), NEVER)).label,
			stopped: (await stopped.tools.run(call('run_command', { command: 'npm test' }), NEVER)).label,
			unstartable: await unstartable.tools.run(call('run_command', { command: 'npm test' }), NEVER),
			ran: passing.runner.ran,
			asked: passing.approver.asked,
		}, {
			// `ran` is present only where a process really ran, which is what tells a red test suite
			// apart from a command that was refused or never started.
			passing: { ok: true, body: '`npm test` exited 0.\n\n4 passing', label: 'Ran `npm test` — exited 0', detail: '4 passing', ms: 12, ran: { code: 0, timedOut: false, cancelled: false } },
			failing: { ok: false, body: '`npm test` exited 1.\n\n1 failing', label: 'Ran `npm test` — exited 1', detail: '1 failing', ms: 12, ran: { code: 1, timedOut: false, cancelled: false } },
			timedOut: 'Ran `npm test` — timed out after 250ms and was killed',
			stopped: 'Ran `npm test` — was stopped',
			unstartable: { ok: false, body: '`npm test` could not be started: there is no folder open to run it in', label: 'Could not run `npm test`', detail: 'there is no folder open to run it in' },
			// The runner is handed the worktree's timeout and the one result budget; nothing is saved first.
			ran: [{ command: 'npm test', timeoutMs: 5000, mostChars: 12000 }],
			asked: [],
		});
	});

	// `cwd` is not a parameter any tool declares - the parser reads declared parameters only - so it
	// can only come from the loop's own test run. It is checked anyway, because what it carries came
	// out of a file in the repository.
	test('a folder to run in is passed through, and one that climbs out of the worktree is not', async () => {
		const { tools, runner } = bench({});
		await tools.run({ ...call('run_command', { command: 'npm test' }), args: { command: 'npm test', cwd: 'packages/api' } }, NEVER);
		await tools.run({ ...call('run_command', { command: 'npm test' }), args: { command: 'npm test', cwd: '../elsewhere' } }, NEVER);
		await tools.run({ ...call('run_command', { command: 'npm test' }), args: { command: 'npm test', cwd: '/etc' } }, NEVER);
		await tools.run({ ...call('run_command', { command: 'npm test' }), args: { command: 'npm test' } }, NEVER);

		assert.deepStrictEqual(runner.ran.map(one => one.inside), ['packages/api', undefined, undefined, undefined]);
	});

	test('a command that printed nothing is said to have printed nothing', async () => {
		const { tools } = bench({}, { runner: { output: '   \n' } });
		assert.deepStrictEqual(await tools.run(call('run_command', { command: 'tsc' }), NEVER), {
			ok: true, body: '`tsc` exited 0.\n\n(it printed nothing)', label: 'Ran `tsc` — exited 0', detail: '(it printed nothing)', ms: 12,
			ran: { code: 0, timedOut: false, cancelled: false },
		});
	});

	test('the codebase search quotes passages out of the worktree, not out of the index', async () => {
		const codebase = new FakeCodebase([
			{ path: 'src/a.ts', symbol: 'total', startLine: 2, endLine: 3 },
			{ path: 'gone.ts', symbol: 'gone', startLine: 1, endLine: 1 },
			{ path: 'lib/b.ts', symbol: 'b', startLine: 1, endLine: 1 },
		]);
		const { tools } = bench({
			// What is on the worktree's disk is what is quoted: the task has rewritten line 2 since the index was built.
			'src/a.ts': 'import x;\nexport function total() { return 1; }\nexport const y = 2;',
			'lib/b.ts': 'b',
		}, { codebase });
		const found = await tools.run(call('search_codebase', { query: 'how is the total worked out' }), NEVER);
		const scoped = await tools.run(call('search_codebase', { query: 'the total', path: 'src' }), NEVER);

		assert.deepStrictEqual({
			label: found.label,
			detail: found.detail,
			quoted: found.body.includes('src/a.ts:2-3  total\n```typescript\nexport function total() { return 1; }\nexport const y = 2;\n```'),
			goneSkipped: !found.body.includes('gone.ts'),
			scoped: { label: scoped.label, detail: scoped.detail },
			asked: codebase.asked,
		}, {
			label: 'Searched the codebase for "how is the total worked out" — 2 passages',
			detail: 'src/a.ts:2-3\nlib/b.ts:1',
			quoted: true,
			goneSkipped: true,
			scoped: { label: 'Searched the codebase for "the total" — 1 passage', detail: 'src/a.ts:2-3' },
			// A scope over-asks and filters, as the foreground does.
			asked: [{ query: 'how is the total worked out', limit: 8 }, { query: 'the total', limit: 32 }],
		});
	});

	test('the codebase search says which nothing it found', async () => {
		const notIndexed = bench({}, { codebase: new FakeCodebase([], 'none') });
		const nothing = bench({}, { codebase: new FakeCodebase([], 'hybrid') });
		const allGone = bench({}, { codebase: new FakeCodebase([{ path: 'gone.ts', symbol: '', startLine: 1, endLine: 1 }]) });
		const noIndex = bench({});

		assert.deepStrictEqual({
			notIndexed: await notIndexed.tools.run(call('search_codebase', { query: 'anything' }), NEVER),
			nothing: (await nothing.tools.run(call('search_codebase', { query: 'anything' }), NEVER)).label,
			scopedNothing: (await nothing.tools.run(call('search_codebase', { query: 'anything', path: 'src' }), NEVER)).label,
			allGone: await allGone.tools.run(call('search_codebase', { query: 'anything' }), NEVER),
			noIndex: await noIndex.tools.run(call('search_codebase', { query: 'anything' }), NEVER),
			empty: await noIndex.tools.run(call('search_codebase', { query: '' }), NEVER),
		}, {
			notIndexed: {
				ok: true,
				body: 'The workspace is not indexed yet, so this search cannot answer. Use search_files to look for an exact name, or list_files to find your way around.',
				label: 'The workspace is not indexed yet',
			},
			nothing: 'Nothing in the workspace reads like "anything"',
			scopedNothing: 'Nothing under src reads like "anything"',
			allGone: {
				ok: true,
				body: '1 place matched "anything", but the files are no longer readable at those paths - they have been moved, deleted or emptied since the index was built. Rebuild the index, or use search_files to look for the text directly.',
				label: 'What matched "anything" is no longer there',
			},
			noIndex: {
				ok: false,
				body: 'There is no index for this window, so this search cannot answer. Use search_files to look for an exact name, or list_files to find your way around.',
				label: 'Nothing indexed here',
			},
			empty: { ok: false, body: 'The query was empty. Ask it in words, such as "where are expired sessions cleaned up?".', label: 'Empty search' },
		});
	});

	test('a stopped run stops the codebase search', async () => {
		const never = new FakeCodebase([]);
		never.search = () => new Promise(() => { /* an index that is still being built */ });
		const { tools } = bench({}, { codebase: never });
		const stop = new AbortController();
		const answered = tools.run(call('search_codebase', { query: 'anything' }), stop.signal);
		stop.abort();
		assert.deepStrictEqual(await answered, { ok: false, body: 'The search was stopped.', label: 'Stopped' });
	});
});
