/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The agent's tools in a checkout nobody is looking at.
//
// A background task runs in a git worktree of its own, and the executor the panel uses cannot
// work there: it reads files through the editor, lands an edit as an unsaved buffer so that one
// Ctrl+Z takes it back, asks the language servers what a change broke, and roots everything at
// the first workspace folder. None of that is true of a worktree. Nothing has it open, no
// language server watches it, and what is on its disk is the whole truth about it - which is
// also what makes this file simpler than its twin: an edit goes straight to disk, so there is
// nothing to save before a command runs, and `npm test` reads what the model just wrote without
// anything having to be arranged.
//
// What is deliberately the same is every sentence. The model was taught the same seven tools by
// the same protocol, and the trail is read by the same person; a task that says "Read src/a.ts"
// where the panel says "Read src/a.ts" is one product rather than two. So the bodies, labels and
// refusals here are the foreground's with the workspace root swapped for the worktree's, and the
// tests hold what differs - a binary, a byte-order mark, a path resolved on a real disk - rather
// than the wording.
//
// Nothing here imports `vscode`, on purpose: that is what lets the whole executor be driven on a
// temporary folder in the plain node test lane, and a drift test holds it.

import * as fs from 'fs';
import * as path from 'path';
import type { CommandOutcome } from '../agent/commandRunner';
import type { AgentCodebaseSearch, Approval, ToolSettings } from '../agent/toolRunner';
import { failureFirst, MOST_RESULT_CHARS, plainText, ToolExecutor, ToolOutcome, trimResult } from '../pure/agentLoop';
import { judgeCommand } from '../pure/commandSafety';
import { placeEdit, PROBLEMS, sizeOf } from '../pure/edits';
import { globMatcher } from '../pure/index/ignore';
import { citationOf, describeSearchResult, Passage, withinPath } from '../pure/index/retrieval';
import { insideWorkspace, judgeAgentWrite } from '../pure/safety';
import { BuiltInToolName, ToolCall } from '../pure/tools';

/**
 * What runs a command for a task: the foreground's `CommandRunner` rooted at the worktree, or a
 * fake in a test. An interface rather than the class because the class owns a pseudoterminal,
 * which is the one thing in it that needs the editor.
 */
export interface WorktreeCommandRunner {
	/** `inside` is a folder of the worktree, which only the loop's own test run ever asks for. */
	run(command: string, signal: AbortSignal, timeoutMs: number, mostChars: number, inside?: string): Promise<CommandOutcome>;
}

/** The names this executor answers to, in the order the switch below reads them. */
export const WORKTREE_TOOL_NAMES: readonly BuiltInToolName[] = ['read_file', 'list_files', 'search_files', 'search_codebase', 'run_command', 'edit_file', 'write_file'];

/** Folders never worth walking into, whatever the workspace's own excludes say. */
const SKIP = /(^|\/)(node_modules|\.git|out|dist|build|\.build|coverage|target|__pycache__|\.venv|venv)(\/|$)/;

/** What a file holds, or which of the two reasons there is nothing to show for it. */
type Contents =
	| { readonly kind: 'text'; readonly text: string; readonly bom: boolean }
	| { readonly kind: 'missing' }
	| { readonly kind: 'binary' };

/**
 * Resolves with nothing when the run is stopped, and unhooks itself either way.
 *
 * Raced against work that cannot be cancelled from the outside. The listener is removed on the
 * winning path too: an agent run is many steps, and one abandoned listener per step on a signal
 * that lives for the whole run is a leak with a shape nobody looks for.
 */
function whenAborted(signal: AbortSignal): { settled: Promise<undefined>; done(): void } {
	let done = () => { };
	const settled = new Promise<undefined>(resolve => {
		if (signal.aborted) {
			resolve(undefined);
			return;
		}
		const fire = () => resolve(undefined);
		signal.addEventListener('abort', fire, { once: true });
		done = () => signal.removeEventListener('abort', fire);
	});
	return { settled, done: () => done() };
}

/**
 * The seven built-in tools, answered off the disk of one worktree.
 *
 * Every path the model writes is read relative to the worktree and refused where it would leave
 * it; every write lands on disk at once and is remembered in `touched`, which is what the turn's
 * commit row is written from. There is no `get_problems` and nothing about a browser - nothing
 * checks a worktree's files but the commands the model runs in it, and the prompt says so.
 */
