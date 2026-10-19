/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { CloudConnections } from './cloudConnections';
import { CatalogAnswer, ModelCatalog } from './modelCatalog';
import { InstallProgress, InstallSettled, ModelInstaller } from './modelInstaller';
import { CatalogFilter, CatalogVariant } from './pure/catalog';
import { libraryState, LibraryNextEdit, LibraryState, LibraryTab } from './pure/library';
import { isNextEditModel, NEXT_EDIT_MODEL, NEXT_EDIT_MODEL_SIZE } from './pure/nextEditPrompt';
import { NextEditModel } from './nextEditModel';
import { ModelProvider } from './providers/modelProvider';

const OPEN_IN_EDITOR = 'nexus.modelLibrary.open';
const UPDATE_IN_EDITOR = 'nexus.modelLibrary.update';
const PROGRESS_IN_EDITOR = 'nexus.modelLibrary.progress';
const PROGRESS_INTERVAL_MS = 100;

export interface ChatSurface {
	readonly chosen: string;
	readonly onChosen: vscode.Event<string>;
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
	private tab: LibraryTab = 'local';
	/**
	 * Which half the next opening lands on. Local unless somebody asked for the other one - the
	 * panel's cloud tab does, because the only thing to do there is connect a service - and back to
	 * local as soon as that opening has happened, so the next one is not still honouring it.
	 */
	private opensOn: LibraryTab = 'local';
	private pulling: InstallProgress | undefined;
	private settled: InstallSettled | undefined;
	private progressAt = 0;
	private searchAt = 0;
	/** The next-edit model, for the card at the top of On This Machine. Attached after both exist. */
	private nextEdit: NextEditModel | undefined;
	private nextEditChanged: vscode.Disposable | undefined;

	constructor(
		private readonly catalog: ModelCatalog,
		private readonly installer: ModelInstaller,
		private readonly provider: ModelProvider,
		private readonly connections: CloudConnections,
		private readonly chat: ChatSurface,
	) { }

	register(): vscode.Disposable[] {
		return [
			{ dispose: () => this.nextEditChanged?.dispose() },
			vscode.commands.registerCommand('nexusAi.browseModels', (tab?: LibraryTab) => this.browse(tab)),
			vscode.commands.registerCommand('nexusAi.library.opened', () => this.opened()),
			vscode.commands.registerCommand('nexusAi.library.closed', () => { this.showing = false; }),
			vscode.commands.registerCommand('nexusAi.library.search', (query: string, filter: CatalogFilter) => this.search(query, filter)),
			vscode.commands.registerCommand('nexusAi.library.variants', (name: string) => this.loadVariants(name)),
			vscode.commands.registerCommand('nexusAi.library.install', (model: string) => this.installer.install(model)),
			vscode.commands.registerCommand('nexusAi.library.cancel', () => this.installer.cancel()),
			vscode.commands.registerCommand('nexusAi.library.use', (model: string) => this.chat.choose(model)),
			vscode.commands.registerCommand('nexusAi.library.reload', () => this.load(true)),
			vscode.commands.registerCommand('nexusAi.library.tab', (tab: LibraryTab) => this.showTab(tab)),
			vscode.commands.registerCommand('nexusAi.library.connect', (service: string, key: string, baseUrl: string) => this.connect(service, key, baseUrl)),
			vscode.commands.registerCommand('nexusAi.library.disconnect', (service: string) => this.disconnect(service)),
			// A connection turning on or off changes what the panel can answer with, not just what
			// this window draws, so the card and the picker are refreshed from the one event.
			this.connections.onChanged(() => { this.push(); void this.chat.refresh(); }),
			// Which model is chosen is marked on its card, so a choice made here or in the panel's
			// picker is redrawn rather than left on the one chosen before.
			this.chat.onChosen(() => this.push()),
			this.installer.onProgress(progress => this.progressed(progress)),
			this.installer.onSettled(settled => void this.installSettled(settled)),
		];
	}

	attachNextEdit(model: NextEditModel): void {
		this.nextEdit = model;
		this.nextEditChanged?.dispose();
		this.nextEditChanged = model.onDidChange(() => this.push());
	}

	async browse(tab?: LibraryTab): Promise<void> {
		// Read by the next `opened`, and only that one. With the window already up there is no next
		// `opened` for it - the workbench just brings the window forward - so it is not set at all,
		// rather than left waiting to put an opening from somewhere else on the wrong tab.
		this.opensOn = !this.showing && tab === 'cloud' ? 'cloud' : 'local';
		await vscode.commands.executeCommand(OPEN_IN_EDITOR);
	}

	private async opened(): Promise<LibraryState> {
		this.showing = true;
		this.query = '';
		this.filter = 'all';
		this.tab = this.opensOn;
		this.opensOn = 'local';
		this.settled = undefined;
		this.pulling = this.installer.pulling ? { model: this.installer.pulling, status: 'downloading' } : undefined;
		// Whatever is installed now, including a next-edit model Ollama could not be asked about at start.
		void this.nextEdit?.refresh();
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

	private showTab(tab: LibraryTab): void {
		this.tab = tab === 'cloud' ? 'cloud' : 'local';
		this.push();
	}

	/**
	 * Connecting is slow - it is a round trip to somewhere else, or a process being started - and
	 * `CloudConnections` says so both at the start and at the end through `onChanged`, which is what
	 * redraws the card. Nothing is awaited here: holding the command open would hold the workbench's
	 * command service open with it, and the card is already showing that it is working.
	 */
	private connect(service: string, key: string, baseUrl: string): void {
		void this.connections.connect(service, key, baseUrl);
	}

	private disconnect(service: string): void {
		void this.connections.disconnect(service);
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
		// A next-edit model answers no question, so it is never made the chat model by being first.
		if (!settled.error && !settled.cancelled && !this.chat.chosen && this.installedNames.includes(settled.model) && !isNextEditModel(settled.model)) {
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
			tab: this.tab,
			installed: this.installedNames,
			variants: this.variantsByName,
			connections: this.connections.states(),
			chosen: this.chat.chosen,
			pulling: this.pulling,
			settled: this.settled,
			nextEdit: this.nextEditCard(),
		});
	}

	private nextEditCard(): LibraryNextEdit | undefined {
		const state = this.nextEdit?.state();
		if (!state?.listed) {
			return undefined;
		}
		return { model: NEXT_EDIT_MODEL, size: NEXT_EDIT_MODEL_SIZE, installed: state.installed, on: state.on };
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
