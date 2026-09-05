/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Doing what the model asked for, and saying plainly what happened.
//
// Every tool answers in the same two directions at once: a body that goes back to the model, and a
// label the trail shows the reader. They are written together here on purpose - a step the reader
// sees as "Read src/checkout.ts" and the model receives as something else is how a panel and a
// conversation come to disagree about what happened.
//
// Two rules run through all of it.
//
// A tool never returns nothing. An empty body reads to a model as "the file is empty" or "there
// are no matches", which are facts, and inventing a fact is the failure this whole design is
// arranged to avoid. Every path that cannot do the thing says why in words.
//
// A file is read through the editor rather than off the disk, so what the model is shown is what
// the reader is looking at, unsaved changes and all. A model that reads the saved copy of a file
// the person has been typing into quotes lines that are no longer there, and every one of its
// edits is then refused for a reason nobody can see.

import * as vscode from 'vscode';
import { EditService } from '../editService';
import { CommandRunner } from './commandRunner';
import { insideWorkspace, judgeAgentWrite } from '../pure/safety';
import { sizeOf } from '../pure/edits';
import { judgeCommand } from '../pure/commandSafety';
import { MOST_RESULT_CHARS, ToolExecutor, ToolOutcome, trimResult } from '../pure/agentLoop';
import { ToolCall } from '../pure/tools';

/** What the reader answered about a command they were shown. */
export type Approval = 'run' | 'skip' | 'always';

export interface ToolSettings {
	readonly allowedCommands: readonly string[];
	readonly commandTimeoutMs: number;
	/** How many files a search may look through before it says it stopped early. */
	readonly searchLimit: number;
}

/** Folders never worth walking into, whatever the workspace's own excludes say. */
const SKIP = /(^|\/)(node_modules|\.git|out|dist|build|\.build|coverage|target|__pycache__|\.venv|venv)(\/|$)/;

export class ToolRunner implements ToolExecutor {

	/**
	 * Files this agent has changed and not yet put on disk.
	 *
	 * An edit here goes through a WorkspaceEdit, which lands it in the open editor and leaves it
	 * unsaved - deliberately, because that is what makes one Ctrl+Z enough and keeps anything from
	 * reaching disk until the reader is happy. It is also, on its own, a hole straight through the
	 * middle of this feature: `npm test` is a separate process reading the file from disk, so an
	 * agent that edits and then runs the tests is shown the result of the code it did **not**
	 * write, decides its fix did not work, and tries again forever. Measured exactly that way -
	 * the fix was right, the file in the editor was right, and `npm test` failed three times.
	 *
	 * So the buffers stay unsaved right up until the moment something outside the editor is about
	 * to read them, and no longer. Only files this agent wrote are ever saved: whatever else the
	 * reader has half-typed is theirs.
	 */
	private readonly unsaved = new Set<string>();
	/** How the current step says what it is doing, for the moment it stops to ask. */
	private note: ((label: string) => void) | undefined;

	constructor(
		private readonly edits: EditService,
		private readonly commands: CommandRunner,
		private readonly settings: () => ToolSettings,
		private readonly approve: (command: string, because: string) => Promise<Approval>,
		private readonly remember: (prefix: string) => Promise<void>,
		/**
		 * Which question this agent is working on, asked at the moment it writes rather than held.
		 * An agent run is many writes over minutes, and they all belong to the turn that started it -
		 * without this the files it changes have no way back, which is exactly the run that most
		 * needs one.
		 */
		private readonly turn: () => string | undefined = () => undefined,
		/**
		 * Anything the six below do not answer to, which in practice means a tool from a connected
		 * MCP server. Given as a function rather than as a second executor because the agent must go
		 * on seeing one list of tools and one protocol: an MCP tool is taught as tags like any other
		 * and arrives here as an ordinary call, and all that is different is who runs it.
		 */
		private readonly elsewhere: (call: ToolCall, signal: AbortSignal) => Promise<ToolOutcome | undefined> = async () => undefined,
	) { }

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

	private async readFile(call: ToolCall): Promise<ToolOutcome> {
		const path = tidyPath(call.args['path']);
		if (!insideWorkspace(path)) {
			return { ok: false, body: `${path} is outside the workspace and cannot be read.`, label: `Refused to read ${path}` };
		}
		const text = await this.edits.textOfPath(path);
		if (text === undefined) {
			return { ok: false, body: `There is no file at ${path}. Use search or list_files to find the right path.`, label: `${path} is not there` };
		}
		const lines = text.split('\n');
		const from = Math.max(1, numberOf(call.args['start']) ?? 1);
		const to = Math.min(lines.length, numberOf(call.args['end']) ?? lines.length);
		if (from > lines.length) {
			return { ok: false, body: `${path} has only ${lines.length} lines, so line ${from} is past the end.`, label: `${path} is ${lines.length} lines` };
		}
		const body = lines.slice(from - 1, to).join('\n');
		const whole = from === 1 && to === lines.length;
		const header = whole ? `${path} (${lines.length} lines)` : `${path} lines ${from}-${to} of ${lines.length}`;
		return {
			ok: true,
			body: `${header}\n\n${trimResult(body)}`,
			label: `Read ${path}`,
			detail: header,
		};
	}

