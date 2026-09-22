/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as os from 'os';
import * as vscode from 'vscode';
import { ModeId } from './pure/modes';
import {
	BUILT_IN_COMMANDS, COMMAND_FOLDERS, CommandFolder, commandRequest, commandTemplate, decodeCommand, expandCommand, invocationOf, isCommandName,
	ListedModel, mergeCommands, modeFor, modelFor, MOST_COMMAND_BYTES, MOST_COMMANDS, MOST_DEPTH, parseCommand, ProjectCommand,
} from './pure/projectCommands';

/**
 * The commands a project keeps, read off the disk.
 *
 * Which files those are and what the model is told when one runs is `pure/projectCommands.ts`; this
 * is the half that touches a disk, through `workspace.fs` for the same reason `ProjectRules` is - a
 * workspace served over a remote answers the way the editor does.
 *
 * Read again whenever the list opens and whenever a message is sent, never watched: a command edited
 * while the panel is open takes effect on the next message, and an unchanged file is answered from
 * its stat. The cost is one directory listing per folder that exists and one stat per command.
 */
export interface Catalog {
	readonly commands: readonly ProjectCommand[];
	/** Set where the project has command folders and they were left unread because it is not trusted. */
	readonly blocked: boolean;
}

/** A message that runs a command, worked out: what the model is sent, and in which mode, on which model. */
export interface Invocation {
	readonly name: string;
	readonly from: string;
	/** What was typed after the name. */
	readonly args: string;
	/** The message the model is sent in place of what was typed. */
	readonly said: string;
	/** What the command asks for, without the frame: what the files a question names are looked for in. */
	readonly request: string;
	readonly mode: ModeId;
	/** The mode the file asked for and did not get. */
	readonly wantedMode?: ModeId;
	readonly model: string;
	/** Why the model the file asked for is not the one answering. */
	readonly modelBecause?: string;
}

interface Found {
	readonly relative: string;
	readonly uri: vscode.Uri;
}

export class ProjectCommands {
	private readonly cache = new Map<string, { at: number; made: number; size: number; command: ProjectCommand | undefined }>();

	/** How many files are remembered at once. A few hundred parsed prompts are a few megabytes at most. */
	private static readonly MOST_REMEMBERED = 512;

	/**
	 * Every command that can be run here, one per name.
	 *
	 * The project's folders belong to the first workspace folder, so the list does not change under
	 * the reader because another editor tab was clicked; the reader's own folder is read from the
	 * home folder wherever the workspace is. In a workspace that has not been trusted the project's
	 * folders are looked at and not read - the built-ins and the reader's own still are, since
	 * neither came out of the repository being looked at.
	 */
	async catalog(trusted = vscode.workspace.isTrusted): Promise<Catalog> {
		if (!vscode.workspace.getConfiguration('nexusAi').get<boolean>('commands.enabled', true)) {
			return { commands: [...BUILT_IN_COMMANDS], blocked: false };
		}
		const root = vscode.workspace.workspaceFolders?.[0]?.uri;
		const home = vscode.Uri.file(os.homedir());
		const read = await Promise.all(COMMAND_FOLDERS.map(async (folder): Promise<{ commands: ProjectCommand[]; held: boolean }> => {
			if (folder.source === 'personal') {
				return { commands: await this.readFolder(home, folder), held: false };
			}
			if (!root) {
				return { commands: [], held: false };
			}
			if (!trusted) {
				// A stat is metadata, not content. It is what lets the list say why the project's
				// commands are missing instead of simply not having them. Answered per folder and
				// folded together afterwards: a shared flag written from inside these parallel
				// callbacks let a missing folder that answered late overwrite a present one's `true`.
				return { commands: [], held: await this.folderAt(root, folder) !== undefined };
			}
			return { commands: await this.readFolder(root, folder), held: false };
		}));
		return {
			commands: mergeCommands([...read.map(one => one.commands), BUILT_IN_COMMANDS]),
			blocked: read.some(one => one.held),
		};
	}

	/**
	 * What a message runs, where it runs one. A message that does not start with `/` is answered
	 * without touching the disk, which is nearly every message anybody sends.
	 */
	async resolve(text: string, mode: ModeId, model: string, listed: () => Promise<readonly ListedModel[]>): Promise<Invocation | undefined> {
		if (!/^\s*\//.test(text)) {
			return undefined;
		}
		const found = invocationOf(text, (await this.catalog()).commands);
		if (!found) {
			return undefined;
		}
		const chosenMode = modeFor(found.command.mode, mode, found.command.atLeast);
		// The models are asked for only where the file names one, and then fetched if the chooser's
		// list has not arrived yet - checked against an empty list, a model that is right there would
		// be reported as not installed.
		const chosenModel: { readonly model: string; readonly because?: string } = found.command.model
			? modelFor(found.command.model, model, await listed())
			: { model };
		return {
			name: found.command.name,
			from: found.command.from,
			args: found.args,
			said: expandCommand(found.command, found.args),
			request: commandRequest(found.command, found.args),
			mode: chosenMode.mode,
			...(chosenMode.wanted ? { wantedMode: chosenMode.wanted } : {}),
			model: chosenModel.model,
			...(chosenModel.because ? { modelBecause: chosenModel.because } : {}),
		};
	}