export class WorktreeTools implements ToolExecutor {

	/** Worktree-relative paths this executor has written, for the commit row a turn ends with. */
	readonly touched = new Set<string>();
	/** The worktree, resolved once so a prefix check against it means what it says. */
	private readonly root: string;
	/** How the current step says what it is doing, for the moment it stops to ask. */
	private note: ((label: string) => void) | undefined;

	constructor(
		root: string,
		private readonly commands: WorktreeCommandRunner,
		private readonly settings: () => ToolSettings,
		/**
		 * What a person is asked before something guarded happens. Never a modal here - a task runs
		 * while the reader is doing something else, and the question waits on its row - which is
		 * why the third argument says whether "always" is an answer worth offering.
		 */
		private readonly approve: (what: string, because: string, offerAlways: boolean) => Promise<Approval>,
		private readonly remember: (prefix: string) => Promise<void>,
		/**
		 * Anything the seven below do not answer to, which in practice means a tool from a connected
		 * MCP server the reader has already said "always" to. Given as a function for the reason
		 * the foreground gives: the agent sees one list of tools and one protocol, and all that
		 * differs about a server's tool is who runs it.
		 */
		private readonly elsewhere: (call: ToolCall, signal: AbortSignal) => Promise<ToolOutcome | undefined> = async () => undefined,
		/**
		 * The workspace's index, where the window has one. Its hits name files by paths relative to
		 * a root it does not carry, so the same hits are read here out of the worktree instead -
		 * see `searchCodebase` for what that costs.
		 */
		private readonly codebase?: AgentCodebaseSearch,
	) {
		this.root = path.resolve(root);
	}

	async run(call: ToolCall, signal: AbortSignal, note?: (label: string) => void): Promise<ToolOutcome> {
		this.note = note;
		if (call.missing?.length) {
			const said = call.missing.join(', ');
			return {
				ok: false,
				body: `That call is missing ${said}. Write the call again with ${said} in it.`,
				label: `${call.name} — missing ${said}`,
			};
		}
		switch (call.name) {
			case 'read_file': return await this.readFile(call);
			case 'list_files': return await this.listFiles(call);
			case 'search_files': return await this.search(call, signal);
			case 'search_codebase': return await this.searchCodebase(call, signal);
			case 'run_command': return await this.runCommand(call, signal);
			case 'edit_file': return await this.editFile(call);
			case 'write_file': return await this.writeFile(call);
		}
		// A name the parser accepted is a name that was offered, so this is a server's tool. It can
		// still come back undefined - the servers may have changed under a long run - and that is a
		// thing to tell the model rather than to throw past it.
		const answered = await this.elsewhere(call, signal);
		return answered ?? {
			ok: false,
			body: `There is no tool called ${call.name} any more. Use one of the tools you were given, or say what you could not do.`,
			label: `${call.name} is not connected`,
		};
	}

	/**
	 * Where a path the model wrote lands, or nothing where it would land outside the worktree.
	 *
	 * Two checks, and both stay. `insideWorkspace` reads the path as written - absolute,
	 * home-relative and climbing paths are refused before anything touches a disk, which is the
	 * rule the foreground applies and the one a test can hold without a folder. The prefix check
	 * is then what holds for whatever the words did not say: it costs one string comparison, and
	 * it is the line that still refuses on the day a rule above it is loosened.
	 */
	private whereIs(relative: string): string | undefined {
		if (!insideWorkspace(relative)) {
			return undefined;
		}
		const resolved = path.resolve(this.root, relative);
		return resolved === this.root || resolved.startsWith(this.root + path.sep) ? resolved : undefined;
	}

