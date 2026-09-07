/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The browser server: provided to the editor, started by it, reached through the bridge.
//
// This file owns three things and decides none of the words. It tells the editor how to launch
// the vendored Playwright MCP server, through the stable `registerMcpServerDefinitionProvider`
// API - which is what makes it a Trusted collection, started without a prompt, and listed in the
// MCP window like any other server. It knows whether there is a browser on this machine to drive,
// and which. And it is the one place that calls the server's tools by their own names, so the
// agent's executor can ask for `browser_navigate` and never think about server ids.
//
// The server is started by the bridge on the first call and not before - the same lazy rule the
// codebase index keeps - and stopped again after it has been idle for a while, because a headless
// Chrome per window that stays up for the day is a gigabyte of browsers nobody is looking at.
// Measured on this machine: a warm start is well under two seconds, which is a price worth paying
// once per hour and not once per keystroke.

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { McpBridge } from './mcpBridge';
import { BrowserChannel, BrowserChoice, browserPaths, BROWSER_PROVIDER_ID, BROWSER_SERVER_LABEL, CHANNEL_ORDER, chooseChannel, chromiumRevisionIn, holdsChromium, installChromiumLaunch, isNexusBrowserServer, launchFor, noBrowserFound, PLAYWRIGHT_BROWSERS_JSON, PLAYWRIGHT_CLI, PLAYWRIGHT_MCP_CLI, PLAYWRIGHT_MCP_VERSION, playwrightCacheDirs, viewportOrDefault } from './pure/browserLaunch';
import { McpResult, McpServerView, stateOf, ServerState } from './pure/mcpState';
import { CommandRunner } from './agent/commandRunner';

export interface BrowserSettings {
	readonly enabled: boolean;
	readonly headless: boolean;
	readonly browser: BrowserChoice;
	readonly viewport: string;
	readonly checkAfterChange: boolean;
	readonly idleMinutes: number;
	readonly serverStartTimeoutMs: number;
	readonly interact: 'ask' | 'allow';
}

export function browserSettingsOf(): BrowserSettings {
	const config = vscode.workspace.getConfiguration('nexusAi');
	const browser = config.get<string>('browser.browser', 'auto');
	const interact = config.get<string>('browser.interact', 'ask');
	return {
		enabled: config.get<boolean>('browser.enabled', true),
		headless: config.get<boolean>('browser.headless', true),
		browser: (['auto', 'chrome', 'msedge', 'chromium', 'firefox', 'webkit'] as const).includes(browser as BrowserChoice) ? browser as BrowserChoice : 'auto',
		viewport: viewportOrDefault(config.get<string>('browser.viewport', '1280x800')),
		checkAfterChange: config.get<boolean>('browser.checkAfterChange', true),
		idleMinutes: config.get<number>('browser.idleMinutes', 10),
		serverStartTimeoutMs: config.get<number>('browser.serverStartTimeoutMs', 45000),
		interact: interact === 'allow' ? 'allow' : 'ask',
	};
}

/** How long a navigation may take before the server gives up on it. */
const NAVIGATION_TIMEOUT_MS = 30000;

/** How long the browser download may run before it is given up on. Chromium is 150 MB. */
const INSTALL_WAIT_MS = 15 * 60 * 1000;

export type BrowserReadiness =
	| { readonly ready: true; readonly channel: BrowserChannel }
	| { readonly ready: false; readonly why: string; readonly canInstall: boolean };

export class BrowserServer implements vscode.Disposable {

	private readonly disposables: vscode.Disposable[] = [];
	private readonly changed = new vscode.EventEmitter<void>();
	private readonly definitionsChanged = new vscode.EventEmitter<void>();
	private readonly stopped = new vscode.EventEmitter<void>();
	private installed = new Set<BrowserChannel>();
	private probed = false;
	private idle: ReturnType<typeof setTimeout> | undefined;
	private installing = false;
	private wasUp = false;

