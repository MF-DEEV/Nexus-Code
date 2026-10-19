/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The MCP window, from this side.
//
// The same split the model library uses, and for the same reason: this decides what is connected,
// what is offered and what the budget is - all of which are answered once, in `pure/` - and the
// workbench draws it and answers with intents. Neither side type-checks the other, so a test in
// `src/test` pins the field names and the command ids in both directions.

import * as fs from 'fs';
import * as vscode from 'vscode';
import { McpBridge } from './mcpBridge';
import { catalogEntry, closedApp, commandFor, installableOf, installedServer, launchOf, markOfServer, MCP_CATALOG, McpCatalogEntry, McpCatalogRuntime, onPath, PROTOCOL_MARK } from './pure/mcpCatalog';
import { McpServerView, stateOf } from './pure/mcpState';
import { ModeId } from './pure/modes';
import { qualifyTool } from './pure/toolNames';
import { whyNoTools } from './pure/toolPolicy';
import { DISABLED_SERVERS, DISABLED_TOOLS, RuntimeSettings, settingsOf, ToolRuntime } from './toolRuntime';
import { BrowserServer, browserSettingsOf } from './browserServer';
import { BrowserChannel, BROWSER_PROVIDER_ID, BROWSER_SERVER_LABEL, isNexusBrowserServer } from './pure/browserLaunch';
import { browserToolsFor } from './pure/browserTools';

const OPEN = 'nexus.mcpServers.open';
const UPDATE = 'nexus.mcpServers.update';
const CLOSE = 'nexus.mcpServers.close';

/** Where a reader without the runtime gets it: the vendor's own page, not a package manager guessed at. */
const RUNTIME_PAGES: Partial<Record<McpCatalogRuntime, string>> = {
	node: 'https://nodejs.org/en/download',
	uv: 'https://docs.astral.sh/uv/getting-started/installation/',
};

export interface McpWindowTool {
	readonly name: string;
	readonly title: string;
	readonly description: string;
	readonly readOnly: boolean;
	readonly destructive: boolean;
	readonly enabled: boolean;
	readonly always: boolean;
	readonly deferred: boolean;
}

export interface McpWindowServer {
	readonly id: string;
	readonly collectionId: string;
	readonly label: string;
	readonly state: string;
	readonly error: string;
	readonly origin: string;
	readonly enabled: boolean;
	readonly toolsAreLive: boolean;
	readonly tools: readonly McpWindowTool[];
	/** True for the server this extension provides itself, which has no configuration to open. */
	readonly builtin: boolean;
	/** A sentence under the name, where there is something to say that is not an error. */
	readonly note: string;
	/** What the reader has to do before the server can run, or empty. A setup step, not a failure. */
	readonly needs: string;
	/** The button beside `needs`, or empty where there is nothing to click. */
	readonly needsAction: string;
	/** The key of its logo in the workbench's `mcpMarks.ts`. */
	readonly mark: string;
	/** Whether Remove is offered: it is written in an mcp.json the editor manages. */
	readonly removable: boolean;
}

/** A value a catalogue server takes, typed in its card. */
export interface McpWindowCatalogueInput {
	readonly id: string;
	readonly label: string;
	readonly optional: boolean;
}

/** One server the window offers to add, as its card draws it. */
export interface McpWindowCatalogueEntry {
	readonly id: string;
	readonly name: string;
	readonly maker: string;
	/** The key of its logo in the workbench's `mcpMarks.ts`. */
	readonly mark: string;
	readonly group: string;
	readonly description: string;
	/** The URL it is reached at or the command it runs, shown before the reader agrees to it. */
	readonly launch: string;
	readonly chips: readonly string[];
	/** `available`, `needs`, `installing`, `added` or `failed`. */
	readonly state: string;
	/** What has to be on this machine first, or a sentence about what it runs inside. */
	readonly needs: string;
	/** The button beside `needs`, or empty. */
	readonly needsAction: string;
	readonly inputs: readonly McpWindowCatalogueInput[];
	readonly error: string;
	/** The server it became, once the editor lists it. */
	readonly serverId: string;
	readonly serverState: string;
}

export interface McpWindowState {
	readonly servers: readonly McpWindowServer[];
	readonly catalogue: readonly McpWindowCatalogueEntry[];
	readonly tokens: number;
	readonly budget: number;
	readonly deferred: number;
	readonly note: string;
	readonly off: string;
}

export class McpWindow implements vscode.Disposable {

