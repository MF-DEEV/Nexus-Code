/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The connected services: what is on, what it can answer with, and what answers it.
//
// Where the secrets live is the one decision in this file worth arguing about, and it is settled:
// `context.secrets`, which is the OS keychain, and never a setting. A key in settings.json is a key
// in a file that gets opened in front of a screen share, committed by a Settings Sync, and read by
// every extension on the machine. Nothing here ever writes a key anywhere else, and nothing here
// ever puts one in a log or an error message.
//
// A subscription connection holds no secret at all: the vendor's CLI is already signed in and keeps
// its own credential wherever it keeps it. All that is stored for those is that the reader turned
// it on.

import * as vscode from 'vscode';
import { spawn } from 'child_process';
import { existsSync } from 'fs';
import { baseUrlFor, checkCredential, CLOUD_SERVICES, CloudConnectionState, CloudModel, CloudService, mergeModels, qualify, serviceOf, spawnable } from './pure/cloud';
import { AnthropicProvider } from './providers/anthropicProvider';
import { CliOutcome, CliProvider, RunCommand } from './providers/cliProvider';
import { ModelInfo, ModelProvider } from './providers/modelProvider';
import { ModelPrice } from './pure/prices';
import { OpenAiProvider } from './providers/openAiProvider';
import { CloudBackends } from './providers/modelRouter';
import { CLAUDE_PROBE_ENV, initModelOf, probeArgs, versionLabel } from './pure/claudeVersions';
import { SearxngSearch, WebSearcher, WebSearchSettings } from './webSearch';

/** Where the connections themselves are remembered. The keys are not here; only that there are keys. */
const CONNECTIONS = 'nexusAi.cloud.connections';
/** `Claude Opus (1M context)` and `5.5` make `Claude Opus 5.5 (1M context)`. */
function withVersion(title: string, version: string): string {
	const aside = title.indexOf(' (');
	return aside >= 0 ? `${title.slice(0, aside)} ${version}${title.slice(aside)}` : `${title} ${version}`;
}

/** What Claude Code's aliases stood for, and which version of Claude Code said so. */
const CLAUDE_VERSIONS = 'nexusAi.cloud.claudeVersions';
/** A probe that has not named its model by now is not going to; it is stopped and the row goes without. */
const PROBE_MS = 20_000;

/** One secret per service, under its own name, so disconnecting one cannot take another's with it. */
function secretKey(service: string): string {
	return `nexusAi.cloud.${service}`;
}

/** What is remembered about a connection between sessions. Note the absence of a credential. */
interface StoredConnection {
	readonly baseUrl?: string;
	/** What the backend said it could answer with, at connect time. Empty for a command service. */
	readonly models?: readonly string[];
	/**
	 * What it said those cost, where it publishes prices at all - which today is OpenRouter alone,
	 * on the same `/models` call the list comes from.
	 *
	 * Kept rather than re-fetched, because reconnecting on startup is deliberately offline: this
	 * product does not reach the network to open a window. Kept **with the date it was read**, for
	 * the reason the built-in table carries `PRICES_READ_ON` - a price is a claim about somebody
	 * else's billing, and a claim with no date on it is one nobody can check. It is read again on
	 * every connect.
	 */
	readonly prices?: Record<string, ModelPrice>;
	/** When `prices` was read, as `YYYY-MM-DD`. Absent for a connection stored before this existed. */
	readonly pricesReadOn?: string;
}

