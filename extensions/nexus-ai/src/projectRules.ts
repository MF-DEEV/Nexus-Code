/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { candidatesIn, fitRules, folderChain, RuleFile, rulesPrompt } from './pure/projectRules';
import { nearestTestCommands, TestCommandsFound } from './pure/testLoop';

/**
 * `AGENTS.md`, read off the workspace.
 *
 * Which files those are and what the model is told about them is `pure/projectRules.ts`; this is
 * the half that touches a disk. It is `workspace.fs` rather than `node:fs` so a workspace served
 * over a remote or a virtual file system answers the same way the editor does, and a stat rather
 * than a glob so the cost is a fixed handful of lookups per question instead of a search of a
 * repository this size.
 *
 * Read again for every question, because these files are edited while the panel is open and an
 * instruction that only arrives after a restart is one nobody trusts. The stat is what makes that
 * affordable: unchanged files are answered from memory, so the cost of a question is the lookups
 * and nothing else.
 */
/** What was sent, what was found and not sent, and whether the workspace itself is the reason. */
export interface Read {
	readonly prompt: string;
	readonly files: readonly RuleFile[];
	readonly dropped: readonly string[];
	/** Set where the files exist and were left unread because the workspace is not trusted. */
	readonly blocked?: boolean;
	/**
	 * The workspace folder these were read from, where anything was read.
	 *
	 * Worth knowing because it is not always the folder commands run in: in a multi-root workspace
	 * the rules come from the folder holding the open file and `CommandRunner` runs in the first
	 * folder, so a test command read from one of them would be run in the other.
	 */
	readonly root?: string;
	/**
	 * The test commands the nearest of these files names, where any of them does.
	 *
	 * Read from the **whole** of each file rather than from `files` above, which have already been
	 * trimmed to the prompt's budget: a test command written at the end of a long house style is
	 * exactly the line the budget drops, and losing it would mean asking a person about a project
	 * that had already answered.
	 */
	readonly tests?: TestCommandsFound;
}

export class ProjectRules {
	private readonly cache = new Map<string, { at: number; made: number; size: number; text: string }>();

	/**
	 * More than this in one instructions file is not an instructions file. It is read at all
	 * because the fallback names reach files that were never meant for a prompt (a `CLAUDE.md`
	 * here is 65KB), and the budget would throw nearly all of it away after paying to decode it.
	 */
	private static readonly MOST_BYTES = 256 * 1024;

	/** How many files are remembered at once. Far more than any workspace has. */
	private static readonly MOST_REMEMBERED = 32;

	/**
	 * What the model should be told, and which files it came from.
	 *
	 * `focus` is the file the question is about - the active editor, where there is one. It decides
	 * which nested files are near, and nothing else: the root of the workspace is read whether or
	 * not anything is open, since that is the file that describes the project as a whole.
	 */
	async read(focus: vscode.Uri | undefined, budget: number, trusted = true): Promise<Read> {
		const empty: Read = { prompt: '', files: [], dropped: [] };
		// `getConfiguration` hands back whatever is in settings.json, so a hand-typed `"8000"` arrives
		// as a string: every comparison below it is then false, every file is "cut" to nothing, and
		// what reaches the model is a heading with no instructions under it.
		if (!Number.isFinite(budget) || budget <= 0) {
			return empty;
		}
		const folders = vscode.workspace.workspaceFolders;
		if (!folders?.length) {
			return empty;
		}
		// In a multi-root workspace the folder holding the file is the project being worked in. With
		// nothing open there is no such answer, and the first folder is the one the rest of the
		// panel already calls the workspace.
		// The folder holding the file is the project being worked in. Worth knowing where this differs
		// from the rest of the panel: commands and the file listing belong to the first folder, so in
		// a multi-root workspace an agent can be told it is standing in one folder and handed the
		// rules of another. The trail names the paths it read, which is what makes that legible.
		const root = (focus && vscode.workspace.getWorkspaceFolder(focus)) ?? folders[0];

		// Every candidate is looked for at once. There are up to 26 of them and nearly all are
		// misses, which cost nothing on a local disk and a round trip each on a workspace served
		// over a remote or a virtual file system - a second of waiting, once per question, before
		// the model has been asked anything. Only the first file that exists in each folder is then
		// read, so the parallelism buys latency and not bytes.
		const chain = folderChain(focus && relativeTo(root, focus));
		const first = await Promise.all(chain.map(async folder => {
			const paths = candidatesIn(folder);
			const stats = await Promise.all(paths.map(path => this.statOf(vscode.Uri.joinPath(root.uri, path))));
			// An empty file is not an instruction file. Left to count as one it would shadow the
			// fallback beside it - a `touch AGENTS.md` nobody finished turns off a `CLAUDE.md` that
			// is right there, and nothing on screen says why.
			const at = stats.findIndex(one => one !== undefined && one.size > 0);
			return at < 0 ? undefined : { path: paths[at], stat: stats[at]! };
		}));
		// An untrusted workspace is looked at and not read. The names are still worth having: without
		// them the panel would go quiet about a file that is sitting right there, and quiet is what
		// this row exists to prevent. Nothing here opens one - a stat is metadata, not content.
		if (!trusted) {
			const there = first.filter(one => one !== undefined).map(one => one!.path);
			return { prompt: '', files: [], dropped: there, blocked: there.length > 0 };
		}
		const read = await Promise.all(first.map(async one => {
			if (!one) {
				return undefined;
			}
			const text = await this.textOf(vscode.Uri.joinPath(root.uri, one.path), one.stat);
			return text === undefined ? undefined : { path: one.path, text };
		}));
		const found: RuleFile[] = read.filter((one): one is RuleFile => one !== undefined);
		const tests = nearestTestCommands(found);
		const files = fitRules(found, budget);
		// Found, and then not sent because the budget ran out before it. Said out loud rather than
		// left to be noticed: a rule that was never handed over looks exactly like one being ignored.
		const dropped = found.filter(one => one.text.trim() && !files.some(kept => kept.path === one.path)).map(one => one.path);
		return { prompt: rulesPrompt(files), files, dropped, root: root.uri.toString(), ...(tests ? { tests } : {}) };
	}