	/**
	 * What is in a file, without its byte-order mark.
	 *
	 * The editor never shows a mark and the model never quotes one, so it is taken off here and
	 * put back by whoever writes the file: matched against a first line that begins with U+FEFF,
	 * an edit to that line would miss, and a file written back without its mark is a change to a
	 * byte the model never meant to touch. Anything with a zero byte in the first kilobyte is a
	 * binary, and scanning one for a word produces matches nobody can act on inside lines
	 * megabytes long.
	 */
	private async contents(at: string): Promise<Contents> {
		let bytes: Buffer;
		try {
			bytes = await fs.promises.readFile(at);
		} catch {
			return { kind: 'missing' };
		}
		if (bytes.byteLength > 2_000_000 || bytes.subarray(0, 1024).includes(0)) {
			return { kind: 'binary' };
		}
		const decoded = bytes.toString('utf8');
		const bom = decoded.charCodeAt(0) === 0xFEFF;
		return { kind: 'text', text: bom ? decoded.slice(1) : decoded, bom };
	}

	/** The text of a file, or nothing where there is no text to be had - for the two searches. */
	private async textOf(at: string): Promise<string | undefined> {
		const found = await this.contents(at);
		return found.kind === 'text' ? found.text : undefined;
	}

	private async readFile(call: ToolCall): Promise<ToolOutcome> {
		const relative = tidyPath(call.args['path']);
		const at = this.whereIs(relative);
		if (!at) {
			return { ok: false, body: `${relative} is outside the workspace and cannot be read.`, label: `Refused to read ${relative}` };
		}
		const found = await this.contents(at);
		if (found.kind === 'missing') {
			return { ok: false, body: `There is no file at ${relative}. Use search or list_files to find the right path.`, label: `${relative} is not there` };
		}
		if (found.kind === 'binary') {
			return { ok: false, body: 'That file is binary or too large to read.', label: `Could not read ${relative}` };
		}
		const lines = found.text.split('\n');
		const from = Math.max(1, numberOf(call.args['start']) ?? 1);
		const to = Math.min(lines.length, numberOf(call.args['end']) ?? lines.length);
		if (from > lines.length) {
			return { ok: false, body: `${relative} has only ${lines.length} lines, so line ${from} is past the end.`, label: `${relative} is ${lines.length} lines` };
		}
		const body = lines.slice(from - 1, to).join('\n');
		const whole = from === 1 && to === lines.length;
		const header = whole ? `${relative} (${lines.length} lines)` : `${relative} lines ${from}-${to} of ${lines.length}`;
		return {
			ok: true,
			body: `${header}\n\n${trimResult(body)}`,
			label: `Read ${relative}`,
			detail: header,
		};
	}

	private async listFiles(call: ToolCall): Promise<ToolOutcome> {
		const relative = tidyPath(call.args['path'] ?? '');
		if (relative && !this.whereIs(relative)) {
			return { ok: false, body: `${relative} is outside the workspace.`, label: `Refused to list ${relative}` };
		}
		const found = await this.listing(relative, Math.min(4, Math.max(1, numberOf(call.args['depth']) ?? 1)), 400);
		if (found.length === 0) {
			return { ok: false, body: `${relative || '.'} is empty, or is not a folder.`, label: `${relative || 'the workspace'} is empty` };
		}
		const where = relative || '.';
		return {
			ok: true,
			body: `${where} contains:\n${found.join('\n')}`,
			label: `Listed ${where}`,
			detail: found.join('\n'),
		};
	}

	/**
	 * What is in a folder, depth-first, folders before files. Public because the same answer is
	 * what the task's system prompt is built from - one walk, one set of rules about what is
	 * worth showing, rather than a second listing that disagrees about node_modules.
	 */
	async listing(relative: string, depth: number, most: number): Promise<string[]> {
		const base = relative ? this.whereIs(relative) : this.root;
		if (!base) {
			return [];
		}
		const found: string[] = [];
		const walk = async (at: string, prefix: string, left: number): Promise<void> => {
			if (left <= 0 || found.length >= most) {
				return;
			}
			let entries: fs.Dirent[];
			try {
				entries = await fs.promises.readdir(at, { withFileTypes: true });
			} catch {
				return;
			}
			for (const entry of entries.sort(byName)) {
				const here = prefix ? `${prefix}/${entry.name}` : entry.name;
				if (SKIP.test(`/${here}`)) {
					continue;
				}
				if (entry.isDirectory()) {
					found.push(`${here}/`);
					await walk(path.join(at, entry.name), here, left - 1);
				} else {
					found.push(here);
				}
			}
		};
		await walk(base, '', depth);
		return found;
	}