	/**
	 * A new command file in the project, opened for writing. An existing one is opened as it is and
	 * never written over: the name was typed to get to that command, not to replace it.
	 */
	async create(suggested?: string): Promise<void> {
		const root = vscode.workspace.workspaceFolders?.[0]?.uri;
		if (!root) {
			void vscode.window.showInformationMessage(vscode.l10n.t('Open a folder first. A project command lives in its .nexus/commands folder.'));
			return;
		}
		const typed = await vscode.window.showInputBox({
			title: vscode.l10n.t('New Project Command'),
			prompt: vscode.l10n.t('The name you will type after /'),
			placeHolder: 'test',
			value: suggested && isCommandName(suggested) ? suggested : undefined,
			validateInput: value => isCommandName(value.trim().toLowerCase())
				? undefined
				: vscode.l10n.t('Use lower-case letters, digits, dots, dashes and underscores, starting with a letter or a digit.'),
		});
		if (typed === undefined) {
			return;
		}
		const name = typed.trim().toLowerCase();
		const segments = name.split(':');
		const folder = vscode.Uri.joinPath(root, '.nexus', 'commands', ...segments.slice(0, -1));
		const uri = vscode.Uri.joinPath(folder, `${segments[segments.length - 1]}.md`);
		// Said rather than thrown: from the panel this runs inside a message handler, where a rejection
		// reaches nobody and the reader is left with a name typed and no file. The open is inside it
		// too - a folder already sitting at `x.md` passes the stat and fails there.
		try {
			if (!await statOf(uri)) {
				await vscode.workspace.fs.createDirectory(folder);
				await vscode.workspace.fs.writeFile(uri, Buffer.from(commandTemplate(name), 'utf8'));
			}
			await vscode.window.showTextDocument(uri);
		} catch (error) {
			void vscode.window.showErrorMessage(vscode.l10n.t('Could not create {0}: {1}', vscode.workspace.asRelativePath(uri), error instanceof Error ? error.message : String(error)));
		}
	}

	private async readFolder(base: vscode.Uri, folder: CommandFolder): Promise<ProjectCommand[]> {
		const top = await this.folderAt(base, folder);
		if (!top) {
			return [];
		}
		const found: Found[] = [];
		await this.walk(top, '', folder, found, 1);
		const read = await Promise.all(found.slice(0, MOST_COMMANDS).map(one => this.commandAt(one, folder)));
		return read.filter((one): one is ProjectCommand => one !== undefined);
	}

	/**
	 * The folder, where it is a folder of this project's rather than a link to somewhere else.
	 *
	 * Every step of the path is checked, not only the last: `.claude` itself may be the link, and
	 * `readDirectory` follows one without saying so. `AGENTS.md` follows links on purpose (the
	 * standard's own migration is `ln -s AGENTS.md CLAUDE.md`), and nothing like that applies here -
	 * `.claude/commands` is read directly, so a link can only be a way out of the workspace. The
	 * reader's own folder is theirs, and a `~/.nexus` kept in a dotfiles repository is linked there.
	 */
	private async folderAt(base: vscode.Uri, folder: CommandFolder): Promise<vscode.Uri | undefined> {
		const links = folder.source === 'personal';
		let at = base;
		for (const part of folder.folder.split('/')) {
			at = vscode.Uri.joinPath(at, part);
			const stat = await statOf(at);
			if (!stat || (stat.type & vscode.FileType.Directory) === 0 || (!links && (stat.type & vscode.FileType.SymbolicLink) !== 0)) {
				return undefined;
			}
		}
		return at;
	}

	/** The command files under `dir`, in path order, as deep as a name may go. */
	private async walk(dir: vscode.Uri, prefix: string, folder: CommandFolder, into: Found[], depth: number): Promise<void> {
		let entries: [string, vscode.FileType][];
		try {
			entries = await vscode.workspace.fs.readDirectory(dir);
		} catch {
			return;
		}
		const links = folder.source === 'personal';
		const below: { name: string; relative: string }[] = [];
		for (const [name, type] of [...entries].sort(([left], [right]) => left.localeCompare(right))) {
			if (!links && (type & vscode.FileType.SymbolicLink) !== 0) {
				continue;
			}
			const relative = prefix ? `${prefix}/${name}` : name;
			if ((type & vscode.FileType.File) !== 0 && name.toLowerCase().endsWith(folder.suffix)) {
				into.push({ relative, uri: vscode.Uri.joinPath(dir, name) });
			} else if ((type & vscode.FileType.Directory) !== 0 && folder.nested && depth < MOST_DEPTH) {
				below.push({ name, relative });
			}
		}
		// One level at a time, in order, so the cap keeps the same files on every machine rather than
		// whichever subfolder answered first.
		for (const one of below) {
			if (into.length >= MOST_COMMANDS) {
				return;
			}
			await this.walk(vscode.Uri.joinPath(dir, one.name), one.relative, folder, into, depth + 1);
		}
	}

	private async commandAt(found: Found, folder: CommandFolder): Promise<ProjectCommand | undefined> {
		const stat = await statOf(found.uri);
		if (!stat || (stat.type & vscode.FileType.File) === 0 || stat.size > MOST_COMMAND_BYTES) {
			return undefined;
		}
		const key = found.uri.toString();
		const known = this.cache.get(key);
		// The times and the size together, for the same reason `ProjectRules` checks all three: a file
		// rewritten to the same length inside one tick of a coarse clock.
		if (known && known.at === stat.mtime && known.made === stat.ctime && known.size === stat.size) {
			return known.command;
		}
		try {
			const raw = decodeCommand(await vscode.workspace.fs.readFile(found.uri));
			const command = parseCommand(folder, found.relative, raw);
			if (this.cache.size >= ProjectCommands.MOST_REMEMBERED) {
				this.cache.clear();
			}
			this.cache.set(key, { at: stat.mtime, made: stat.ctime, size: stat.size, command });
			return command;
		} catch {
			this.cache.delete(key);
			return undefined;
		}
	}
}

async function statOf(uri: vscode.Uri): Promise<vscode.FileStat | undefined> {
	try {
		return await vscode.workspace.fs.stat(uri);
	} catch {
		return undefined;
	}
}