	/** The file, where there is one worth reading there. */
	private async statOf(uri: vscode.Uri): Promise<vscode.FileStat | undefined> {
		let stat: vscode.FileStat;
		try {
			stat = await vscode.workspace.fs.stat(uri);
		} catch {
			// Not there, which is the ordinary answer for nearly every path tried.
			return undefined;
		}
		// A bit test, not an equality one: a symbolic link is reported as `File | SymbolicLink`
		// (`diskFileSystemProvider.ts` ORs the bit in), and the migration the standard itself
		// suggests is `ln -s AGENTS.md CLAUDE.md` - so `=== File` skips exactly the repositories
		// that followed the advice, without a word.
		if ((stat.type & vscode.FileType.File) === 0 || stat.size > ProjectRules.MOST_BYTES) {
			return undefined;
		}
		return stat;
	}

	private async textOf(uri: vscode.Uri, stat: vscode.FileStat): Promise<string | undefined> {
		const key = uri.toString();
		const known = this.cache.get(key);
		// Written to, kept for the moment the times and the size all agree - which is a file rewritten
		// to the same length inside one tick of a coarse clock, as network shares and some containers
		// still have. Cheap to include and the difference between a stale rule and a current one.
		if (known && known.at === stat.mtime && known.made === stat.ctime && known.size === stat.size) {
			return known.text;
		}
		try {
			const text = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
			// One entry per file ever read in this session, each up to the cap above. A workspace
			// walked around for long enough is the only way that grows, and starting again costs a
			// re-read rather than anything being wrong.
			if (this.cache.size >= ProjectRules.MOST_REMEMBERED) {
				this.cache.clear();
			}
			this.cache.set(key, { at: stat.mtime, made: stat.ctime, size: stat.size, text });
			return text;
		} catch {
			// Readable a moment ago and not now: deleted between the two calls, or not ours to read.
			this.cache.delete(key);
			return undefined;
		}
	}
}

/**
 * The path of `file` inside `root`, or undefined where it is not inside it at all - a file open
 * from somewhere else on the machine, or from another scheme entirely.
 *
 * Compared on the URI rather than through `asRelativePath`, which answers with a folder-name prefix
 * in a multi-root workspace and with the whole path when the file is outside every folder: two
 * shapes to unpick where the paths themselves say it plainly. Case is ignored where the platform
 * ignores it, or a drive letter written the other way makes an open file look like a foreign one.
 */
function relativeTo(root: vscode.WorkspaceFolder, file: vscode.Uri): string | undefined {
	if (file.scheme !== root.uri.scheme || file.authority !== root.uri.authority) {
		return undefined;
	}
	const base = `${root.uri.path.replace(/\/+$/, '')}/`;
	const insensitive = process.platform === 'win32' || process.platform === 'darwin';
	const head = file.path.slice(0, base.length);
	const same = insensitive ? head.toLowerCase() === base.toLowerCase() : head === base;
	return same ? file.path.slice(base.length) : undefined;
}
