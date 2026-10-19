/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { observableValue } from '../../../../../base/common/observable.js';
import { URI } from '../../../../../base/common/uri.js';
import { runWithFakedTimers } from '../../../../../base/test/common/timeTravelScheduler.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { StorageScope } from '../../../../../platform/storage/common/storage.js';
import { TestConfigurationService } from '../../../../../platform/configuration/test/common/testConfigurationService.js';
import { TestInstantiationService } from '../../../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { MCP } from '../../../../../platform/mcp/common/modelContextProtocol.js';
import { ContributionEnablementState } from '../../../chat/common/enablement.js';
import { IMcpRegistry } from '../../../mcp/common/mcpRegistryTypes.js';
import { IWorkbenchMcpManagementService } from '../../../../services/mcp/common/mcpWorkbenchManagementService.js';
import { IHostService } from '../../../../services/host/browser/host.js';
import { IMcpServer, IMcpServerStartOpts, IMcpService, IMcpTool, McpConnectionState, McpServerCacheState, McpConnectionFailedError, MpcResponseError, UserInteractionRequiredError } from '../../../mcp/common/mcpTypes.js';
import {
	annotationsOf, contentOf, INexusMcpCall, INexusMcpInstall, INexusMcpInstallOutcome, INexusMcpResult, INexusMcpState, messageOf, needsOf,
	NexusMcpBridge, progressOf, resultOf, toolOf,
} from '../../browser/mcpBridge.js';

function toolDefinition(over: Partial<MCP.Tool> = {}): MCP.Tool {
	return {
		name: 'repo.search',
		description: 'Find text in the repository.',
		inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
		...over,
	} as MCP.Tool;
}

interface IFakeTool extends IMcpTool {
	calls: number;
}

function fakeTool(definition: MCP.Tool, answer: () => Promise<MCP.CallToolResult>): IFakeTool {
	const tool: IFakeTool = {
		id: `mcpx_${definition.name.replace(/\./g, '_')}`,
		referenceName: definition.name.replace(/\./g, '_'),
		icons: {},
		definition,
		visibility: 3,
		calls: 0,
		call: async () => {
			tool.calls++;
			return answer();
		},
		callWithProgress: async (_params: Record<string, unknown>, _progress: unknown, _context: unknown, token?: CancellationToken) => {
			tool.calls++;
			if (token?.isCancellationRequested) {
				throw new Error('canceled');
			}
			return answer();
		},
	} as unknown as IFakeTool;
	return tool;
}

interface IFakeServer extends IMcpServer {
	starts: number;
	startFails?: Error;
}

function fakeServer(tools: IMcpTool[], over: { id?: string; label?: string; state?: McpConnectionState; startFails?: Error; cacheState?: McpServerCacheState; collection?: string } = {}): IFakeServer {
	const server = {
		collection: { id: over.collection ?? 'workspace', label: 'Workspace', order: 0 },
		definition: { id: over.id ?? 'filesystem', label: over.label ?? 'filesystem' },
		enablement: observableValue('enablement', ContributionEnablementState.EnabledProfile),
		connection: observableValue('connection', undefined),
		connectionState: observableValue<McpConnectionState>('state', over.state ?? { state: McpConnectionState.Kind.Stopped }),
		serverMetadata: observableValue('metadata', { serverInstructions: 'Ask before writing.', icons: {} }),
		cacheState: observableValue('cache', over.cacheState ?? McpServerCacheState.Cached),
		tools: observableValue<readonly IMcpTool[]>('tools', tools),
		prompts: observableValue<readonly never[]>('prompts', []),
		capabilities: observableValue('capabilities', undefined),
		starts: 0,
		startFails: over.startFails,
		readDefinitions: () => observableValue('definitions', {
			server: { presentation: { origin: { uri: URI.file('/w/.vscode/mcp.json') } } },
			collection: undefined,
		}),
		showOutput: async () => { },
		start: async () => {
			server.starts++;
			if (server.startFails) {
				throw server.startFails;
			}
			return { state: McpConnectionState.Kind.Running };
		},
		stop: async () => { },
		resources: () => [][Symbol.iterator]() as never,
		resourceTemplates: async () => [],
		dispose: () => { },
	} as unknown as IFakeServer;
	return server;
}