	private async search(call: ToolCall, signal: AbortSignal): Promise<ToolOutcome> {
		const query = call.args['query'] ?? '';
		if (query.trim().length === 0) {
			return { ok: false, body: 'The query was empty.', label: 'Empty search' };
		}
		const asRegex = /^(true|yes|1)$/i.test(call.args['regex'] ?? '');
		let matcher: RegExp;
		try {
			matcher = new RegExp(asRegex ? query : escapeRegex(query), 'i');
		} catch (error) {
			return { ok: false, body: `That is not a valid regular expression: ${messageOf(error)}`, label: 'Bad pattern' };
		}
		const glob = call.args['glob']?.trim() || '**/*';
		const limit = this.settings().searchLimit;
		const files = await this.files(globMatcher(glob), limit + 1, signal);
		const capped = files.length > limit;
		const hits: string[] = [];
		let looked = 0;
		for (const relative of files.slice(0, limit)) {
			if (signal.aborted || hits.length >= 100) {
				break;
			}
			looked++;
			const text = await this.textOf(path.join(this.root, relative));
			if (text === undefined) {
				continue;
			}
			text.split('\n').forEach((line, at) => {
				if (hits.length < 100 && matcher.test(line)) {
					hits.push(`${relative}:${at + 1}: ${line.trim().slice(0, 200)}`);
				}
			});
		}
		if (hits.length === 0) {
			const narrow = capped ? ` Only the first ${limit} files matching ${glob} were looked at, so narrow the glob and try again.` : '';
			return { ok: true, body: `Nothing matches ${query} in ${glob}.${narrow}`, label: `No match for ${query}`, detail: `searched ${looked} files` };
		}
		const more = hits.length >= 100 ? '\n… stopped at 100 matches; narrow the query or the glob.' : '';
		return {
			ok: true,
			body: `${hits.length} match${hits.length === 1 ? '' : 'es'} for ${query}:\n${hits.join('\n')}${more}`,
			label: `Searched for ${query} — ${hits.length} hit${hits.length === 1 ? '' : 's'}`,
			detail: hits.join('\n'),
		};
	}

	/**
	 * Every file under the worktree the glob names, up to `most` of them.
	 *
	 * A folder's own files come before its subfolders, deliberately: a search that stops at the
	 * limit has then looked at the top of the tree - the manifests and entry points - rather than
	 * at whatever folder sorts first. Symbolic links are left alone, as the skipped folders are.
	 */
	private async files(wanted: RegExp, most: number, signal: AbortSignal): Promise<string[]> {
		const found: string[] = [];
		const walk = async (at: string, prefix: string): Promise<void> => {
			let entries: fs.Dirent[];
			try {
				entries = await fs.promises.readdir(at, { withFileTypes: true });
			} catch {
				return;
			}
			entries.sort((left, right) => left.name.localeCompare(right.name));
			const kept = entries.filter(entry => !SKIP.test(`/${prefix ? `${prefix}/${entry.name}` : entry.name}`));
			for (const entry of kept) {
				if (found.length >= most || signal.aborted) {
					return;
				}
				const here = prefix ? `${prefix}/${entry.name}` : entry.name;
				if (entry.isFile() && wanted.test(here)) {
					found.push(here);
				}
			}
			for (const entry of kept) {
				if (found.length >= most || signal.aborted) {
					return;
				}
				if (entry.isDirectory()) {
					await walk(path.join(at, entry.name), prefix ? `${prefix}/${entry.name}` : entry.name);
				}
			}
		};
		await walk(this.root, '');
		return found;
	}