	private readonly disposables: vscode.Disposable[] = [];
	private open = false;
	/** Catalogue servers being written and started, until the editor lists them. */
	private readonly installing = new Set<string>();
	/** Why the last install of a catalogue server failed, until it is tried again. */
	private readonly failed = new Map<string, string>();

	constructor(
		private readonly bridge: McpBridge,
		private readonly tools: ToolRuntime,
		private readonly memory: vscode.Memento,
		private readonly modeOfWorkspace: () => ModeId,
		/** The browser server this extension provides, where the window has one: its card is drawn differently. */
		private readonly browser?: BrowserServer,
	) {
		this.disposables.push(
			vscode.commands.registerCommand('nexusAi.mcpWindow.opened', () => {
				this.open = true;
				return this.state();
			}),
			// The setup steps a card can carry: opening the app a server runs inside, where nothing
			// answers for it, or fetching a browser for the one this extension provides - which runs
			// in a terminal the reader can watch, the card redrawing as it goes.
			vscode.commands.registerCommand('nexusAi.mcpWindow.setup', (id?: string) => this.after(async () => {
				const server = this.bridge.state.servers.find(one => one.id === id);
				const app = server && closedApp(server)?.app;
				if (app) {
					await vscode.env.openExternal(vscode.Uri.parse(app.opens));
					return;
				}
				await this.browser?.installChromium();
			})),
			vscode.commands.registerCommand('nexusAi.mcpWindow.add', () => this.after(() => this.bridge.addServer())),
			vscode.commands.registerCommand('nexusAi.mcpWindow.start', (server: string) => this.after(async () => {
				const outcome = await this.bridge.start(server);
				if (!outcome.started && outcome.error) {
					void vscode.window.showErrorMessage(outcome.error);
				}
			})),
			vscode.commands.registerCommand('nexusAi.mcpWindow.stop', (server: string) => this.after(() => this.bridge.stop(server))),
			vscode.commands.registerCommand('nexusAi.mcpWindow.restart', (server: string) => this.after(() => this.bridge.restart(server))),
			vscode.commands.registerCommand('nexusAi.mcpWindow.output', (server: string) => this.bridge.showOutput(server)),
			vscode.commands.registerCommand('nexusAi.mcpWindow.configure', (server: string) => this.configure(server)),
			vscode.commands.registerCommand('nexusAi.mcpWindow.toggleTool', (server: string, tool: string) => this.toggleTool(server, tool)),
			vscode.commands.registerCommand('nexusAi.mcpWindow.install', (id: string, values: Record<string, string>) => this.install(id, values ?? {})),
			vscode.commands.registerCommand('nexusAi.mcpWindow.getRuntime', (id: string) => this.getRuntime(id)),
			vscode.commands.registerCommand('nexusAi.mcpWindow.remove', (server: string) => this.remove(server)),
			vscode.commands.registerCommand('nexusAi.mcpWindow.toggleServer', (server: string) => this.toggleServer(server)),
			// The list changes under the window as servers start, stop and re-read their tools.
			this.bridge.onDidChange(() => void this.refresh()),
		);
		if (this.browser) {
			this.disposables.push(this.browser.onDidChange(() => void this.refresh()));
		}
	}

	dispose(): void {
		for (const one of this.disposables) {
			one.dispose();
		}
	}

	async show(): Promise<boolean> {
		await this.bridge.refreshState();
		const opened = await vscode.commands.executeCommand<boolean>(OPEN).then(one => one === true, () => false);
		this.open = opened;
		return opened;
	}

	close(): void {
		this.open = false;
		void vscode.commands.executeCommand(CLOSE).then(undefined, () => { });
	}

	/**
	 * A change lands in the window only while it is up.
	 *
	 * Not because the state is expensive, but because the command that carries it does not exist in
	 * a build without the core patch, and calling it on every server event would mean one rejected
	 * promise per event for the life of the window.
	 */
	private async refresh(): Promise<void> {
		if (!this.open) {
			return;
		}
		await vscode.commands.executeCommand(UPDATE, await this.state()).then(undefined, () => { });
	}

	private async after(run: () => Promise<void>): Promise<void> {
		await run();
		await this.refresh();
	}