	/** Fires when readiness, the server's state or the settings change. */
	readonly onDidChange = this.changed.event;
	/** Fires when the server has gone from running to not, by the idle clock, the reader's hand or a crash. The page it held went with it. */
	readonly onDidStop = this.stopped.event;

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly bridge: McpBridge,
		private readonly commands: CommandRunner,
		private readonly settings: () => BrowserSettings = browserSettingsOf,
	) {
		this.disposables.push(
			this.changed,
			this.definitionsChanged,
			this.stopped,
			vscode.lm.registerMcpServerDefinitionProvider(BROWSER_PROVIDER_ID, {
				onDidChangeMcpServerDefinitions: this.definitionsChanged.event,
				provideMcpServerDefinitions: () => this.definitions(),
			}),
			vscode.workspace.onDidChangeConfiguration(event => {
				if (event.affectsConfiguration('nexusAi.browser')) {
					// A changed definition is a server the editor restarts on its next use, which is
					// what a changed viewport or channel needs.
					this.definitionsChanged.fire();
					this.changed.fire();
				}
			}),
			this.bridge.onDidChange(() => {
				this.noticeStop();
				this.changed.fire();
			}),
		);
		void this.probe();
	}

	dispose(): void {
		if (this.idle) {
			clearTimeout(this.idle);
		}
		// The runner is this server's own - it holds the Chromium download, if one is in flight.
		this.commands.dispose();
		for (const one of this.disposables) {
			one.dispose();
		}
	}

	/** A server that was up and is not any more has dropped its page; whoever held the page is told. */
	private noticeStop(): void {
		const up = this.state === 'running' || this.state === 'starting';
		if (this.wasUp && !up) {
			this.stopped.fire();
		}
		this.wasUp = up;
	}

	/** The server as the editor lists it, once the editor has seen the definition. */
	get server(): McpServerView | undefined {
		return this.bridge.state.servers.find(isNexusBrowserServer);
	}

	get state(): ServerState | 'absent' {
		const server = this.server;
		return server ? stateOf(server) : 'absent';
	}

	get isInstalling(): boolean {
		return this.installing;
	}

	/**
	 * Whether there is a browser to drive, and which.
	 *
	 * A channel the reader named in settings is taken as said: the setting is theirs, and the
	 * server's own error names the browser if it is missing. `auto` needs one to have been found.
	 */
	readiness(): BrowserReadiness {
		const settings = this.settings();
		if (!settings.enabled) {
			return { ready: false, why: 'The browser is switched off in settings (nexusAi.browser.enabled).', canInstall: false };
		}
		const channel = chooseChannel(settings.browser, this.installed);
		if (channel) {
			return { ready: true, channel };
		}
		return { ready: false, why: this.probed ? noBrowserFound() : 'Nexus is still looking for a browser on this machine.', canInstall: this.probed && !this.installing };
	}

	/** Looks on the disk for the browsers Playwright can drive. Cheap: a handful of `stat` calls. */
	async probe(): Promise<void> {
		const where = { platform: process.platform as 'win32' | 'darwin' | 'linux', env: process.env, home: process.env['HOME'] ?? process.env['USERPROFILE'] ?? '' };
		const found = new Set<BrowserChannel>();
		const paths = browserPaths(where);
		for (const channel of CHANNEL_ORDER) {
			if (paths[channel].some(exists)) {
				found.add(channel);
			}
		}
		// Playwright's own Chromium, downloaded by the reader for their tests or by the button below -
		// and only the one revision this Playwright launches, or "ready" hides the download button
		// from a machine whose cache holds three older ones and nothing that runs.
		const revision = chromiumRevisionIn(readSafely(this.context.asAbsolutePath(PLAYWRIGHT_BROWSERS_JSON)));
		for (const dir of playwrightCacheDirs(where)) {
			if (hasChromium(dir, revision)) {
				found.add('chromium');
			}
		}
		if (process.platform === 'linux') {
			for (const [channel, names] of [['chrome', ['google-chrome', 'google-chrome-stable']], ['msedge', ['microsoft-edge', 'microsoft-edge-stable']], ['chromium', ['chromium', 'chromium-browser']]] as const) {
				if (names.some(onPath)) {
					found.add(channel);
				}
			}
		}
		const before = [...this.installed].sort().join(',');
		this.installed = found;
		this.probed = true;
		if (before !== [...found].sort().join(',')) {
			this.definitionsChanged.fire();
		}
		this.changed.fire();
	}

	/**
	 * Downloads Playwright's Chromium, in a terminal the reader can watch, through the server's
	 * own copy of Playwright and the editor's own Node. Nothing here runs until a person clicks.
	 */
	async installChromium(): Promise<void> {
		if (this.installing) {
			return;
		}
		this.installing = true;
		this.changed.fire();
		try {
			const launch = installChromiumLaunch(process.execPath, this.context.asAbsolutePath(PLAYWRIGHT_CLI));
			const outcome = await this.commands.start('Download Chromium for Nexus', INSTALL_WAIT_MS, 64 * 1024, undefined, { file: launch.command, args: launch.args, env: launch.env });
			if (outcome.failed) {
				void vscode.window.showErrorMessage(vscode.l10n.t('The browser download could not start: {0}', outcome.failed));
			}
		} finally {
			this.installing = false;
			await this.probe();
		}
	}

	/**
	 * One call to the server, by the tool's own name.
	 *
	 * The bridge starts the server if it is stopped, with the trust prompt refused - which for a
	 * collection this extension provides means started, since the editor trusts what an installed
	 * extension provides. The idle clock restarts on every call.
	 */
	async call(tool: string, input: Record<string, unknown>, callId: string, signal?: AbortSignal): Promise<McpResult> {
		const server = this.server;
		if (!server) {
			return failure(callId, this.bridge.available
				? 'The browser server is not listed by the editor yet. It appears a moment after the panel starts; try again.'
				: 'This build of the editor has no MCP bridge, so the browser cannot be reached.');
		}
		// A signal already aborted never fires its listener: a call made after Stop went out whole.
		if (signal?.aborted) {
			return failure(callId, 'the run was stopped');
		}
		this.touch();
		const source = new vscode.CancellationTokenSource();
		const stop = () => source.cancel();
		signal?.addEventListener('abort', stop, { once: true });
		try {
			return await this.bridge.call({ callId, serverId: server.id, toolName: tool, input }, source.token);
		} finally {
			signal?.removeEventListener('abort', stop);
			source.dispose();
		}
	}

	async stop(): Promise<void> {
		const server = this.server;
		if (server && (stateOf(server) === 'running' || stateOf(server) === 'starting')) {
			await this.bridge.stop(server.id);
			this.noticeStop();
		}
	}

	/** Restarts the idle clock. Stopped after `idleMinutes` with nobody asking. */
	private touch(): void {
		if (this.idle) {
			clearTimeout(this.idle);
		}
		const minutes = Math.max(1, this.settings().idleMinutes);
		this.idle = setTimeout(() => {
			this.idle = undefined;
			void this.stop();
		}, minutes * 60 * 1000);
	}

	/**
	 * What the editor is told to launch. Nothing at all where nothing could run: an empty list is
	 * how a server is withheld, rather than a `when` clause, because a clause going false tears a
	 * running server out from under a call.
	 */
	private definitions(): vscode.McpStdioServerDefinition[] {
		const readiness = this.readiness();
		if (!readiness.ready) {
			return [];
		}
		const settings = this.settings();
		const launch = launchFor({
			execPath: process.execPath,
			cli: this.context.asAbsolutePath(PLAYWRIGHT_MCP_CLI),
			headless: settings.headless,
			channel: readiness.channel,
			outputDir: this.outputDir(),
			viewport: settings.viewport,
			navigationTimeoutMs: NAVIGATION_TIMEOUT_MS,
		});
		const definition = new vscode.McpStdioServerDefinition(BROWSER_SERVER_LABEL, launch.command, [...launch.args], { ...launch.env }, PLAYWRIGHT_MCP_VERSION);
		// The workspace, so a relative path in an answer means what it means everywhere else here.
		// Left unset, an extension's server runs in the home folder.
		const root = vscode.workspace.workspaceFolders?.[0]?.uri;
		if (root) {
			definition.cwd = root;
		}
		return [definition];
	}

	/** Where the server writes what it writes. Under the extension's storage, never the workspace. */
	private outputDir(): string {
		const base = this.context.storageUri ?? this.context.globalStorageUri;
		const dir = path.join(base.fsPath, 'browser');
		try {
			fs.mkdirSync(dir, { recursive: true });
		} catch {
			// The server makes it itself if it can; if it cannot, its own error says so.
		}
		return dir;
	}
}

function failure(callId: string, text: string): McpResult {
	return { callId, isError: true, needs: '', content: [{ type: 'text', text, data: '', mimeType: '', uri: '', name: '', description: '' }], structuredContent: undefined };
}

function exists(file: string): boolean {
	try {
		return fs.existsSync(file);
	} catch {
		return false;
	}
}

/** Whether a Playwright cache folder holds the Chromium this Playwright launches. */
function hasChromium(dir: string, revision: string | undefined): boolean {
	try {
		return holdsChromium(fs.readdirSync(dir), revision);
	} catch {
		return false;
	}
}

function readSafely(file: string): string {
	try {
		return fs.readFileSync(file, 'utf8');
	} catch {
		return '';
	}
}

function onPath(name: string): boolean {
	const dirs = (process.env['PATH'] ?? '').split(path.delimiter);
	return dirs.some(dir => dir && exists(path.join(dir, name)));
}