	/**
	 * Find code by what it does, read out of the worktree.
	 *
	 * The index is the workspace's - built by the panel over the main checkout, and shared here
	 * rather than built again per task, because a second index per worktree is minutes of an
	 * embedder's time for a copy of the same files. Its hits carry a path relative to a root they
	 * do not name, which is exactly what makes them reusable: the same relative path is read out of
	 * the worktree, so what is quoted is what the task's copy holds, including what the task has
	 * written since. What that does not fix is the line numbers, which are the index's - a window
	 * quoted out of a file the task has added thirty lines to is the right file and the wrong
	 * lines - and a file the task created is not in the index at all. Both are the limitation the
	 * foreground already documents, and `read_file` is the way to see a file as it is now.
	 *
	 * A miss is a result, not an empty answer, and it never asks the reader anything - for the
	 * reasons the foreground gives.
	 */
	private async searchCodebase(call: ToolCall, signal: AbortSignal): Promise<ToolOutcome> {
		const query = (call.args['query'] ?? '').trim();
		if (query.length === 0) {
			return { ok: false, body: 'The query was empty. Ask it in words, such as "where are expired sessions cleaned up?".', label: 'Empty search' };
		}
		if (!this.codebase) {
			return {
				ok: false,
				body: 'There is no index for this window, so this search cannot answer. Use search_files to look for an exact name, or list_files to find your way around.',
				label: 'Nothing indexed here',
			};
		}

		const scope = tidyPath(call.args['path'] ?? '');
		// Clamped here rather than trusted: a setting is a number a person may type, and 0 turns
		// every search into a truthful-looking "nothing matched" while a negative one makes
		// `slice(0, -1)` quietly drop the best hit.
		const most = Math.max(1, Math.min(50, Math.floor(this.settings().codebaseHits) || 8));
		// Over-asked and then filtered, because a scope is applied to the hits rather than passed
		// into the retriever. Raced against Stop rather than merely checked afterwards: the first
		// call in a window with no index yet builds the lexical half before it can answer, and a
		// Stop pressed during that has to stop this run.
		const stop = whenAborted(signal);
		const found = await Promise.race([
			this.codebase.search(query, scope ? most * 4 : most, signal),
			stop.settled,
		]).finally(stop.done);
		if (!found || signal.aborted) {
			return { ok: false, body: 'The search was stopped.', label: 'Stopped' };
		}

		const within = withinPath(found.hits, scope);
		const passages: Passage[] = [];
		for (const hit of within.slice(0, most)) {
			if (signal.aborted) {
				return { ok: false, body: 'The search was stopped.', label: 'Stopped' };
			}
			const at = this.whereIs(hit.path);
			const text = at ? await this.textOf(at) : undefined;
			if (text === undefined) {
				// Deleted or unreadable since it was indexed - or deleted by this task. A hit nobody
				// can read is not one, and quoting the index's own copy is how a snippet comes to
				// disagree with the file.
				continue;
			}
			const lines = text.split('\n');
			const body = lines.slice(Math.max(0, hit.startLine - 1), hit.endLine).join('\n');
			// A file that has shrunk since it was indexed leaves nothing in the window, and an empty
			// fence under a `path:100-120` label is a passage that says the code is blank.
			if (body.trim().length > 0) {
				passages.push({ hit, text: body });
			}
		}

		const body = describeSearchResult({
			passages,
			query,
			rung: found.rung,
			literal: found.literal,
			// Two thirds of one result, so a search that finds a great deal still leaves the model
			// room to have read something else this step.
			budget: Math.floor(MOST_RESULT_CHARS * 0.66),
			path: scope || undefined,
		});
		if (passages.length === 0 && within.length > 0) {
			return {
				ok: true,
				body: `${within.length} place${within.length === 1 ? '' : 's'} matched "${query}", but the files are no longer readable at those paths - they have been moved, deleted or emptied since the index was built. Rebuild the index, or use search_files to look for the text directly.`,
				label: `What matched "${query}" is no longer there`,
			};
		}
		if (passages.length === 0) {
			const nothing = found.rung === 'none'
				? 'The workspace is not indexed yet'
				: `Nothing ${scope ? `under ${scope}` : 'in the workspace'} reads like "${query}"`;
			return { ok: true, body, label: nothing };
		}
		return {
			ok: true,
			body,
			label: `Searched the codebase for "${query}" — ${passages.length} passage${passages.length === 1 ? '' : 's'}`,
			detail: passages.map(one => citationOf(one.hit)).join('\n'),
		};
	}