	/**
	 * Adds a catalogue server: written to the profile's `mcp.json`, its values kept by the editor,
	 * started. The card shows it going in and then follows the server the editor lists.
	 */
	private async install(id: string, values: Readonly<Record<string, string>>): Promise<void> {
		const entry = catalogEntry(id);
		if (!entry || this.installing.has(id) || installedServer(entry, this.bridge.state.servers)) {
			return;
		}
		const typed = Object.fromEntries(entry.inputs
			.map(input => [input.id, (values[input.id] ?? '').trim()] as const)
			.filter(([, value]) => value !== ''));
		const missing = entry.inputs.find(input => !input.optional && !typed[input.id]);
		if (missing) {
			this.failed.set(id, `${entry.name} needs a value first: ${missing.label}.`);
			await this.refresh();
			return;
		}
		// With MCP off by policy the editor lists no server at all, so one written now would only
		// spin and then sit in the file, unlisted, with nothing said about why.
		if (this.bridge.state.access === 'none') {
			this.failed.set(id, 'MCP is switched off for this editor by policy (chat.mcp.access), so no server can be added.');
			await this.refresh();
			return;
		}
		this.failed.delete(id);
		this.installing.add(id);
		await this.refresh();

		const installable = installableOf(entry, new Set(Object.keys(typed)));
		const outcome = await this.bridge.install({ ...installable, values: typed });
		this.installing.delete(id);
		if (!outcome.installed) {
			this.failed.set(id, outcome.error || `${entry.name} could not be added.`);
		} else if (!outcome.serverId && !installedServer(entry, this.bridge.state.servers)) {
			// Written, and the editor gave it ten seconds without listing it. Said, rather than the card
			// quietly going back to Install over a server that is already in the file; it turns into
			// Installed by itself the moment the editor does list it.
			this.failed.set(id, `${entry.name} was written to your mcp.json, but the editor has not listed it. Check that file, or reload the window.`);
		}
		await this.refresh();
	}

	/**
	 * Takes a server out of its mcp.json, asked first: it rewrites a file of the reader's, and a token
	 * saved for the server goes with it.
	 */
	private async remove(serverId: string): Promise<void> {
		const server = this.bridge.state.servers.find(one => one.id === serverId);
		if (!server) {
			return;
		}
		const where = server.origin ? vscode.Uri.parse(server.origin).fsPath : 'its mcp.json';
		const choice = await vscode.window.showWarningMessage(
			`Remove ${server.label}?`,
			{ modal: true, detail: `It is taken out of ${where}, and a token saved for it is forgotten. It can be installed again from the catalogue.` },
			'Remove');
		if (choice !== 'Remove') {
			return;
		}
		const outcome = await this.bridge.remove(serverId);
		if (!outcome.removed) {
			void vscode.window.showErrorMessage(outcome.error);
		}
		await this.refresh();
	}

	/**
	 * The card's switch. Off is "the assistant does not use it", and a server switched off is
	 * stopped as well, so nothing of it keeps running; on starts it again, signing in if it must.
	 */
	private async toggleServer(serverId: string): Promise<void> {
		const off = this.memory.get<string[]>(DISABLED_SERVERS, []);
		const turningOn = off.includes(serverId);
		await this.memory.update(DISABLED_SERVERS, turningOn ? off.filter(one => one !== serverId) : [...off, serverId]);
		await this.refresh();
		if (turningOn) {
			const outcome = await this.bridge.start(serverId);
			if (!outcome.started && outcome.error) {
				void vscode.window.showErrorMessage(outcome.error);
			}
		} else {
			await this.bridge.stop(serverId);
		}
		await this.refresh();
	}

	private async getRuntime(id: string): Promise<void> {
		const page = RUNTIME_PAGES[catalogEntry(id)?.runtime ?? 'remote'];
		if (page) {
			await vscode.env.openExternal(vscode.Uri.parse(page));
		}
	}

	private async configure(server: string): Promise<void> {
		const known = this.bridge.state.servers.find(one => one.id === server);
		if (known) {
			await this.bridge.showConfiguration(known.collectionId, known.id);
		}
	}

	private async toggleTool(_server: string, tool: string): Promise<void> {
		const off = this.memory.get<string[]>(DISABLED_TOOLS, []);
		const next = off.includes(tool) ? off.filter(one => one !== tool) : [...off, tool];
		await this.memory.update(DISABLED_TOOLS, next);
		await this.refresh();
	}