/** Runs a command and reports its output a line at a time. The one place a process is started. */
export const runCommand: RunCommand = (command, args, stdin, signal, onLine, env, cwd) => {
	return new Promise<CliOutcome>(resolve => {
		if (!spawnable(command) || args.some(one => !spawnable(one))) {
			resolve({ code: null, failed: 'that command was refused for containing something that is not part of a command' });
			return;
		}
		let child;
		try {
			child = spawn(command, [...args], {
				// A `.cmd` shim is what npm installs these as on Windows, and Node will not spawn one
				// without a shell. The arguments are checked above precisely because of this line.
				shell: process.platform === 'win32',
				windowsHide: true,
				signal,
				...(env ? { env: { ...process.env, ...env } } : {}),
				...(cwd ? { cwd } : {}),
			});
		} catch (error) {
			resolve({ code: null, failed: error instanceof Error ? error.message : String(error) });
			return;
		}

		const partial = { out: '', err: '' };
		const take = (stream: 'out' | 'err') => (chunk: Buffer | string) => {
			partial[stream] += String(chunk);
			let at = partial[stream].indexOf('\n');
			while (at >= 0) {
				onLine({ stream, line: partial[stream].slice(0, at).replace(/\r$/, '') });
				partial[stream] = partial[stream].slice(at + 1);
				at = partial[stream].indexOf('\n');
			}
		};
		child.stdout?.on('data', take('out'));
		child.stderr?.on('data', take('err'));

		let settled = false;
		const finish = (outcome: CliOutcome) => {
			if (settled) {
				return;
			}
			settled = true;
			// A tool that printed its last line without a newline has still printed it, and for a
			// one-line answer that is the whole answer.
			for (const stream of ['out', 'err'] as const) {
				if (partial[stream]) {
					onLine({ stream, line: partial[stream] });
					partial[stream] = '';
				}
			}
			resolve(outcome);
		};

		child.on('error', error => finish({
			code: null,
			// An abort is the reader pressing Stop, which is not a failure to start.
			failed: signal.aborted ? undefined : (error instanceof Error ? error.message : String(error)),
		}));
		child.on('close', code => finish({ code }));

		if (child.stdin) {
			// EPIPE where the tool exited before reading its input: it has already decided, and the
			// close handler above is about to say what it decided.
			child.stdin.on('error', () => { });
			child.stdin.end(stdin);
		}
	});
};

export class CloudConnections implements CloudBackends {

	private readonly providers = new Map<string, ModelProvider>();
	/**
	 * The search engines connected, apart from the models: nothing a question is answered by can be
	 * found in here, and nothing in `providers` can search. `@web` and `web_search` ask `searcher()`,
	 * which reads only this.
	 */
	private readonly searchers = new Map<string, SearxngSearch>();
	private readonly keys = new Map<string, string>();
	private readonly listed = new Map<string, readonly string[]>();
	/** What each service published its models cost, and when it said so. Empty for most of them. */
	private readonly priced = new Map<string, { readonly prices: Record<string, ModelPrice>; readonly readOn: string }>();
	private readonly errors = new Map<string, string>();
	private readonly details = new Map<string, string>();
	private readonly working = new Set<string>();
	/** `claude-cli/opus` to `5.5`: the release each of Claude Code's aliases stands for today. */
	private readonly versions = new Map<string, string>();
	private readonly changed = new vscode.EventEmitter<void>();
	/** Settles once `restore` has finished. Awaited by anything that asks what can answer. */
	private restored: Promise<void> = Promise.resolve();