	/**
	 * A command in the worktree. The same judgement as the foreground's and the same three
	 * answers; what is missing is the save step, because there is nothing unsaved here, and the
	 * server route, because a task is taught no `start_server` - a dev server in a worktree
	 * nobody is looking at is a port taken from the one the reader is.
	 */
	private async runCommand(call: ToolCall, signal: AbortSignal): Promise<ToolOutcome> {
		const command = (call.args['command'] ?? '').trim().replace(/\r?\n+/g, ' ');
		if (command.length === 0) {
			return { ok: false, body: 'There was no command to run.', label: 'Empty command' };
		}
		const settings = this.settings();
		const judged = judgeCommand(command, settings.allowedCommands);
		if (judged.verdict === 'refuse') {
			return {
				ok: false,
				body: `That command was refused and did not run: ${judged.because}. Do not try it again; do the work another way or say you cannot.`,
				label: `Refused \`${command}\``,
				detail: judged.because,
			};
		}
		if (judged.verdict === 'ask') {
			this.note?.(`Waiting for you to allow \`${command}\``);
			const answer = await this.approve(command, judged.because, true);
			if (answer === 'skip') {
				return {
					ok: false,
					declined: true,
					body: `The person said no to \`${command}\`, so it did not run.`,
					label: `Did not run \`${command}\``,
					detail: 'you said no',
				};
			}
			if (answer === 'always') {
				await this.remember(command);
			}
		}

		const outcome = await this.commands.run(command, signal, settings.commandTimeoutMs, MOST_RESULT_CHARS, folderIn(call.args['cwd']));
		if (outcome.failed) {
			return { ok: false, body: `\`${command}\` could not be started: ${outcome.failed}`, label: `Could not run \`${command}\``, detail: outcome.failed };
		}
		// The same two changes as the foreground's: the escape codes out, and a failing command cut
		// from its first failure rather than from its middle.
		const said = plainText(outcome.output).trim();
		const printed = said.length > 0 ? (outcome.code === 0 ? trimResult(said) : failureFirst(said)) : '(it printed nothing)';
		const ended = outcome.timedOut
			? `timed out after ${settings.commandTimeoutMs}ms and was killed`
			: outcome.cancelled ? 'was stopped' : `exited ${outcome.code}`;
		return {
			ok: !outcome.timedOut && outcome.code === 0,
			body: `\`${command}\` ${ended}.\n\n${printed}`,
			label: `Ran \`${command}\` — ${ended}`,
			detail: printed,
			ms: outcome.ms,
			ran: { code: outcome.code, timedOut: outcome.timedOut, cancelled: outcome.cancelled },
		};
	}

	private async editFile(call: ToolCall): Promise<ToolOutcome> {
		const relative = tidyPath(call.args['path']);
		const edit = { path: relative, search: call.args['search'] ?? '', replace: call.args['replace'] ?? '' };
		if (edit.search.trim().length === 0) {
			return { ok: false, body: 'edit_file needs the lines that are in the file now. To make a new file use write_file.', label: `Refused an empty edit to ${relative}` };
		}
		const at = this.whereIs(relative);
		if (!at) {
			return { ok: false, body: `${relative} is outside the workspace and cannot be changed.`, label: `Refused to change ${relative}` };
		}
		// What it looked for goes behind the row, so a reader watching an edit refused three
		// times can see whether the model or the file is the one that is wrong.
		const refused = (because: string): ToolOutcome => ({
			ok: false,
			body: `That edit was not applied: ${because}. Read ${relative} again and quote the lines exactly as they are.`,
			label: `Could not change ${relative}`,
			detail: `${because}\n\nIt looked for:\n${edit.search}`,
		});
		const found = await this.contents(at);
		if (found.kind === 'missing') {
			return refused(PROBLEMS.missingFile);
		}
		if (found.kind === 'binary') {
			return refused('that file is binary or too large to change');
		}
		const placed = placeEdit(found.text, edit);
		if (!placed.ok) {
			return refused(PROBLEMS[placed.reason]);
		}
		const size = sizeOf(edit);
		const guard = judgeAgentWrite(relative, size.removed, false);
		if (guard.verdict !== 'apply') {
			this.note?.(`Waiting for you to allow a change to ${relative}`);
			const answer = await this.approve(`change ${relative}`, guard.because, false);
			if (answer === 'skip') {
				return { ok: false, declined: true, body: `The person said no to changing ${relative}.`, label: `Did not change ${relative}`, detail: guard.because };
			}
		}
		const next = `${found.text.slice(0, placed.start)}${placed.replacement}${found.text.slice(placed.end)}`;
		try {
			await fs.promises.writeFile(at, `${found.bom ? '\uFEFF' : ''}${next}`, 'utf8');
		} catch (error) {
			return { ok: false, body: `That edit was not applied: ${messageOf(error)}`, label: `Could not change ${relative}`, detail: messageOf(error) };
		}
		this.touched.add(relative);
		return {
			ok: true,
			body: `${relative} changed: ${size.removed} line${size.removed === 1 ? '' : 's'} replaced with ${size.added}.${placed.exact ? '' : ' The lines were found only after ignoring indentation, and the replacement was re-indented to match the file.'}`,
			label: `Changed ${relative}`,
			detail: `-${size.removed} +${size.added}`,
			wrote: relative,
		};
	}

