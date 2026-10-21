/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as os from 'os';
import * as vscode from 'vscode';
import { AGENT_FOLDERS, AgentFolder, agentTemplate, BUILT_IN_AGENTS, mergeAgents, MOST_AGENT_BYTES, MOST_AGENTS, parseAgent, TaskAgent } from './pure/agents';
import { decodeCommand, isCommandName } from './pure/projectCommands';

/**
 * The agents a project keeps, read off the disk.
 *
 * What a file is and what it may decide is `pure/agents.ts`; this is the half that touches a disk,
 * through `workspace.fs` as `ProjectCommands` does, and with its rules: read again whenever the list
 * is wanted and never watched, a file answered from its stat when it has not changed, a link out of
 * the repository never followed, and in a workspace nobody trusted the project's folders looked at
 * and not read - an agent is instructions somebody else wrote, run unattended.
 */
export interface AgentCatalog {
	readonly agents: readonly TaskAgent[];
	/** Set where the project has agents that were left unread because it is not trusted. */
	readonly blocked: boolean;
}

export class Agents {
	private readonly cache = new Map<string, { at: number; size: number; agent: TaskAgent | undefined }>();

	async catalog(trusted = vscode.workspace.isTrusted): Promise<AgentCatalog> {
		const root = vscode.workspace.workspaceFolders?.[0]?.uri;
		const home = vscode.Uri.file(os.homedir());
		const read = await Promise.all(AGENT_FOLDERS.map(async (folder): Promise<{ agents: TaskAgent[]; held: boolean }> => {
			if (folder.source === 'personal') {
				return { agents: await this.readFolder(home, folder), held: false };
			}
			if (!root) {
				return { agents: [], held: false };
			}
			if (!trusted) {
				return { agents: [], held: await this.folderAt(root, folder) !== undefined };
			}
			return { agents: await this.readFolder(root, folder), held: false };
		}));
		return { agents: mergeAgents([...read.map(one => one.agents), BUILT_IN_AGENTS]), blocked: read.some(one => one.held) };
	}

	async find(id: string): Promise<TaskAgent | undefined> {
		return (await this.catalog()).agents.find(one => one.id === id);
	}

	/** A new agent file in the project, opened for writing; an existing one is opened as it is. */
	async create(): Promise<void> {
		const root = vscode.workspace.workspaceFolders?.[0]?.uri;
		if (!root) {
			void vscode.window.showInformationMessage(vscode.l10n.t('Open a folder first. An agent lives in its .nexus/agents folder.'));
			return;
		}
		const typed = await vscode.window.showInputBox({
			title: vscode.l10n.t('New Agent'),
			prompt: vscode.l10n.t('A short name for it, such as reviewer or test-fixer'),
			placeHolder: 'reviewer',
			validateInput: value => isCommandName(value.trim().toLowerCase()) && !value.includes(':')
				? undefined
				: vscode.l10n.t('Use lower-case letters, digits, dots, dashes and underscores, starting with a letter or a digit.'),
		});
		if (typed === undefined) {
			return;
		}
		const id = typed.trim().toLowerCase();
		const folder = vscode.Uri.joinPath(root, '.nexus', 'agents');
		const uri = vscode.Uri.joinPath(folder, `${id}.md`);
		try {
			if (!await statOf(uri)) {
				await vscode.workspace.fs.createDirectory(folder);
				await vscode.workspace.fs.writeFile(uri, Buffer.from(agentTemplate(id), 'utf8'));
			}
			await vscode.window.showTextDocument(uri);
		} catch (error) {
			void vscode.window.showErrorMessage(vscode.l10n.t('Could not create {0}: {1}', vscode.workspace.asRelativePath(uri), error instanceof Error ? error.message : String(error)));
		}
	}

	private async readFolder(base: vscode.Uri, folder: AgentFolder): Promise<TaskAgent[]> {
		const dir = await this.folderAt(base, folder);
		if (!dir) {
			return [];
		}
		let entries: [string, vscode.FileType][];
		try {
			entries = await vscode.workspace.fs.readDirectory(dir);
		} catch {
			return [];
		}
		const links = folder.source === 'personal';
		const files = [...entries]
			.filter(([name, type]) => (type & vscode.FileType.File) !== 0 && (links || (type & vscode.FileType.SymbolicLink) === 0) && name.toLowerCase().endsWith('.md'))
			.map(([name]) => name)
			.sort((left, right) => left.localeCompare(right))
			.slice(0, MOST_AGENTS);
		const read = await Promise.all(files.map(name => this.agentAt(vscode.Uri.joinPath(dir, name), folder, name)));
		return read.filter((one): one is TaskAgent => one !== undefined);
	}

	/** The folder, where every step to it is a folder of this project's rather than a link elsewhere. */
	private async folderAt(base: vscode.Uri, folder: AgentFolder): Promise<vscode.Uri | undefined> {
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

	private async agentAt(uri: vscode.Uri, folder: AgentFolder, name: string): Promise<TaskAgent | undefined> {
		const stat = await statOf(uri);
		if (!stat || (stat.type & vscode.FileType.File) === 0 || stat.size > MOST_AGENT_BYTES) {
			return undefined;
		}
		const key = uri.toString();
		const known = this.cache.get(key);
		if (known && known.at === stat.mtime && known.size === stat.size) {
			return known.agent;
		}
		try {
			const agent = parseAgent(folder, name, decodeCommand(await vscode.workspace.fs.readFile(uri)));
			this.cache.set(key, { at: stat.mtime, size: stat.size, agent });
			return agent;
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