	readonly onChanged = this.changed.event;

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly fetchImpl: typeof fetch = fetch,
		private readonly run: RunCommand = runCommand,
	) { }

	dispose(): void {
		this.changed.dispose();
	}

	/**
	 * Puts back what was connected last time. The key comes out of the keychain here and is held in
	 * memory for the life of the window, because a provider is asked for it on every request and
	 * reading the keychain per request would be both slow and pointless.
	 */
	restore(): Promise<void> {
		this.restored = this.putBack();
		return this.restored;
	}

	/** Settles once what was connected last time is connected again. */
	ready(): Promise<void> {
		return this.restored;
	}

	private async putBack(): Promise<void> {
		const stored = this.stored();
		for (const [service, connection] of Object.entries(stored)) {
			const definition = serviceOf(service);
			if (!definition) {
				continue;
			}
			if (definition.kind === 'search') {
				this.searchers.set(service, this.buildSearch(connection.baseUrl));
				continue;
			}
			if (definition.kind === 'key') {
				this.keys.set(service, await this.context.secrets.get(secretKey(service)) ?? '');
			}
			this.listed.set(service, connection.models ?? []);
			if (connection.prices && connection.pricesReadOn) {
				this.priced.set(service, { prices: connection.prices, readOn: connection.pricesReadOn });
			}
			this.providers.set(service, this.build(definition, connection.baseUrl));
			void this.readVersions(definition);
			void this.relist(definition);
		}
		if (this.providers.size > 0 || this.searchers.size > 0) {
			this.changed.fire();
		}
	}

	/**
	 * A signed-in CLI's list read again when its connection is put back, since what the sign-in
	 * reaches changes without anyone pressing Connect: Codex's table follows the plan and the release
	 * (`CliProvider.listModels`). Free - a file Codex keeps - so it is read every time; the stored
	 * list stands where it says nothing.
	 */
	private async relist(service: CloudService): Promise<void> {
		const provider = this.providers.get(service.id);
		if (service.kind !== 'cli' || !provider) {
			return;
		}
		const live = (await provider.listModels().catch(() => [])).map(one => one.name);
		// Disconnected, or connected afresh, while it read: that is the list now.
		if (this.providers.get(service.id) !== provider) {
			return;
		}
		const kept = this.listed.get(service.id) ?? [];
		if (live.length === 0 || (live.length === kept.length && live.every((one, index) => one === kept[index]))) {
			return;
		}
		this.listed.set(service.id, live);
		const stored = this.stored()[service.id];
		if (stored) {
			await this.remember(service.id, { ...stored, models: live });
		}
		this.changed.fire();
	}

	/**
	 * Which release each of Claude Code's aliases stands for (`pure/claudeVersions.ts`), so the
	 * picker can say `opus 5.5` and not just `opus`. Asked of the tool once per version of it, offline,
	 * and kept: an alias moves when Claude Code is updated, and a new version is a new question.
	 */
	private async readVersions(service: CloudService): Promise<void> {
		if (service.wire !== 'claudeCli' || !service.command) {
			return;
		}
		const command = service.command;
		let cli = '';
		await this.run(command, ['--version'], '', new AbortController().signal, line => {
			cli ||= line.stream === 'out' ? line.line.trim() : '';
		});
		if (!cli) {
			return;
		}
		const kept = this.context.globalState.get<{ readonly cli: string; readonly labels: Record<string, string> }>(CLAUDE_VERSIONS);
		const labels: Record<string, string> = kept?.cli === cli ? { ...kept.labels } : {};
		const missing = service.models.map(one => one.id).filter(alias => !labels[alias]);
		await Promise.all(missing.map(async alias => {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), PROBE_MS);
			let model: string | undefined;
			await this.run(command, probeArgs(alias), 'x', controller.signal, line => {
				model ??= initModelOf(line.line);
				if (model) {
					controller.abort();
				}
			}, CLAUDE_PROBE_ENV);
			clearTimeout(timer);
			const label = model ? versionLabel(model) : undefined;
			if (label) {
				labels[alias] = label;
			}
		}));
		if (missing.length > 0) {
			await this.context.globalState.update(CLAUDE_VERSIONS, { cli, labels });
		}
		let changed = false;
		for (const [alias, label] of Object.entries(labels)) {
			const key = qualify(service.id, alias);
			if (this.versions.get(key) !== label) {
				this.versions.set(key, label);
				changed = true;
			}
		}
		if (changed) {
			this.changed.fire();
		}
	}

	/**
	 * Turns a service on, having first proved it works.
	 *
	 * Nothing is written down until the backend has answered: a card that says Connected over a key
	 * with a typo in it is worse than one that says nothing, because the failure then arrives
	 * disguised as the model being unable to answer a question.
	 */
	async connect(service: string, key: string, baseUrl: string | undefined): Promise<void> {
		const definition = serviceOf(service);
		if (!definition || this.working.has(service)) {
			return;
		}
		this.working.add(service);
		this.errors.delete(service);
		this.changed.fire();

		try {
			if (definition.kind === 'search') {
				await this.connectSearch(service, baseUrl);
				return;
			}
			if (definition.kind === 'key') {
				this.keys.set(service, key);
			}
			const provider = this.build(definition, baseUrl);
			const status = await provider.status();
			if (!status.available) {
				this.keys.delete(service);
				this.errors.set(service, status.error ?? 'It did not answer.');
				return;
			}

			// The backend's own list, so the card offers what this account can actually reach rather
			// than what this file guessed when it was written.
			let live: string[] = [];
			let prices: Record<string, ModelPrice> = {};
			try {
				const listed = await provider.listModels();
				live = listed.map(one => one.name);
				prices = Object.fromEntries(listed.filter(one => one.price).map(one => [one.name, one.price!]));
			} catch {
				// It answered `status` and then would not list. The curated list stands; a service
				// that cannot enumerate is not a service that cannot answer.
			}

			if (definition.kind === 'key') {
				await this.context.secrets.store(secretKey(service), key);
			}
			this.listed.set(service, live);
			this.priced.set(service, { prices, readOn: today() });
			this.providers.set(service, provider);
			this.details.set(service, status.version ?? status.baseUrl);
			await this.remember(service, { baseUrl, models: live, prices, pricesReadOn: today() });
			void this.readVersions(definition);
		} catch (error) {
			this.keys.delete(service);
			this.errors.set(service, error instanceof Error ? error.message : String(error));
		} finally {
			this.working.delete(service);
			this.changed.fire();
		}
	}

	/**
	 * A search engine is connected the way a model is - nothing is kept until it has answered - and
	 * proved with the request it will actually be sent, because the usual way for a SearXNG to be
	 * wrong is to be up and refuse JSON.
	 */
	private async connectSearch(service: string, baseUrl: string | undefined): Promise<void> {
		const wrong = checkCredential(serviceOf(service)!, '', baseUrl ?? '');
		if (wrong) {
			this.errors.set(service, wrong);
			return;
		}
		const searcher = this.buildSearch(baseUrl);
		const status = await searcher.status();
		if (!status.available) {
			this.errors.set(service, status.error ?? 'It did not answer.');
			return;
		}
		this.searchers.set(service, searcher);
		this.details.set(service, baseUrlFor(serviceOf(service)!, baseUrl));
		await this.remember(service, { baseUrl });
	}

	/**
	 * The web search `@web` and `web_search` go through, or nothing where none is connected - which
	 * is the default, and then neither of them makes a request of any kind.
	 */
	searcher(): WebSearcher | undefined {
		return this.searchers.values().next().value;
	}

	/** Turns one off and forgets its key. The other connections are untouched. */
	async disconnect(service: string): Promise<void> {
		this.searchers.delete(service);
		this.providers.delete(service);
		this.keys.delete(service);
		this.listed.delete(service);
		this.errors.delete(service);
		this.details.delete(service);
		await this.context.secrets.delete(secretKey(service));
		const stored = { ...this.stored() };
		delete stored[service];
		await this.context.globalState.update(CONNECTIONS, stored);
		this.changed.fire();
	}

	providerFor(service: string): ModelProvider | undefined {
		return this.providers.get(service);
	}

	/**
	 * Every model that can be reached right now, named the way the router splits them.
	 *
	 * `family` is carried rather than left to be read off the name, because these names are the
	 * vendors' stable aliases where they publish them - `sonnet`, `opus` - and nothing in the string
	 * `sonnet` says Anthropic. It is the fallback `faceOf` reaches for when the name says nothing.
	 */
	models(): readonly ModelInfo[] {
		const found: ModelInfo[] = [];
		for (const service of CLOUD_SERVICES) {
			if (!this.providers.has(service.id)) {
				continue;
			}
			const priced = this.priced.get(service.id);
			for (const model of this.modelsOf(service)) {
				// The price is looked up by the name the backend used, which is the name it was
				// listed under - the qualified one is this product's, and the service never saw it.
				const price = priced?.prices[model.id];
				found.push({
					name: qualify(service.id, model.id),
					family: service.family,
					contextTokens: model.contextTokens,
					remote: true,
					via: service.title,
					...(price ? { price, priceReadOn: priced!.readOn } : {}),
					kind: service.kind === 'cli' ? 'cli' : 'key',
					...(this.versions.has(qualify(service.id, model.id)) ? { version: this.versions.get(qualify(service.id, model.id)) } : {}),
				});
			}
		}
		return found;
	}

	/** What each card should say. Every service, connected or not - the card is how you connect it. */
	states(): readonly CloudConnectionState[] {
		const stored = this.stored();
		return CLOUD_SERVICES.map(service => {
			const on = this.providers.has(service.id) || this.searchers.has(service.id);
			return {
				service: service.id,
				connected: on,
				busy: this.working.has(service.id),
				// What connecting measured, where this window is the one that connected it. A window
				// that only put the connection back has measured nothing, and says the next most
				// useful true thing rather than a version it would have to start a process to learn
				// - or an empty line where the card said something before the restart.
				detail: this.details.get(service.id)
					?? (on ? (service.kind === 'cli' ? service.command : baseUrlFor(service, stored[service.id]?.baseUrl)) : ''),
				error: this.errors.get(service.id) ?? '',
				baseUrl: baseUrlFor(service, stored[service.id]?.baseUrl),
				// A card names its models by title, `Claude Opus`; where the alias behind it is known to
				// stand for a release, the title says which, as the picker does.
				models: (on ? this.modelsOf(service) : service.models).map(model => {
					const version = this.versions.get(qualify(service.id, model.id));
					return version ? { ...model, title: withVersion(model.title, version) } : model;
				}),
			};
		});
	}

	private modelsOf(service: CloudService): readonly CloudModel[] {
		return mergeModels(service.models, this.listed.get(service.id) ?? []);
	}

	private stored(): Record<string, StoredConnection> {
		return this.context.globalState.get<Record<string, StoredConnection>>(CONNECTIONS, {});
	}

	private async remember(service: string, connection: StoredConnection): Promise<void> {
		await this.context.globalState.update(CONNECTIONS, { ...this.stored(), [service]: connection });
	}

	private buildSearch(baseUrl: string | undefined): SearxngSearch {
		return new SearxngSearch(baseUrlFor(serviceOf('searxng')!, baseUrl), webSearchSettings, this.fetchImpl);
	}

	private build(service: CloudService, baseUrl: string | undefined): ModelProvider {
		const url = baseUrlFor(service, baseUrl);
		switch (service.wire) {
			case 'anthropic':
				return new AnthropicProvider(service.title, () => this.keys.get(service.id) ?? '', () => url, this.fetchImpl);
			case 'openai':
				return new OpenAiProvider(service.id, service.title, () => this.keys.get(service.id) ?? '', () => url, this.fetchImpl);
			default:
				return new CliProvider(service.id, service.title, service.wire, service.command, this.run, askedFrom);
		}
	}
}

