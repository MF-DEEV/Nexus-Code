/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// NEXUS PATCH

import { mainWindow } from '../../../../base/browser/window.js';
import { disposableTimeout } from '../../../../base/common/async.js';
import { CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { Disposable, DisposableStore, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { autorun, derived, IObservable } from '../../../../base/common/observable.js';
import { localize } from '../../../../nls.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { mcpAccessConfig, McpAccessValue } from '../../../../platform/mcp/common/mcpManagement.js';
import { IMcpServerConfiguration, IMcpServerVariable } from '../../../../platform/mcp/common/mcpPlatformTypes.js';
import { MCP } from '../../../../platform/mcp/common/modelContextProtocol.js';
import { registerWorkbenchContribution2, WorkbenchPhase, IWorkbenchContribution } from '../../../common/contributions.js';
import { IWorkbenchMcpManagementService, LocalMcpServerScope } from '../../../services/mcp/common/mcpWorkbenchManagementService.js';
import { IHostService } from '../../../services/host/browser/host.js';
import { FocusMode } from '../../../../platform/native/common/native.js';
import { consentToMcpSignIn } from '../common/mcpSignIn.js';
import { StorageScope } from '../../../../platform/storage/common/storage.js';
import { isContributionEnabled } from '../../chat/common/enablement.js';
import { IToolProgressStep, ToolProgress } from '../../chat/common/tools/languageModelToolsService.js';
import { McpCommandIds } from '../../mcp/common/mcpCommandIds.js';
import { IMcpRegistry } from '../../mcp/common/mcpRegistryTypes.js';
import { IMcpServer, IMcpService, IMcpTool, McpConnectionState, McpServerCacheState } from '../../mcp/common/mcpTypes.js';

export interface INexusMcpToolAnnotations {
	readonly title: string;
	readonly readOnlyHint: boolean;
	readonly destructiveHint: boolean;
	readonly idempotentHint: boolean;
	readonly openWorldHint: boolean;
	readonly declared: boolean;
}

export interface INexusMcpTool {
	readonly id: string;
	readonly name: string;
	readonly referenceName: string;
	readonly title: string;
	readonly description: string;
	readonly inputSchema: object;
	readonly annotations: INexusMcpToolAnnotations;
}

export interface INexusMcpServer {
	readonly id: string;
	readonly label: string;
	readonly collectionId: string;
	readonly collectionLabel: string;
	readonly origin: string;
	readonly state: string;
	readonly error: string;
	readonly enabled: boolean;
	readonly toolsAreLive: boolean;
	readonly instructions: string;
	readonly tools: readonly INexusMcpTool[];
	/** Whether it is written in an mcp.json the editor itself manages, and so can be taken out of it. */
	readonly removable: boolean;
}

export interface INexusMcpState {
	readonly access: string;
	readonly servers: readonly INexusMcpServer[];
}

export interface INexusMcpCall {
	readonly callId: string;
	readonly serverId: string;
	readonly toolName: string;
	readonly input: object;
}

export interface INexusMcpContent {
	readonly type: string;
	readonly text: string;
	readonly data: string;
	readonly mimeType: string;
	readonly uri: string;
	readonly name: string;
	readonly description: string;
}

export interface INexusMcpResult {
	readonly callId: string;
	readonly isError: boolean;
	readonly needs: string;
	readonly content: readonly INexusMcpContent[];
	readonly structuredContent: object | undefined;
}

export interface INexusMcpProgress {
	readonly callId: string;
	readonly message: string;
	readonly percent: number;
}

export interface INexusMcpStartOutcome {
	readonly started: boolean;
	readonly needs: string;
	readonly error: string;
}

/**
 * A server to add to the profile's `mcp.json`, as the catalogue in the panel describes it.
 *
 * `config` and `inputs` are upstream's own `IMcpServerConfiguration` and `IMcpServerVariable` as
 * plain data. `values` are what the reader typed for those inputs, which go into the editor's input
 * storage - with the secrets, for an input marked `password` - and never into the file.
 */
export interface INexusMcpInstall {
	readonly name: string;
	readonly config: object;
	readonly inputs: readonly INexusMcpInstallInput[];
	readonly values: Readonly<Record<string, string>>;
}

export interface INexusMcpInstallInput {
	readonly id: string;
	readonly type: string;
	readonly description: string;
	readonly password: boolean;
}

export interface INexusMcpRemoveOutcome {
	readonly removed: boolean;
	readonly error: string;
}

export interface INexusMcpInstallOutcome {
	readonly installed: boolean;
	/** The id the editor lists the new server by, or empty where it was not listed in time. */
	readonly serverId: string;
	readonly error: string;
}

const EMPTY_CONTENT: INexusMcpContent = { type: 'text', text: '', data: '', mimeType: '', uri: '', name: '', description: '' };

const NEEDS_PREFIX = 'User interaction required: ';

/** How long a just-started server gets to list its tools before a call is judged against an empty list. */
const TOOLS_WAIT_MS = 15000;

/** How long a server just written into `mcp.json` gets to be discovered before the install gives up on starting it. */
const DISCOVERY_WAIT_MS = 10000;

/**
 * How long a new server's definition has to stay unchanged before it is started, and the most the
 * install waits for that. Longer than the 500ms the editor's server list is throttled by.
 */
const SETTLE_MS = 1000;

/**
 * The collections upstream reads out of the mcp.json files it manages itself - the profile's, a
 * workspace's - as opposed to the ones it discovers in other applications' configs, which are not
 * the editor's to rewrite.
 */
const EDITOR_CONFIG_COLLECTION = 'mcp.config.';

/**
 * How long a connect the reader asked for may take before the editor stops waiting to bring itself
 * back to the front - a sign-in in the browser takes as long as the reader takes - and how long it
 * has to have taken for that to be worth doing: a server up in a second never left the editor.
 */
const CONNECTED_WAIT_MS = 5 * 60 * 1000;
const AWAY_MS = 2500;
const SETTLE_MOST_MS = 5000;

export function needsOf(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return message.startsWith(NEEDS_PREFIX) ? message.slice(NEEDS_PREFIX.length) : '';
}

export function messageOf(error: unknown): string {
	if (error instanceof Error) {
		return error.message;
	}
	return String(error);
}

export function annotationsOf(definition: MCP.Tool): INexusMcpToolAnnotations {
	const declared = definition.annotations;
	return {
		title: declared?.title ?? '',
		readOnlyHint: declared?.readOnlyHint === true,
		destructiveHint: declared?.destructiveHint === true,
		idempotentHint: declared?.idempotentHint === true,
		openWorldHint: declared?.openWorldHint === true,
		declared: declared !== undefined,
	};
}

export function toolOf(tool: IMcpTool): INexusMcpTool {
	return {
		id: tool.id,
		name: tool.definition.name,
		referenceName: tool.referenceName,
		title: tool.definition.title ?? '',
		description: tool.definition.description ?? '',
		inputSchema: tool.definition.inputSchema,
		annotations: annotationsOf(tool.definition),
	};
}

export function contentOf(block: MCP.ContentBlock): INexusMcpContent {
	switch (block.type) {
		case 'text':
			return { ...EMPTY_CONTENT, type: 'text', text: block.text };
		case 'image':
		case 'audio':
			return { ...EMPTY_CONTENT, type: block.type, data: block.data, mimeType: block.mimeType };
		case 'resource_link':
			return {
				...EMPTY_CONTENT,
				type: 'resource_link',
				uri: block.uri,
				name: block.name,
				description: block.description ?? '',
				mimeType: block.mimeType ?? '',
			};
		case 'resource': {
			const resource = block.resource as MCP.TextResourceContents & MCP.BlobResourceContents;
			return {
				...EMPTY_CONTENT,
				type: 'resource',
				uri: resource.uri,
				mimeType: resource.mimeType ?? '',
				text: resource.text ?? '',
				data: resource.blob ?? '',
			};
		}
		default:
			return { ...EMPTY_CONTENT, type: 'text', text: JSON.stringify(block) };
	}
}

export function resultOf(callId: string, result: MCP.CallToolResult): INexusMcpResult {
	return {
		callId,
		isError: result.isError === true,
		needs: '',
		content: (result.content ?? []).map(contentOf),
		structuredContent: result.structuredContent,
	};
}

export function failureOf(callId: string, text: string, needs: string): INexusMcpResult {
	return { callId, isError: true, needs, content: [{ ...EMPTY_CONTENT, type: 'text', text }], structuredContent: undefined };
}

export function progressOf(callId: string, step: IToolProgressStep): INexusMcpProgress {
	const message = step.message === undefined ? '' : (typeof step.message === 'string' ? step.message : step.message.value);
	const percent = typeof step.progress === 'number' ? Math.round(step.progress * 100) : -1;
	return { callId, message, percent };
}

/**
 * MCP is already in this build - discovery, both transports, OAuth, trust and the tool cache all
 * ship upstream and are registered. What is missing is a way for the Nexus AI panel to reach it:
 * the upstream UI is preconditioned on chat setup that this product removed, and the extension API
 * route (`lm.invokeTool` without a chat token) answers with a native modal dialog, which is not an
 * approval a panel can draw. This is the whole of the bridge, and it is deliberately thin: core
 * carries state and calls, the extension decides what is offered, what is approved and what the
 * model is shown.
 */
export class NexusMcpBridge extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'workbench.contrib.nexusMcpBridge';

	private readonly calls = new Map<string, CancellationTokenSource>();
	private lastPushed = '';

	private readonly snapshot: IObservable<INexusMcpState>;

	constructor(
		@IMcpService private readonly mcpService: IMcpService,
		@ICommandService private readonly commandService: ICommandService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@IWorkbenchMcpManagementService private readonly managementService: IWorkbenchMcpManagementService,
		@IMcpRegistry private readonly registry: IMcpRegistry,
		@IHostService private readonly hostService: IHostService,
	) {
		super();

		this.snapshot = derived(this, reader => {
			const access = this.configurationService.getValue<string>(mcpAccessConfig) ?? McpAccessValue.All;
			const servers = this.mcpService.servers.read(reader).map(server => this.serverOf(server, reader));
			return { access, servers } satisfies INexusMcpState;
		});

		this._register(autorun(reader => {
			this.push(this.snapshot.read(reader));
		}));

		this._register(CommandsRegistry.registerCommand('nexus.mcp.state', () => this.snapshot.get()));
		this._register(CommandsRegistry.registerCommand('nexus.mcp.call', (_accessor, call: INexusMcpCall) => this.call(call)));
		this._register(CommandsRegistry.registerCommand('nexus.mcp.cancel', (_accessor, callId: string) => {
			this.calls.get(callId)?.cancel();
		}));
		this._register(CommandsRegistry.registerCommand('nexus.mcp.start', (_accessor, serverId: string) => this.start(serverId)));
		this._register(CommandsRegistry.registerCommand('nexus.mcp.stop', (_accessor, serverId: string) =>
			this.commandService.executeCommand(McpCommandIds.StopServer, serverId)));
		this._register(CommandsRegistry.registerCommand('nexus.mcp.restart', (_accessor, serverId: string) =>
			this.commandService.executeCommand(McpCommandIds.RestartServer, serverId)));
		this._register(CommandsRegistry.registerCommand('nexus.mcp.showOutput', (_accessor, serverId: string) =>
			this.commandService.executeCommand(McpCommandIds.ShowOutput, serverId)));
		this._register(CommandsRegistry.registerCommand('nexus.mcp.showConfiguration', (_accessor, collectionId: string, serverId: string) =>
			this.commandService.executeCommand(McpCommandIds.ShowConfiguration, collectionId, serverId)));
		this._register(CommandsRegistry.registerCommand('nexus.mcp.addServer', () =>
			this.commandService.executeCommand(McpCommandIds.AddConfiguration)));
		this._register(CommandsRegistry.registerCommand('nexus.mcp.install', (_accessor, request: INexusMcpInstall) => this.install(request)));
		this._register(CommandsRegistry.registerCommand('nexus.mcp.remove', (_accessor, serverId: string) => this.remove(serverId)));
		this._register(CommandsRegistry.registerCommand('nexus.mcp.refresh', () => {
			this.mcpService.resetCaches();
		}));
	}

	override dispose(): void {
		for (const source of this.calls.values()) {
			source.cancel();
			source.dispose();
		}
		this.calls.clear();
		super.dispose();
	}

	private serverOf(server: IMcpServer, reader: Parameters<Parameters<typeof derived>[1]>[0]): INexusMcpServer {
		const connection = server.connectionState.read(reader);
		const metadata = server.serverMetadata.read(reader);
		const definitions = server.readDefinitions().read(reader);
		const origin = definitions.server?.presentation?.origin?.uri ?? definitions.collection?.presentation?.origin;
		return {
			id: server.definition.id,
			label: server.definition.label,
			collectionId: server.collection.id,
			collectionLabel: server.collection.label,
			origin: origin ? origin.toString() : '',
			state: McpConnectionState.toKindString(connection.state),
			error: connection.state === McpConnectionState.Kind.Error ? connection.message : '',
			enabled: isContributionEnabled(server.enablement.read(reader)),
			toolsAreLive: server.cacheState.read(reader) === McpServerCacheState.Live,
			instructions: metadata?.serverInstructions ?? '',
			tools: server.tools.read(reader).map(toolOf),
			removable: server.collection.id.startsWith(EDITOR_CONFIG_COLLECTION),
		};
	}

	/**
	 * A redraw of an unchanged list costs a several-hundred-kilobyte object across the extension
	 * host RPC, and the observables here churn for reasons the panel cannot see - a cache state
	 * flipping while tools refresh, a connection settling. A failed push clears the mark, so a
	 * panel that was destroyed and rebuilt is told everything again on the next change.
	 */
	private push(state: INexusMcpState): void {
		const written = JSON.stringify(state);
		if (written === this.lastPushed) {
			return;
		}
		this.lastPushed = written;
		this.commandService.executeCommand('nexusAi.mcp.update', state).then(undefined, () => {
			this.lastPushed = '';
		});
	}

	private serverFor(id: string): IMcpServer | undefined {
		return this.mcpService.servers.get().find(one => one.definition.id === id);
	}

	/**
	 * Waits, briefly, for a freshly started server to list its tools.
	 *
	 * Only where there are none yet and the connection is still up: a server that stopped or
	 * failed is answered at once with whatever it had, and the wait is capped so a server that
	 * never announces anything cannot hold a call for longer than it takes to time out.
	 */
	private toolsSettled(server: IMcpServer): Promise<void> {
		// Settled is: it listed something, or its list is *live* - fetched from the running server
		// this session, so an empty one is the truth and not a list that has not arrived - or it
		// is not running to list anything. Without the middle case a server that legitimately has
		// no tools (prompts only, resources only) held every call for the whole wait.
		const settled = (tools: readonly IMcpTool[], connection: McpConnectionState, cache: McpServerCacheState) =>
			tools.length > 0 || cache === McpServerCacheState.Live || (connection.state !== McpConnectionState.Kind.Running && connection.state !== McpConnectionState.Kind.Starting);
		if (settled(server.tools.get(), server.connectionState.get(), server.cacheState.get())) {
			return Promise.resolve();
		}
		return new Promise<void>(resolve => {
			const watching = new DisposableStore();
			const done = () => {
				watching.dispose();
				resolve();
			};
			watching.add(disposableTimeout(done, TOOLS_WAIT_MS));
			// An autorun's first run happens inside its own construction, which is why it is only
			// created once the condition it watches is known to be false: settled there, it would
			// have nothing to dispose, and a disposable added to a store that has already been
			// disposed is not disposed but leaked - measured, by the leak check in the test suite.
			const listening = autorun(reader => {
				if (settled(server.tools.read(reader), server.connectionState.read(reader), server.cacheState.read(reader))) {
					done();
				}
			});
			if (watching.isDisposed) {
				listening.dispose();
			} else {
				watching.add(listening);
			}
		});
	}

	/**
	 * A model produces the flattened reference name as often as the real one, and the id as often
	 * as either. All three are answered, and a name that matches none is told which names there are
	 * rather than being refused - that list is the correction the model needs to get it right next
	 * time, and it costs one turn instead of the whole answer.
	 */
	private toolFor(server: IMcpServer, name: string): IMcpTool | undefined {
		const tools = server.tools.get();
		return tools.find(one => one.definition.name === name)
			?? tools.find(one => one.referenceName === name)
			?? tools.find(one => one.id === name);
	}

	private async start(serverId: string): Promise<INexusMcpStartOutcome> {
		const server = this.serverFor(serverId);
		if (!server) {
			return { started: false, needs: '', error: localize('nexus.mcp.noServer', "There is no MCP server called {0}.", serverId) };
		}
		try {
			// Asked for by name: its sign-in, if it has one, goes straight to the browser.
			consentToMcpSignIn(server.definition.id);
			const startedAt = Date.now();
			const state = await server.start({ promptType: 'all-untrusted' });
			void this.backWhenConnected(server, startedAt);
			return {
				started: state.state === McpConnectionState.Kind.Running,
				needs: '',
				error: state.state === McpConnectionState.Kind.Error ? state.message : '',
			};
		} catch (error) {
			return { started: false, needs: needsOf(error), error: messageOf(error) };
		}
	}

	/**
	 * Adds a server to the profile's `mcp.json` and starts it, the way upstream's own Add Server does
	 * once its wizard is through (`McpAddConfigurationCommand.run`).
	 *
	 * Two things differ, both on purpose. A value marked `password` is saved as a resolved value that
	 * names its input, which is what puts it with the encrypted secrets: upstream saves the values
	 * its wizard collected as plain text. And the start trusts the server outright
	 * (`autoTrustChanges`), which upstream reserves for an affordance that showed the reader the
	 * config first - the card the reader clicked Install on says what will run, word for word.
	 *
	 * The start is not waited for. A remote server's first start is a sign-in in the browser, which
	 * takes as long as the reader takes, and the window follows it through the state it is pushed.
	 */
	private async install(request: INexusMcpInstall): Promise<INexusMcpInstallOutcome> {
		// The servers of this name there already are, so the one started below is the one this install
		// wrote: it is started trusted, and a workspace's server that happens to share the name must not be.
		const before = new Set(this.mcpService.servers.get().filter(one => one.definition.label === request.name).map(one => one.definition.id));
		try {
			await this.managementService.install({
				name: request.name,
				config: request.config as IMcpServerConfiguration,
				inputs: request.inputs.length > 0 ? request.inputs as unknown as IMcpServerVariable[] : undefined,
			}, { target: ConfigurationTarget.USER_LOCAL });
			// Saved before the server can be discovered, so its first start finds them and does not stop
			// to ask for what the reader already typed.
			for (const input of request.inputs) {
				const value = request.values[input.id];
				if (value) {
					await this.registry.setSavedInput(`\${input:${input.id}}`, ConfigurationTarget.USER_LOCAL, {
						value,
						input: { id: input.id, type: 'promptString', description: input.description, password: input.password },
					});
				}
			}
		} catch (error) {
			return { installed: false, serverId: '', error: messageOf(error) };
		}

		const server = await this.discovered(request.name, before);
		if (!server) {
			return { installed: true, serverId: '', error: '' };
		}
		// Measured: the file is read more than once while the install writes it, and a server started
		// on the first reading is stopped by the editor half a second later "because the definition
		// changed" - and stopped again on every change after, so it never comes up. Started once the
		// definition has stopped moving, it stays up.
		await this.definitionSettled(server);
		consentToMcpSignIn(server.definition.id);
		const startedAt = Date.now();
		server.start({ promptType: 'all-untrusted', autoTrustChanges: true }).then(() => this.backWhenConnected(server, startedAt), () => { });
		return { installed: true, serverId: server.definition.id, error: '' };
	}

	/**
	 * Takes a server out of the mcp.json it is written in, through upstream's own uninstall, and
	 * forgets the values saved for its inputs - unless another server still refers to them.
	 *
	 * Only a server the editor manages: one found in another application's config is that
	 * application's to change, and a server provided by an extension has no file to take it out of.
	 */
	private async remove(serverId: string): Promise<INexusMcpRemoveOutcome> {
		const server = this.serverFor(serverId);
		if (!server || !server.collection.id.startsWith(EDITOR_CONFIG_COLLECTION)) {
			return { removed: false, error: localize('nexus.mcp.notRemovable', "{0} is not in an mcp.json this editor manages, so it cannot be removed from here.", server?.definition.label ?? serverId) };
		}
		try {
			const origin = server.readDefinitions().get().server?.presentation?.origin?.uri;
			const installed = await this.managementService.getInstalled();
			const local = installed.find(one => one.name === server.definition.label && (!origin || one.mcpResource.toString() === origin.toString()));
			if (!local) {
				return { removed: false, error: localize('nexus.mcp.notFound', "{0} was not found in its mcp.json.", server.definition.label) };
			}
			await this.managementService.uninstall(local);
			const inputsOf = (config: object) => new Set([...JSON.stringify(config).matchAll(/\$\{input:([\w.-]+)\}/g)].map(one => one[1]));
			const stillUsed = new Set(installed.filter(one => one !== local).flatMap(one => [...inputsOf(one.config)]));
			const scope = local.scope === LocalMcpServerScope.Workspace ? StorageScope.WORKSPACE : StorageScope.PROFILE;
			for (const input of inputsOf(local.config)) {
				if (!stillUsed.has(input)) {
					await this.registry.clearSavedInputs(scope, `\${input:${input}}`);
				}
			}
			return { removed: true, error: '' };
		} catch (error) {
			return { removed: false, error: messageOf(error) };
		}
	}

	/**
	 * Brings the editor back to the front once a server the reader connected has said what it has,
	 * where that took long enough that they were somewhere else - in the browser, signing in.
	 *
	 * This is what the page the sign-in comes back to used to do by opening the editor's own URL,
	 * which the browser asks about in a dialog of its own: one more question, after the answer.
	 */
	private async backWhenConnected(server: IMcpServer, startedAt: number): Promise<void> {
		const connected = await new Promise<boolean>(resolve => {
			const watching = new DisposableStore();
			const done = (value: boolean) => {
				watching.dispose();
				resolve(value);
			};
			watching.add(disposableTimeout(() => done(false), CONNECTED_WAIT_MS));
			const listening = autorun(reader => {
				const state = server.connectionState.read(reader).state;
				if (server.cacheState.read(reader) === McpServerCacheState.Live) {
					done(true);
				} else if (state === McpConnectionState.Kind.Error || state === McpConnectionState.Kind.Stopped) {
					done(false);
				}
			});
			if (watching.isDisposed) {
				listening.dispose();
			} else {
				watching.add(listening);
			}
		});
		if (connected && Date.now() - startedAt >= AWAY_MS && !this.hostService.hasFocus) {
			await this.hostService.focus(mainWindow, { mode: FocusMode.Force });
		}
	}

	/** Resolves once the server's definition has gone `SETTLE_MS` without changing, or after `SETTLE_MOST_MS`. */
	private definitionSettled(server: IMcpServer): Promise<void> {
		const definitions = server.readDefinitions();
		return new Promise(resolve => {
			const watching = new DisposableStore();
			const quiet = watching.add(new MutableDisposable());
			const done = () => {
				watching.dispose();
				resolve();
			};
			watching.add(disposableTimeout(done, SETTLE_MOST_MS));
			watching.add(autorun(reader => {
				definitions.read(reader);
				quiet.value = disposableTimeout(done, SETTLE_MS);
			}));
		});
	}

	/** The server of this name once the editor lists it, or nothing if it is not listed in time. */
	private discovered(name: string, before: ReadonlySet<string>): Promise<IMcpServer | undefined> {
		const find = (servers: readonly IMcpServer[]) => servers.find(one => one.definition.label === name && !before.has(one.definition.id));
		const now = find(this.mcpService.servers.get());
		if (now) {
			return Promise.resolve(now);
		}
		return new Promise(resolve => {
			const watching = new DisposableStore();
			const done = (server: IMcpServer | undefined) => {
				watching.dispose();
				resolve(server);
			};
			watching.add(disposableTimeout(() => done(undefined), DISCOVERY_WAIT_MS));
			// Created only once the server is known to be missing, for the reason `toolsSettled` gives.
			const listening = autorun(reader => {
				const found = find(this.mcpService.servers.read(reader));
				if (found) {
					done(found);
				}
			});
			if (watching.isDisposed) {
				listening.dispose();
			} else {
				watching.add(listening);
			}
		});
	}

	/**
	 * Every failure comes back as a result rather than a rejection. A tool that failed is something
	 * the model has to read and correct, not something to throw past it - and the same is true of a
	 * server that will not start, a name that does not exist and a call the reader stopped.
	 *
	 * The server is started here with `errorOnUserInteraction`, before the tool is touched. Calling
	 * a tool on a stopped server starts it too, but with a trust prompt - a native modal in the
	 * middle of an answer, which is the exact failure this bridge exists to avoid. Refused here, the
	 * panel is told what the server needs and draws a button for it.
	 */
	private async call(call: INexusMcpCall): Promise<INexusMcpResult> {
		const server = this.serverFor(call.serverId);
		if (!server) {
			const known = this.mcpService.servers.get().map(one => one.definition.id).join(', ');
			return failureOf(call.callId, localize('nexus.mcp.unknownServer', "There is no MCP server called {0}. The servers are: {1}.", call.serverId, known), '');
		}

		try {
			await server.start({ promptType: 'never', errorOnUserInteraction: true });
		} catch (error) {
			const needs = needsOf(error);
			return failureOf(call.callId, localize('nexus.mcp.notStarted', "The MCP server {0} is not started: {1}", server.definition.label, messageOf(error)), needs);
		}

		// `start` resolves when the connection is up, and the tools arrive a moment later over it.
		// The first call ever made to a server whose tools were never cached landed in that moment:
		// measured, "has no tool called browser_navigate. Its tools are: ." on a server that listed
		// twenty-four of them a second later. So a server that has just started is given a moment
		// to say what it has before it is asked for something by name.
		await this.toolsSettled(server);

		const tool = this.toolFor(server, call.toolName);
		if (!tool) {
			const known = server.tools.get().map(one => one.definition.name).join(', ');
			return failureOf(call.callId, localize('nexus.mcp.unknownTool', "The MCP server {0} has no tool called {1}. Its tools are: {2}.", server.definition.label, call.toolName, known), '');
		}

		const source = new CancellationTokenSource();
		this.calls.set(call.callId, source);
		const progress: ToolProgress = { report: step => this.commandService.executeCommand('nexusAi.mcp.progress', progressOf(call.callId, step)).then(undefined, () => { }) };
		try {
			const result = await tool.callWithProgress(call.input as Record<string, unknown>, progress, undefined, source.token);
			return resultOf(call.callId, result);
		} catch (error) {
			if (source.token.isCancellationRequested) {
				return failureOf(call.callId, localize('nexus.mcp.cancelled', "The reader stopped this call."), '');
			}
			return failureOf(call.callId, messageOf(error), needsOf(error));
		} finally {
			this.calls.delete(call.callId);
			source.dispose();
		}
	}
}

registerWorkbenchContribution2(NexusMcpBridge.ID, NexusMcpBridge, WorkbenchPhase.BlockRestore);