	private async listFiles(call: ToolCall): Promise<ToolOutcome> {
		const path = tidyPath(call.args['path'] ?? '');
		if (!vscode.workspace.workspaceFolders?.[0]) {
			return { ok: false, body: 'There is no folder open.', label: 'No folder open' };
		}
		if (path && !insideWorkspace(path)) {
			return { ok: false, body: `${path} is outside the workspace.`, label: `Refused to list ${path}` };
		}
		const found = await this.listing(path, Math.min(4, Math.max(1, numberOf(call.args['depth']) ?? 1)), 400);
		if (found.length === 0) {
			return { ok: false, body: `${path || '.'} is empty, or is not a folder.`, label: `${path || 'the workspace'} is empty` };
		}
		const where = path || '.';
		return {
			ok: true,
			body: `${where} contains:\n${found.join('\n')}`,
			label: `Listed ${where}`,
			detail: found.join('\n'),
		};
	}

	/**
	 * What is in a folder, depth-first, folders before files. Public because the same answer is
	 * what the agent's system prompt is built from - one walk, one set of rules about what is
	 * worth showing, rather than a second listing that disagrees about node_modules.
	 */
	async listing(path: string, depth: number, most: number): Promise<string[]> {
		const root = vscode.workspace.workspaceFolders?.[0];
		if (!root) {
			return [];
		}
		const base = path ? vscode.Uri.joinPath(root.uri, ...path.split('/')) : root.uri;
		const found: string[] = [];
		const walk = async (at: vscode.Uri, prefix: string, left: number): Promise<void> => {
			if (left <= 0 || found.length >= most) {
				return;
			}
			let entries: [string, vscode.FileType][];
			try {
				entries = await vscode.workspace.fs.readDirectory(at);
			} catch {
				return;
			}
			for (const [name, kind] of entries.sort(byName)) {
				const here = prefix ? `${prefix}/${name}` : name;
				if (SKIP.test(`/${here}`)) {
					continue;
				}
				if (kind === vscode.FileType.Directory) {
					found.push(`${here}/`);
					await walk(vscode.Uri.joinPath(at, name), here, left - 1);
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
			return { ok: false, body: `That is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`, label: 'Bad pattern' };
		}
		const glob = call.args['glob']?.trim() || '**/*';
		const limit = this.settings().searchLimit;
		const files = (await vscode.workspace.findFiles(glob, undefined, limit + 1))
			.filter(one => !SKIP.test(`/${vscode.workspace.asRelativePath(one, false).replace(/\\/g, '/')}`));
		const capped = files.length > limit;
		const hits: string[] = [];
		let looked = 0;
		for (const uri of files.slice(0, limit)) {
			if (signal.aborted || hits.length >= 100) {
				break;
			}
			looked++;
			const text = await this.textOfUri(uri);
			if (text === undefined) {
				continue;
			}
			const relative = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/');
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

	private async textOfUri(uri: vscode.Uri): Promise<string | undefined> {
		try {
			const bytes = await vscode.workspace.fs.readFile(uri);
			// Anything with a zero byte in the first kilobyte is a binary, and scanning it for a
			// word produces matches nobody can act on inside lines megabytes long.
			if (bytes.byteLength > 2_000_000 || bytes.slice(0, 1024).includes(0)) {
				return undefined;
			}
			return new TextDecoder('utf8', { fatal: false }).decode(bytes);
		} catch {
			return undefined;
		}
	}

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
			const answer = await this.approve(command, judged.because);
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

		const saved = await this.saveWhatWasWritten();
		const outcome = await this.commands.run(command, signal, settings.commandTimeoutMs, MOST_RESULT_CHARS);
		if (outcome.failed) {
			return { ok: false, body: `\`${command}\` could not be started: ${outcome.failed}`, label: `Could not run \`${command}\``, detail: outcome.failed };
		}
		const printed = outcome.output.trim().length > 0 ? trimResult(outcome.output.trim()) : '(it printed nothing)';
		const ended = outcome.timedOut
			? `timed out after ${settings.commandTimeoutMs}ms and was killed`
			: outcome.cancelled ? 'was stopped' : `exited ${outcome.code}`;
		// Said out loud in both directions: the model has to know the command saw its edits, and
		// the reader has to know their file was written before somebody's build touched it.
		const note = saved.length ? `Saved first so the command could see the changes: ${saved.join(', ')}.\n\n` : '';
		return {
			ok: !outcome.timedOut && outcome.code === 0,
			body: `${note}\`${command}\` ${ended}.\n\n${printed}`,
			label: `Ran \`${command}\` — ${ended}`,
			detail: `${note}${printed}`,
			ms: outcome.ms,
		};
	}

	/** Puts the agent's own edits on disk, and says which ones it wrote. */
	private async saveWhatWasWritten(): Promise<string[]> {
		const written: string[] = [];
		for (const path of [...this.unsaved]) {
			const uri = this.edits.uriOf(path);
			const document = uri && vscode.workspace.textDocuments.find(one => one.uri.toString() === uri.toString());
			if (!document) {
				this.unsaved.delete(path);
				continue;
			}
			if (document.isDirty && await document.save()) {
				written.push(path);
			}
			this.unsaved.delete(path);
		}
		return written;
	}

	private async editFile(call: ToolCall): Promise<ToolOutcome> {
		const path = tidyPath(call.args['path']);
		const edit = { path, search: call.args['search'] ?? '', replace: call.args['replace'] ?? '' };
		if (edit.search.trim().length === 0) {
			return { ok: false, body: 'edit_file needs the lines that are in the file now. To make a new file use write_file.', label: `Refused an empty edit to ${path}` };
		}
		const weighed = await this.edits.weigh(edit);
		if (weighed.verdict === 'refuse') {
			return {
				ok: false,
				body: `That edit was not applied: ${weighed.because}. Read ${path} again and quote the lines exactly as they are.`,
				label: `Could not change ${path}`,
				detail: weighed.because,
			};
		}
		const guard = judgeAgentWrite(path, sizeOf(edit).removed, false);
		if (guard.verdict !== 'apply') {
			this.note?.(`Waiting for you to allow a change to ${path}`);
			const answer = await this.approve(`change ${path}`, guard.because);
			if (answer === 'skip') {
				return { ok: false, declined: true, body: `The person said no to changing ${path}.`, label: `Did not change ${path}`, detail: guard.because };
			}
		}
		const done = await this.edits.apply(edit, this.turn());
		this.unsaved.add(path);
		if (done.state !== 'applied') {
			return { ok: false, body: `That edit was not applied: ${done.because}`, label: `Could not change ${path}`, detail: done.because };
		}
		const size = sizeOf(edit);
		return {
			ok: true,
			body: `${path} changed: ${size.removed} line${size.removed === 1 ? '' : 's'} replaced with ${size.added}.${done.loose ? ' The lines were found only after ignoring indentation, and the replacement was re-indented to match the file.' : ''}`,
			label: `Changed ${path}`,
			detail: `-${size.removed} +${size.added}`,
			wrote: path,
		};
	}

	private async writeFile(call: ToolCall): Promise<ToolOutcome> {
		const path = tidyPath(call.args['path']);
		const content = call.args['content'] ?? '';
		if (!insideWorkspace(path)) {
			return { ok: false, body: `${path} is outside the workspace and cannot be written.`, label: `Refused to write ${path}` };
		}
		const before = await this.edits.textOfPath(path);
		const guard = judgeAgentWrite(path, before === undefined ? 0 : before.split('\n').length, before === undefined);
		if (guard.verdict === 'refuse') {
			return { ok: false, body: `${path} was not written: ${guard.because}`, label: `Refused to write ${path}`, detail: guard.because };
		}
		if (guard.verdict === 'ask') {
			this.note?.(`Waiting for you to allow writing ${path}`);
			const answer = await this.approve(`${before === undefined ? 'create' : 'replace'} ${path}`, guard.because);
			if (answer === 'skip') {
				return { ok: false, declined: true, body: `The person said no to writing ${path}.`, label: `Did not write ${path}`, detail: guard.because };
			}
		}
		const done = await this.edits.write(path, content, this.turn());
		this.unsaved.add(path);
		if (done.state !== 'applied') {
			return { ok: false, body: `${path} was not written: ${done.because}`, label: `Could not write ${path}`, detail: done.because };
		}
		const count = content.length === 0 ? 0 : content.split('\n').length;
		return {
			ok: true,
			body: `${path} ${before === undefined ? 'created' : 'replaced'} — ${count} line${count === 1 ? '' : 's'}.`,
			label: `${before === undefined ? 'Created' : 'Rewrote'} ${path}`,
			wrote: path,
		};
	}
}

function byName(left: [string, vscode.FileType], right: [string, vscode.FileType]): number {
	const kind = (right[1] === vscode.FileType.Directory ? 1 : 0) - (left[1] === vscode.FileType.Directory ? 1 : 0);
	return kind !== 0 ? kind : left[0].localeCompare(right[0]);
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