suite('Nexus - the bridge from core MCP to the panel', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	interface IInstalls {
		readonly installed: { server: unknown; options: unknown }[];
		readonly saved: { inputId: string; target: ConfigurationTarget; value: unknown }[];
		fails?: Error;
		local?: { name: string; mcpResource: URI; scope: string; config: object }[];
		readonly uninstalled?: string[];
		readonly cleared?: { scope: unknown; inputId: unknown }[];
	}

	function bridgeWith(servers: IMcpServer[], sent: { id: string; args: unknown[] }[] = [], installs: IInstalls = { installed: [], saved: [] }) {
		const instantiation = store.add(new TestInstantiationService());
		const list = observableValue<readonly IMcpServer[]>('servers', servers);
		instantiation.stub(IMcpService, {
			servers: list,
			resetCaches: () => { },
			resetTrust: () => { },
		} as unknown as IMcpService);
		instantiation.stub(ICommandService, {
			executeCommand: async (id: string, ...args: unknown[]) => {
				sent.push({ id, args });
				return undefined;
			},
		} as unknown as ICommandService);
		instantiation.stub(IConfigurationService, new TestConfigurationService({ chat: { mcp: { access: 'all' } } }));
		instantiation.stub(IWorkbenchMcpManagementService, {
			install: async (server: unknown, options: unknown) => {
				if (installs.fails) {
					throw installs.fails;
				}
				installs.installed.push({ server, options });
				return {};
			},
			getInstalled: async () => installs.local ?? [],
			uninstall: async (local: { name: string }) => {
				(installs.uninstalled as string[] | undefined)?.push(local.name);
			},
		} as unknown as IWorkbenchMcpManagementService);
		instantiation.stub(IMcpRegistry, {
			setSavedInput: async (inputId: string, target: ConfigurationTarget, value: unknown) => {
				installs.saved.push({ inputId, target, value });
			},
			clearSavedInputs: async (scope: unknown, inputId: unknown) => {
				(installs.cleared as { scope: unknown; inputId: unknown }[] | undefined)?.push({ scope, inputId });
			},
		} as unknown as IMcpRegistry);
		instantiation.stub(IHostService, { hasFocus: true, focus: async () => { } } as unknown as IHostService);
		const bridge = store.add(instantiation.createInstance(NexusMcpBridge));
		return { bridge, list, sent, instantiation, installs };
	}

	async function callOn(bridge: NexusMcpBridge, call: Partial<INexusMcpCall> = {}): Promise<INexusMcpResult> {
		const request: INexusMcpCall = {
			callId: 'call_1',
			serverId: 'filesystem',
			toolName: 'repo.search',
			input: { query: 'checkout' },
			...call,
		};
		return (bridge as unknown as { call(c: INexusMcpCall): Promise<INexusMcpResult> }).call(request);
	}

	test('every content block reaches the panel, and an unknown one is described rather than dropped', () => {
		const blocks: MCP.ContentBlock[] = [
			{ type: 'text', text: 'hello' },
			{ type: 'image', data: 'AAA', mimeType: 'image/png' },
			{ type: 'audio', data: 'BBB', mimeType: 'audio/wav' },
			{ type: 'resource_link', uri: 'file:///w/main.rs', name: 'main.rs', mimeType: 'text/x-rust' },
			{ type: 'resource', resource: { uri: 'file:///w/a.txt', mimeType: 'text/plain', text: 'body' } },
			{ type: 'resource', resource: { uri: 'file:///w/a.bin', mimeType: 'application/octet-stream', blob: 'CCC' } },
			{ type: 'tool_use', id: 'x', name: 'y', input: {} } as unknown as MCP.ContentBlock,
		];
		assert.deepStrictEqual(blocks.map(contentOf).map(one => ({ type: one.type, text: one.text, data: one.data, uri: one.uri, mimeType: one.mimeType })), [
			{ type: 'text', text: 'hello', data: '', uri: '', mimeType: '' },
			{ type: 'image', text: '', data: 'AAA', uri: '', mimeType: 'image/png' },
			{ type: 'audio', text: '', data: 'BBB', uri: '', mimeType: 'audio/wav' },
			{ type: 'resource_link', text: '', data: '', uri: 'file:///w/main.rs', mimeType: 'text/x-rust' },
			{ type: 'resource', text: 'body', data: '', uri: 'file:///w/a.txt', mimeType: 'text/plain' },
			{ type: 'resource', text: '', data: 'CCC', uri: 'file:///w/a.bin', mimeType: 'application/octet-stream' },
			{ type: 'text', text: '{"type":"tool_use","id":"x","name":"y","input":{}}', data: '', uri: '', mimeType: '' },
		]);
	});

	test('a tool is carried with its schema and its hints, and an undeclared hint is not a safe hint', () => {
		assert.deepStrictEqual(toolOf(fakeTool(toolDefinition(), async () => ({ content: [] }))), {
			id: 'mcpx_repo_search',
			name: 'repo.search',
			referenceName: 'repo_search',
			title: '',
			description: 'Find text in the repository.',
			inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
			annotations: { title: '', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false, declared: false },
		});
		assert.deepStrictEqual(annotationsOf(toolDefinition({ annotations: { readOnlyHint: true } })), {
			title: '', readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false, declared: true,
		});
	});

	test('progress is reported as a percentage only where the server gave one', () => {
		assert.deepStrictEqual(progressOf('call_1', { message: 'reading', progress: 0.25 }), { callId: 'call_1', message: 'reading', percent: 25 });
		assert.deepStrictEqual(progressOf('call_1', { message: undefined }), { callId: 'call_1', message: '', percent: -1 });
		assert.deepStrictEqual(progressOf('call_1', { message: { value: 'md', isTrusted: false, supportThemeIcons: false } as never }), { callId: 'call_1', message: 'md', percent: -1 });
	});

	test('a failing tool is a result the model can read, never a rejection', async () => {
		const failures = [
			new MpcResponseError('no such path', -32602, undefined),
			new McpConnectionFailedError('the server went away'),
			new Error('something else'),
		];
		for (const failure of failures) {
			const tool = fakeTool(toolDefinition(), async () => { throw failure; });
			const { bridge } = bridgeWith([fakeServer([tool])]);
			const result = await callOn(bridge);
			assert.strictEqual(result.isError, true, failure.message);
			assert.strictEqual(result.content[0].text, messageOf(failure));
		}
	});

	test('a tool reporting its own failure keeps that shape - isError is a result', async () => {
		const tool = fakeTool(toolDefinition(), async () => ({ content: [{ type: 'text', text: 'path not found' }], isError: true }));
		const { bridge } = bridgeWith([fakeServer([tool])]);
		assert.deepStrictEqual(await callOn(bridge), resultOf('call_1', { content: [{ type: 'text', text: 'path not found' }], isError: true }));
	});

	test('a server needing the reader is refused before the tool is touched, so no modal can appear', async () => {
		const tool = fakeTool(toolDefinition(), async () => ({ content: [] }));
		const server = fakeServer([tool], { startFails: new UserInteractionRequiredError('serverTrust') });
		const { bridge } = bridgeWith([server]);
		const result = await callOn(bridge);
		assert.strictEqual(result.isError, true);
		assert.strictEqual(result.needs, 'serverTrust');
		assert.strictEqual(tool.calls, 0);
	});

	test('a call on a server that has just started waits for its tools rather than judging against an empty list', async () => {
		const tool = fakeTool(toolDefinition(), async () => ({ content: [{ type: 'text', text: 'found' }] }));
		const server = fakeServer([], { state: { state: McpConnectionState.Kind.Running } });
		// The connection is up the moment `start` resolves; the tools arrive over it a beat later.
		server.start = async () => {
			server.starts++;
			setTimeout(() => (server.tools as ReturnType<typeof observableValue<readonly IMcpTool[]>>).set([tool], undefined), 20);
			return { state: McpConnectionState.Kind.Running };
		};
		const { bridge } = bridgeWith([server]);
		const result = await callOn(bridge, { toolName: 'repo.search' });
		assert.deepStrictEqual({ isError: result.isError, text: result.content[0].text, calls: tool.calls }, { isError: false, text: 'found', calls: 1 });
	});

	test('a running server whose live list is empty is answered at once: an empty list from the server itself is the truth', async () => {
		const server = fakeServer([], { state: { state: McpConnectionState.Kind.Running }, cacheState: McpServerCacheState.Live });
		const { bridge } = bridgeWith([server]);
		const started = Date.now();
		const result = await callOn(bridge, { toolName: 'repo.search' });
		assert.strictEqual(result.isError, true);
		assert.ok(result.content[0].text.includes('has no tool called'), result.content[0].text);
		assert.ok(Date.now() - started < 5000, 'no wait on a list the server itself sent');
	});

	test('a server that stops before it lists anything is answered at once, not after the wait', async () => {
		const server = fakeServer([], { state: { state: McpConnectionState.Kind.Stopped } });
		const { bridge } = bridgeWith([server]);
		const started = Date.now();
		const result = await callOn(bridge, { toolName: 'repo.search' });
		assert.strictEqual(result.isError, true);
		assert.ok(Date.now() - started < 5000, 'no wait on a server that is not running');
	});

	test('the tool is found by its real name, its reference name or its id, and a miss says what there is', async () => {
		const tool = fakeTool(toolDefinition(), async () => ({ content: [{ type: 'text', text: 'found' }] }));
		const { bridge } = bridgeWith([fakeServer([tool])]);
		for (const name of ['repo.search', 'repo_search', 'mcpx_repo_search']) {
			assert.strictEqual((await callOn(bridge, { toolName: name })).content[0].text, 'found', name);
		}
		const missed = await callOn(bridge, { toolName: 'nope' });
		assert.strictEqual(missed.isError, true);
		assert.ok(missed.content[0].text.includes('repo.search'), missed.content[0].text);
	});

	test('an unknown server names the servers there are', async () => {
		const { bridge } = bridgeWith([fakeServer([fakeTool(toolDefinition(), async () => ({ content: [] }))])]);
		const result = await callOn(bridge, { serverId: 'github' });
		assert.strictEqual(result.isError, true);
		assert.ok(result.content[0].text.includes('filesystem'), result.content[0].text);
	});

	test('a cancelled call comes back as a result, and leaves nothing behind', async () => {
		let release: () => void = () => { };
		const held = new Promise<void>(resolve => { release = resolve; });
		const tool = fakeTool(toolDefinition(), async () => {
			await held;
			throw new Error('canceled');
		});
		const { bridge } = bridgeWith([fakeServer([tool])]);
		const pending = callOn(bridge);
		await Promise.resolve();
		await (bridge as unknown as { calls: Map<string, unknown> }).calls.has('call_1');
		assert.strictEqual((bridge as unknown as { calls: Map<string, unknown> }).calls.size, 1);
		await bridgeCancel(bridge, 'call_1');
		release();
		const result = await pending;
		assert.strictEqual(result.isError, true);
		assert.strictEqual((bridge as unknown as { calls: Map<string, unknown> }).calls.size, 0);
	});

	test('the same state is never pushed twice, and a changed one always is', async () => {
		const tool = fakeTool(toolDefinition(), async () => ({ content: [] }));
		const server = fakeServer([tool]);
		const sent: { id: string; args: unknown[] }[] = [];
		bridgeWith([server], sent);
		const pushes = () => sent.filter(one => one.id === 'nexusAi.mcp.update').length;
		assert.strictEqual(pushes(), 1);
		(server.cacheState as ReturnType<typeof observableValue<McpServerCacheState>>).set(McpServerCacheState.Cached, undefined);
		assert.strictEqual(pushes(), 1);
		(server.cacheState as ReturnType<typeof observableValue<McpServerCacheState>>).set(McpServerCacheState.Live, undefined);
		assert.strictEqual(pushes(), 2);
	});

	test('the state the panel is pushed says where a server came from and whether its tools are live', () => {
		const tool = fakeTool(toolDefinition(), async () => ({ content: [] }));
		const sent: { id: string; args: unknown[] }[] = [];
		bridgeWith([fakeServer([tool], { state: { state: McpConnectionState.Kind.Error, message: 'exited 1' } })], sent);
		const state = sent.find(one => one.id === 'nexusAi.mcp.update')!.args[0] as INexusMcpState;
		assert.deepStrictEqual({ ...state, servers: state.servers.map(one => ({ ...one, tools: one.tools.length })) }, {
			access: 'all',
			servers: [{
				id: 'filesystem',
				label: 'filesystem',
				collectionId: 'workspace',
				collectionLabel: 'Workspace',
				origin: URI.file('/w/.vscode/mcp.json').toString(),
				state: 'error',
				error: 'exited 1',
				enabled: true,
				toolsAreLive: false,
				instructions: 'Ask before writing.',
				tools: 1,
				removable: false,
			}],
		});
	});

	test('the words for a needed interaction are the words core throws', () => {
		assert.strictEqual(needsOf(new UserInteractionRequiredError('variables')), 'variables');
		assert.strictEqual(needsOf(new Error('plain')), '');
	});

	async function bridgeCancel(bridge: NexusMcpBridge, callId: string): Promise<void> {
		(bridge as unknown as { calls: Map<string, { cancel(): void }> }).calls.get(callId)?.cancel();
		await Promise.resolve();
	}

	test('a token is passed to the tool, so a server that honours it can stop', async () => {
		let seen: CancellationToken | undefined;
		const tool = fakeTool(toolDefinition(), async () => ({ content: [] }));
		(tool as { callWithProgress: unknown }).callWithProgress = async (_params: Record<string, unknown>, _progress: unknown, _context: unknown, token?: CancellationToken) => {
			seen = token;
			return { content: [] };
		};
		const { bridge } = bridgeWith([fakeServer([tool])]);
		await callOn(bridge);
		assert.ok(seen, 'the tool was called without a token');
	});

	function installOn(bridge: NexusMcpBridge, request: INexusMcpInstall): Promise<INexusMcpInstallOutcome> {
		return (bridge as unknown as { install(r: INexusMcpInstall): Promise<INexusMcpInstallOutcome> }).install(request);
	}

	const CONTEXT7: INexusMcpInstall = {
		name: 'context7',
		config: { type: 'http', url: 'https://mcp.context7.com/mcp', headers: { Authorization: 'Bearer ${input:context7-api-key}' } },
		inputs: [{ id: 'context7-api-key', type: 'promptString', description: 'API key', password: true }],
		values: { 'context7-api-key': 'ctx7-secret' },
	};

	// The value goes to the editor's input storage as a resolved value naming a password input,
	// which is what keeps it with the encrypted secrets; the file gets the reference alone. And the
	// server the reader clicked Install on is started trusted, once the editor lists it.
	test('a server is written to the profile, its secret kept as one, and started trusted', () => runWithFakedTimers({}, async () => {
		const server = fakeServer([], { id: 'profile.context7', label: 'context7' });
		const starts: IMcpServerStartOpts[] = [];
		(server as { start: unknown }).start = async (opts: IMcpServerStartOpts) => {
			starts.push(opts);
			return { state: McpConnectionState.Kind.Running };
		};
		const { bridge, list, installs } = bridgeWith([]);
		const outcome = installOn(bridge, CONTEXT7);
		await Promise.resolve();
		list.set([server], undefined);

		assert.deepStrictEqual({ outcome: await outcome, installs, starts }, {
			outcome: { installed: true, serverId: 'profile.context7', error: '' },
			installs: {
				installed: [{
					server: { name: 'context7', config: CONTEXT7.config, inputs: CONTEXT7.inputs },
					options: { target: ConfigurationTarget.USER_LOCAL },
				}],
				saved: [{
					inputId: '${input:context7-api-key}',
					target: ConfigurationTarget.USER_LOCAL,
					value: { value: 'ctx7-secret', input: { id: 'context7-api-key', type: 'promptString', description: 'API key', password: true } },
				}],
			},
			starts: [{ promptType: 'all-untrusted', autoTrustChanges: true }],
		});
	}));

	// Measured against the real editor: the file is read again while the install is still writing
	// it, and a server started on the first reading was stopped "because the definition changed"
	// half a second later, and on every change after. So it is started once the definition is still.
	test('a new server is started only once its definition has stopped changing', () => runWithFakedTimers({}, async () => {
		const definitions = observableValue('definitions', { server: { label: 'v1' }, collection: undefined });
		const server = fakeServer([], { id: 'profile.context7', label: 'context7' });
		const seen: string[] = [];
		(server as { readDefinitions: unknown }).readDefinitions = () => definitions;
		(server as { start: unknown }).start = async () => {
			seen.push(`start at ${definitions.get().server.label}`);
			return { state: McpConnectionState.Kind.Running };
		};
		const { bridge, list } = bridgeWith([]);
		const outcome = installOn(bridge, CONTEXT7);
		await Promise.resolve();
		list.set([server], undefined);
		for (const label of ['v2', 'v3']) {
			await new Promise(resolve => setTimeout(resolve, 600));
			seen.push(`changed to ${label}`);
			definitions.set({ server: { label }, collection: undefined }, undefined);
		}
		await outcome;
		assert.deepStrictEqual(seen, ['changed to v2', 'changed to v3', 'start at v3']);
	}));

	// The start trusts the server outright, so it has to be the one this install wrote: a workspace's
	// .vscode/mcp.json may hold a server of the same name, and that one keeps its trust prompt.
	test('a server of the same name that was there before is not the one started', () => runWithFakedTimers({}, async () => {
		const theirs = fakeServer([], { id: 'mcp.config.ws0.context7', label: 'context7' });
		const ours = fakeServer([], { id: 'mcp.config.usrlocal.context7', label: 'context7' });
		const { bridge, list } = bridgeWith([theirs]);
		const outcome = installOn(bridge, CONTEXT7);
		await Promise.resolve();
		list.set([theirs, ours], undefined);
		assert.deepStrictEqual({
			outcome: await outcome,
			starts: [(theirs as IFakeServer).starts, (ours as IFakeServer).starts],
		}, {
			outcome: { installed: true, serverId: 'mcp.config.usrlocal.context7', error: '' },
			starts: [0, 1],
		});
	}));

	test('a value left empty is not saved, and a server with no inputs writes none', () => runWithFakedTimers({}, async () => {
		const { bridge, list, installs } = bridgeWith([]);
		list.set([fakeServer([], { id: 'profile.memory', label: 'memory' }), fakeServer([], { id: 'profile.context7', label: 'context7' })], undefined);
		await installOn(bridge, { ...CONTEXT7, values: { 'context7-api-key': '' } });
		await installOn(bridge, { name: 'memory', config: { type: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'] }, inputs: [], values: {} });

		assert.deepStrictEqual({
			saved: installs.saved,
			inputsWritten: installs.installed.map(one => (one.server as { inputs: unknown }).inputs),
		}, {
			saved: [],
			inputsWritten: [CONTEXT7.inputs, undefined],
		});
	}));

	test('an install that fails is answered with why, and nothing is saved or started', async () => {
		const server = fakeServer([], { label: 'context7' });
		const { bridge, installs } = bridgeWith([server]);
		installs.fails = new Error('mcp.json is not valid JSON');

		assert.deepStrictEqual({
			outcome: await installOn(bridge, CONTEXT7),
			saved: installs.saved,
			starts: (server as IFakeServer).starts,
		}, {
			outcome: { installed: false, serverId: '', error: 'mcp.json is not valid JSON' },
			saved: [],
			starts: 0,
		});
	});

	function removeOn(bridge: NexusMcpBridge, serverId: string): Promise<{ removed: boolean; error: string }> {
		return (bridge as unknown as { remove(id: string): Promise<{ removed: boolean; error: string }> }).remove(serverId);
	}

	// Upstream's own uninstall takes it out of the file. A token saved for it is forgotten too, but
	// not one another server in the same file still refers to.
	test('a server the editor manages is removed, with the values only it used', async () => {
		const file = URI.file('/u/mcp.json');
		const github = fakeServer([], { id: 'mcp.config.usrlocal.github', label: 'github', collection: 'mcp.config.usrlocal' });
		(github as { readDefinitions: unknown }).readDefinitions = () => observableValue('definitions', { server: { presentation: { origin: { uri: file } } }, collection: undefined });
		const installs: IInstalls = {
			installed: [], saved: [], uninstalled: [], cleared: [],
			local: [
				{ name: 'github', mcpResource: file, scope: 'user', config: { type: 'http', url: 'x', headers: { a: '${input:github-token}', b: '${input:shared}' } } },
				{ name: 'other', mcpResource: file, scope: 'user', config: { type: 'stdio', command: 'x', env: { K: '${input:shared}' } } },
			],
		};
		const { bridge } = bridgeWith([github], [], installs);
		assert.deepStrictEqual({
			outcome: await removeOn(bridge, 'mcp.config.usrlocal.github'),
			uninstalled: installs.uninstalled,
			cleared: installs.cleared,
		}, {
			outcome: { removed: true, error: '' },
			uninstalled: ['github'],
			cleared: [{ scope: StorageScope.PROFILE, inputId: '${input:github-token}' }],
		});
	});

	// One found in another application's config (Claude Desktop's, Cursor's) is that application's.
	test('a server the editor does not manage is not removed, and says why', async () => {
		const installs: IInstalls = { installed: [], saved: [], uninstalled: [], cleared: [] };
		const { bridge } = bridgeWith([fakeServer([], { id: 'cursor.files', label: 'files', collection: 'cursor-discovery' })], [], installs);
		const outcome = await removeOn(bridge, 'cursor.files');
		assert.deepStrictEqual({ removed: outcome.removed, said: /cannot be removed/.test(outcome.error), uninstalled: installs.uninstalled }, { removed: false, said: true, uninstalled: [] });
	});
});
