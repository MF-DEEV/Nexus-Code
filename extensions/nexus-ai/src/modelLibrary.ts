/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { CatalogAnswer, ModelCatalog } from './modelCatalog';
import { InstallProgress, InstallSettled, ModelInstaller } from './modelInstaller';
import { CatalogFilter, CatalogVariant } from './pure/catalog';
import { libraryState, LibraryState } from './pure/library';
import { ModelProvider } from './providers/modelProvider';

const OPEN_IN_EDITOR = 'nexus.modelLibrary.open';
const UPDATE_IN_EDITOR = 'nexus.modelLibrary.update';
const PROGRESS_IN_EDITOR = 'nexus.modelLibrary.progress';
const PROGRESS_INTERVAL_MS = 100;

export interface ChatSurface {
	readonly chosen: string;
	choose(model: string): void;
	refresh(): Promise<void>;
}

export class ModelLibrary {

	private answer: CatalogAnswer = { entries: [], source: 'bundled' };
	private installedNames: readonly string[] = [];
	private readonly variantsByName = new Map<string, readonly CatalogVariant[]>();
	private loading = false;
	private searching = false;
	private showing = false;
	private query = '';
	private filter: CatalogFilter = 'all';
	private pulling: InstallProgress | undefined;
	private settled: InstallSettled | undefined;
	private progressAt = 0;
	private searchAt = 0;

	constructor(
		private readonly catalog: ModelCatalog,
		private readonly installer: ModelInstaller,
		private readonly provider: ModelProvider,
		private readonly chat: ChatSurface,
	) { }

	register(): vscode.Disposable[] {
		return [
			vscode.commands.registerCommand('nexusAi.browseModels', () => this.browse()),
			vscode.commands.registerCommand('nexusAi.library.opened', () => this.opened()),
			vscode.commands.registerCommand('nexusAi.library.closed', () => { this.showing = false; }),
			vscode.commands.registerCommand('nexusAi.library.search', (query: string, filter: CatalogFilter) => this.search(query, filter)),
			vscode.commands.registerCommand('nexusAi.library.variants', (name: string) => this.loadVariants(name)),
			vscode.commands.registerCommand('nexusAi.library.install', (model: string) => this.installer.install(model)),
			vscode.commands.registerCommand('nexusAi.library.cancel', () => this.installer.cancel()),
			vscode.commands.registerCommand('nexusAi.library.use', (model: string) => this.chat.choose(model)),
			vscode.commands.registerCommand('nexusAi.library.reload', () => this.load(true)),
			this.installer.onProgress(progress => this.progressed(progress)),
			this.installer.onSettled(settled => void this.installSettled(settled)),
		];
	}

	async browse(): Promise<void> {
		await vscode.commands.executeCommand(OPEN_IN_EDITOR);
	}

	private async opened(): Promise<LibraryState> {
		this.showing = true;
		this.query = '';
		this.filter = 'all';
		this.settled = undefined;
		this.pulling = this.installer.pulling ? { model: this.installer.pulling, status: 'downloading' } : undefined;
		if (this.answer.entries.length === 0) {
			void this.load(false);
		} else {
			void this.readInstalled().then(() => this.push());
		}
		return this.state();
	}

	private async load(refresh: boolean): Promise<void> {
		this.loading = true;
		this.push();
		const [answer] = await Promise.all([this.catalog.entries(refresh), this.readInstalled()]);
		this.answer = answer;
		this.loading = false;
		this.push();
	}

	private async readInstalled(): Promise<void> {
		try {
			this.installedNames = (await this.provider.listModels()).map(one => one.name);
		} catch {
			this.installedNames = [];
		}
	}

	private async search(query: string, filter: CatalogFilter): Promise<void> {
		this.query = query;
		this.filter = filter ?? 'all';

		const asked = ++this.searchAt;
		this.searching = query.trim().length >= 2 && this.state().entries.length < 3;
		this.push();
		if (!this.searching) {
			return;
		}

		const found = await this.catalog.search(query);
		if (asked !== this.searchAt) {
			return;
		}
		this.searching = false;
		if (found.length > 0) {
			const known = new Set(this.answer.entries.map(one => one.name));
			this.answer = { ...this.answer, entries: [...this.answer.entries, ...found.filter(one => !known.has(one.name))] };
		}
		this.push();
	}

	private async loadVariants(name: string): Promise<void> {
		if (this.variantsByName.has(name)) {
			return;
		}
		this.variantsByName.set(name, await this.catalog.variants(name));
		this.push();
	}

	private progressed(progress: InstallProgress): void {
		this.pulling = progress;
		const now = Date.now();
		if (now - this.progressAt < PROGRESS_INTERVAL_MS) {
			return;
		}
		this.progressAt = now;
		void this.send(PROGRESS_IN_EDITOR, progress);
	}

	private async installSettled(settled: InstallSettled): Promise<void> {
		this.pulling = undefined;
		this.settled = settled;
		await this.readInstalled();
		if (!settled.error && !settled.cancelled && !this.chat.chosen && this.installedNames.includes(settled.model)) {
			this.chat.choose(settled.model);
		}
		await this.chat.refresh();
		this.push();
	}

	private state(): LibraryState {
		return libraryState({
			entries: this.answer.entries,
			source: this.answer.source,
			error: this.answer.error,
			loading: this.loading || this.searching,
			query: this.query,
			filter: this.filter,
			installed: this.installedNames,
			variants: this.variantsByName,
			chosen: this.chat.chosen,
			pulling: this.pulling,
			settled: this.settled,
		});
	}

	private push(): void {
		if (this.showing) {
			void this.send(UPDATE_IN_EDITOR, this.state());
		}
	}

	private async send(command: string, payload: unknown): Promise<void> {
		if (!this.showing) {
			return;
		}
		try {
			await vscode.commands.executeCommand(command, payload);
		} catch {
			this.showing = false;
		}
	}
}