/**
 * Where a command-line agent is asked from: the workspace folder of the file being looked at, or
 * the first one. Only a folder on disk - a remote or virtual workspace has no path to stand in -
 * and only a trusted one: started in a folder, these tools load that project's own settings, hooks
 * and MCP servers, and some of those run commands. Untrusted, they go on standing where they did.
 */
function askedFrom(): string | undefined {
	if (!vscode.workspace.isTrusted) {
		return undefined;
	}
	const active = vscode.window.activeTextEditor?.document.uri;
	const folder = (active && vscode.workspace.getWorkspaceFolder(active)) ?? vscode.workspace.workspaceFolders?.[0];
	// A folder deleted while it was open is a spawn that fails with ENOENT, reported as the tool
	// not being installed - beside a status line that has just found it installed.
	return folder?.uri.scheme === 'file' && existsSync(folder.uri.fsPath) ? folder.uri.fsPath : undefined;
}

/** How much of the web one search brings back, read at the moment of searching. */
function webSearchSettings(): WebSearchSettings {
	const settings = vscode.workspace.getConfiguration('nexusAi');
	return { results: settings.get<number>('web.results', 5), readPages: settings.get<number>('web.readPages', 3) };
}

/** Today, as `YYYY-MM-DD`. Stamped on a price so the panel can say when it was read. */
function today(): string {
	return new Date().toISOString().slice(0, 10);
}