	private async state(): Promise<McpWindowState> {
		const settings: RuntimeSettings = settingsOf();
		const offer = await this.tools.offer(this.modeOfWorkspace(), settings);
		const deferred = new Set(offer.selection.deferred.map(one => one.name));
		const always = new Set(this.tools.always().map(one => one.name));
		const offServers = this.memory.get<string[]>(DISABLED_SERVERS, []);
		const offTools = this.memory.get<string[]>(DISABLED_TOOLS, []);

		const servers: McpWindowServer[] = this.bridge.state.servers.map(server => isNexusBrowserServer(server) ? this.browserCard(server, offTools) : this.serverCard(server, deferred, always, offServers, offTools));
		// A browser with nothing to drive is not listed by the editor at all, since nothing is
		// provided for it; the card is still drawn, because the card is where the way out is.
		if (this.browser && !servers.some(one => one.builtin)) {
			servers.unshift(this.browserCard(undefined, offTools));
		}

		return {
			servers,
			catalogue: this.catalogue(),
			tokens: offer.selection.tokens,
			budget: offer.selection.budget,
			deferred: offer.selection.deferred.length,
			note: offer.selection.note,
			off: this.reasonOff(settings),
		};
	}

	/**
	 * The card for a server the reader configured. One that runs inside an app nothing answers for
	 * says what to do about it, in the register of a setup step: a closed app is not a fault, and
	 * the connection's own words - a refused fetch to a loopback port - told the reader nothing.
	 * Switched off, the card says Off and nothing more: the step ends in Try Again, which an Off
	 * card does not offer.
	 */
	private serverCard(server: McpServerView, deferred: ReadonlySet<string>, always: ReadonlySet<string>, offServers: readonly string[], offTools: readonly string[]): McpWindowServer {
		const closed = closedApp(server);
		const enabled = server.enabled && !offServers.includes(server.id);
		const step = enabled ? closed : undefined;
		return {
			id: server.id,
			collectionId: server.collectionId,
			label: server.label,
			state: stateOf(server),
			error: closed ? '' : server.error,
			origin: server.origin ? vscode.Uri.parse(server.origin).fsPath : '',
			enabled,
			toolsAreLive: server.toolsAreLive,
			tools: server.tools.map(tool => {
				const name = qualifyTool(server.id, tool.name);
				return {
					name,
					title: tool.title || tool.name,
					description: tool.description,
					readOnly: tool.annotations?.readOnlyHint === true,
					destructive: tool.annotations?.destructiveHint === true,
					enabled: !offTools.includes(name),
					always: always.has(name),
					deferred: deferred.has(name),
				};
			}),
			builtin: false,
			note: '',
			needs: step?.app?.closed ?? '',
			needsAction: step ? `Open ${step.name}` : '',
			mark: markOfServer(server),
			removable: server.removable,
		};
	}

	/**
	 * The card for the browser this extension provides.
	 *
	 * Drawn from what the agent is taught rather than from the twenty-four tools the server
	 * reports: those are not what any model here is offered, and a card listing them would be a
	 * card describing a different feature. What the reader can do about it is a setup step and
	 * not a failure - a browser to fetch where the machine has none - and the card says so in
	 * that register.
	 */
	private browserCard(server: McpServerView | undefined, offTools: readonly string[]): McpWindowServer {
		const readiness = this.browser?.readiness();
		const settings = browserSettingsOf();
		const taught = browserToolsFor({ browserReady: readiness?.ready === true, hasApp: true, startable: true, vision: true });
		return {
			id: server?.id ?? `nexus-code.nexus-ai/${BROWSER_SERVER_LABEL}`,
			collectionId: server?.collectionId ?? `nexus-code.nexus-ai/${BROWSER_PROVIDER_ID}`,
			label: BROWSER_SERVER_LABEL,
			state: server ? stateOf(server) : 'stopped',
			error: server?.error ?? '',
			origin: '',
			enabled: settings.enabled,
			toolsAreLive: server?.toolsAreLive ?? false,
			tools: taught.filter(one => one.playwright).map(one => ({
				name: one.name,
				title: `${one.name} · ${one.playwright}`,
				description: one.summary,
				readOnly: one.reads,
				destructive: false,
				// The same switch as any server's tool, and it works the same way: a tool switched
				// off here is one the agent is not taught, by its bare name.
				enabled: !offTools.includes(one.name),
				always: one.reads,
				deferred: false,
			})),
			builtin: true,
			mark: PROTOCOL_MARK,
			removable: false,
			note: readiness?.ready
				? `Shipped with Nexus AI: Playwright's browser server driving ${channelName(readiness.channel)}${settings.headless ? ', headless' : ''}, in a profile of its own. The agent is taught it as the tools below, in Agent mode; it starts on the agent's first look and stops after ${settings.idleMinutes} idle ${settings.idleMinutes === 1 ? 'minute' : 'minutes'}.`
				: 'Shipped with Nexus AI: Playwright\'s browser server, which the agent is taught as the tools below once there is a browser to drive.',
			needs: readiness && !readiness.ready ? readiness.why : '',
			needsAction: readiness && !readiness.ready && readiness.canInstall
				? (this.browser?.isInstalling ? 'Downloading…' : 'Download Chromium (about 150 MB)')
				: '',
		};
	}