	private async writeFile(call: ToolCall): Promise<ToolOutcome> {
		const relative = tidyPath(call.args['path']);
		const content = call.args['content'] ?? '';
		const at = this.whereIs(relative);
		if (!at) {
			return { ok: false, body: `${relative} is outside the workspace and cannot be written.`, label: `Refused to write ${relative}` };
		}
		const found = await this.contents(at);
		const before = found.kind === 'text' ? found.text : undefined;
		const creating = found.kind === 'missing';
		const guard = judgeAgentWrite(relative, before === undefined ? 0 : before.split('\n').length, creating);
		if (guard.verdict === 'refuse') {
			return { ok: false, body: `${relative} was not written: ${guard.because}`, label: `Refused to write ${relative}`, detail: guard.because };
		}
		// Before the question rather than after it, as the foreground has it: a person asked to
		// allow a write that would then change nothing has been asked about nothing.
		if (before === content) {
			return { ok: false, body: `${relative} was not written: the file already says exactly that`, label: `Could not write ${relative}`, detail: 'the file already says exactly that' };
		}
		if (guard.verdict === 'ask') {
			this.note?.(`Waiting for you to allow writing ${relative}`);
			const answer = await this.approve(`${creating ? 'create' : 'replace'} ${relative}`, guard.because, false);
			if (answer === 'skip') {
				return { ok: false, declined: true, body: `The person said no to writing ${relative}.`, label: `Did not write ${relative}`, detail: guard.because };
			}
		}
		try {
			await fs.promises.mkdir(path.dirname(at), { recursive: true });
			// A mark the file had is an encoding it had, not a line of it, so it stays through a rewrite.
			await fs.promises.writeFile(at, `${found.kind === 'text' && found.bom ? '\uFEFF' : ''}${content}`, 'utf8');
		} catch (error) {
			return { ok: false, body: `${relative} was not written: ${messageOf(error)}`, label: `Could not write ${relative}`, detail: messageOf(error) };
		}
		this.touched.add(relative);
		const count = content.length === 0 ? 0 : content.split('\n').length;
		return {
			ok: true,
			body: `${relative} ${creating ? 'created' : 'replaced'} — ${count} line${count === 1 ? '' : 's'}.`,
			label: `${creating ? 'Created' : 'Rewrote'} ${relative}`,
			wrote: relative,
			...(creating ? { created: true } : {}),
		};
	}
}

function byName(left: fs.Dirent, right: fs.Dirent): number {
	const kind = (right.isDirectory() ? 1 : 0) - (left.isDirectory() ? 1 : 0);
	return kind !== 0 ? kind : left.name.localeCompare(right.name);
}

/** Backslashes, a leading `./` and surrounding quotes all come off: models write all three. */
function tidyPath(path: string | undefined): string {
	return (path ?? '')
		.trim()
		.replace(/^["'`]|["'`]$/g, '')
		.replace(/\\/g, '/')
		.replace(/^\.\//, '')
		.trim();
}

function numberOf(value: string | undefined): number | undefined {
	const parsed = Number.parseInt((value ?? '').trim(), 10);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function escapeRegex(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * A folder inside the worktree to run something in, or nothing. The same guard as the foreground's,
 * for the same reason: the value came out of a file in the repository.
 */
function folderIn(value: string | undefined): string | undefined {
	const path = tidyPath(value).replace(/\/+$/, '');
	return path && insideWorkspace(path) ? path : undefined;
}