	/**
	 * The catalogue as its cards draw it, read against what the editor lists and what this machine
	 * has. The runtimes are looked for on every drawing: a stat per PATH entry, and the reader who
	 * installs Node with the window open sees Install come alive on the next change.
	 */
	private catalogue(): McpWindowCatalogueEntry[] {
		const servers = this.bridge.state.servers;
		const found = new Map<McpCatalogRuntime, boolean>();
		const has = (runtime: McpCatalogRuntime) => {
			const command = commandFor(runtime);
			if (!command) {
				return true;
			}
			if (!found.has(runtime)) {
				found.set(runtime, onPath(command, process.env, process.platform, file => fs.existsSync(file)));
			}
			return found.get(runtime)!;
		};
		return MCP_CATALOG.map(entry => {
			const server = installedServer(entry, servers);
			if (server) {
				this.installing.delete(entry.id);
			}
			const runnable = has(entry.runtime);
			const state = server ? 'added'
				: this.installing.has(entry.id) ? 'installing'
					: !runnable ? 'needs'
						: this.failed.has(entry.id) ? 'failed'
							: 'available';
			return {
				id: entry.id,
				name: entry.name,
				maker: entry.maker,
				mark: entry.mark,
				group: entry.group,
				description: entry.description,
				launch: launchOf(entry),
				chips: chipsOf(entry),
				state,
				needs: runnable ? (entry.requires ?? '') : needsOf(entry.runtime),
				needsAction: runnable ? '' : actionFor(entry.runtime),
				inputs: entry.inputs.map(input => ({ id: input.id, label: input.label, optional: input.optional })),
				error: this.failed.get(entry.id) ?? '',
				serverId: server?.id ?? '',
				serverState: server ? catalogueStateOf(server) : '',
			};
		});
	}

	/** Why nothing here would reach a model, where that is the case. Said rather than left blank. */
	private reasonOff(settings: RuntimeSettings): string {
		if (!this.bridge.available) {
			return 'This build of the editor has no MCP bridge, so no server can be reached.';
		}
		if (!settings.enabled) {
			return 'Tools are switched off in settings (nexusAi.mcp.enabled), so nothing here is offered to a model.';
		}
		const withheld = whyNoTools(this.modeOfWorkspace());
		if (withheld) {
			return `${withheld} Nothing here is offered to a model while it is the mode you are in.`;
		}
		if (this.bridge.state.access === 'none') {
			return 'MCP is switched off for this editor by policy (chat.mcp.access).';
		}
		return '';
	}
}

/** The browser as the reader knows it, not as Playwright names the channel. */
function channelName(channel: BrowserChannel): string {
	switch (channel) {
		case 'chrome': return 'Chrome';
		case 'msedge': return 'Edge';
		case 'chromium': return 'Chromium';
	}
}

/** Where it runs and how it is signed in to, in the words a card has room for. */
function chipsOf(entry: McpCatalogEntry): string[] {
	switch (entry.runtime) {
		case 'remote':
			return entry.signIn ? ['Hosted', `Sign in with ${entry.maker}`] : ['Hosted', 'No account needed'];
		case 'node':
			return ['Runs on this machine', 'Node.js'];
		case 'uv':
			return ['Runs on this machine', 'Python, through uv'];
		case 'app':
			return [`Inside the ${entry.name} app`];
	}
}

function needsOf(runtime: McpCatalogRuntime): string {
	switch (runtime) {
		case 'node':
			return 'Needs Node.js, whose npx this machine does not have on its PATH.';
		case 'uv':
			return 'Needs uv, the Python tool runner, which this machine does not have on its PATH.';
		default:
			return '';
	}
}

function actionFor(runtime: McpCatalogRuntime): string {
	switch (runtime) {
		case 'node':
			return 'Get Node.js';
		case 'uv':
			return 'Get uv';
		default:
			return '';
	}
}

/**
 * How the catalogue says an added server stands, in the same words its own card uses: running is
 * not connected while it waits for the reader to sign in in the browser, and a server that never
 * listed anything is not connected rather than ready.
 */
function catalogueStateOf(server: McpServerView): string {
	const state = stateOf(server);
	if (state === 'running') {
		return server.toolsAreLive ? 'running' : 'starting';
	}
	if (state === 'starting' || state === 'error') {
		return state;
	}
	return server.tools.length > 0 ? 'stopped' : 'unconnected';
}
