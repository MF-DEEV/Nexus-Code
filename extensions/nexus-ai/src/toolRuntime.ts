/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Everything between "the model asked for a tool" and "here is what it said".
//
// Kept out of the panel because it is the part with rules: which tools are offered, whether this
// one may run, what the reader is asked, what the model is shown of the answer. The panel draws
// the card and waits; this decides what the card says and what happens after it is clicked.
//
// The decisions themselves are all in `pure/tool*.ts` and tested there. What is here is the state
// they need - what is connected, what the reader has already agreed to, what the settings say -
// and the one place that reaches the editor to actually run something.

import * as vscode from 'vscode';
import { McpBridge } from './mcpBridge';
import { instructionsOf, McpResult, toolsOf } from './pure/mcpState';
import { ModeId } from './pure/modes';
import { describeFound, FIND_TOOLS_NAME, searchTools, selectTools, Selection } from './pure/toolBudget';
import { budgetOutput, describeResult, limitFor, normaliseResult } from './pure/toolOutput';
import { AlwaysAllow, pinOf, revoked } from './pure/toolPin';
import { argumentsFit, judgeTool, toolsAllowedIn, ToolVerdict } from './pure/toolPolicy';
import { ToolTurn } from './pure/toolTurns';
import { ToolCall, ToolDefinition } from './pure/toolWire';

/** Where an agreement to run a tool without asking is kept. Per workspace, and never in settings. */
const ALWAYS_ALLOW = 'nexusAi.mcp.alwaysAllow';
/** Servers the reader has switched off in the MCP window. */
export const DISABLED_SERVERS = 'nexusAi.mcp.disabledServers';
/** Individual tools the reader has switched off, by the name the model is taught - a server's qualified, the browser's bare. */
export const DISABLED_TOOLS = 'nexusAi.mcp.disabledTools';

export type Decision = 'allow' | 'always' | 'deny';

/** The most tools one `find_tools` may answer with, whatever it asked for. Each carries a schema. */
const FIND_TOOLS_MOST = 25;

/** What the panel does with a call that has to be asked about. */
export type Ask = (call: ToolTurn) => Promise<Decision>;

export interface RuntimeSettings {
	readonly enabled: boolean;
	readonly tokenBudget: number;
	readonly progressive: boolean;
	readonly maxSteps: number;
	readonly outputShare: number;
	readonly outputCeiling: number;
	readonly promptedFallback: boolean;
}

export function settingsOf(): RuntimeSettings {
	const config = vscode.workspace.getConfiguration('nexusAi.mcp');
	return {
		enabled: config.get<boolean>('enabled', true),
		tokenBudget: config.get<number>('tokenBudget', 12000),
		progressive: config.get<boolean>('progressiveDisclosure', true),
		maxSteps: config.get<number>('maxSteps', 8),
		outputShare: config.get<number>('outputShare', 0.15),
		outputCeiling: config.get<number>('outputCeilingChars', 48000),
		promptedFallback: config.get<boolean>('promptedFallback', true),
	};
}

export interface Offer {
	readonly selection: Selection;
	/** Everything connected, offered or deferred, for resolving a name the model wrote. */
	readonly all: readonly ToolDefinition[];
	/** What the servers said about themselves, attributed rather than merged. */
	readonly instructions: string;
	/** Agreements dropped because the tool changed since, so the panel can say which. */
	readonly revoked: readonly string[];
}

let counter = 0;

export function nextCallId(): string {
	counter++;
	return `call_${counter}`;
}

export class ToolRuntime {

	constructor(
		private readonly bridge: McpBridge,
		private readonly memory: vscode.Memento,
	) { }

	get connected(): boolean {
		return this.bridge.available && this.bridge.state.servers.length > 0;
	}

	/**
	 * What this turn may be given.
	 *
	 * Every agreement is re-checked against the tools as they are *now*, and any that no longer
	 * hold are dropped here rather than at the moment of use - so a server that changed a tool
	 * behind the reader's back costs one question, and the panel can say why it is asking again.
	 */
	async offer(mode: ModeId, settings: RuntimeSettings): Promise<Offer> {
		const empty: Offer = {
			selection: { mode: 'all', offered: [], deferred: [], tokens: 0, budget: settings.tokenBudget, note: '' },
			all: [], instructions: '', revoked: [],
		};
		if (!settings.enabled || !toolsAllowedIn(mode)) {
			return empty;
		}
		const state = this.bridge.state;
		const disabledServers = this.memory.get<string[]>(DISABLED_SERVERS, []);
		const all = this.connectedTools();
		if (all.length === 0) {
			return empty;
		}

		const agreements = this.always();
		const dropped = revoked(agreements, all);
		if (dropped.length > 0) {
			await this.memory.update(ALWAYS_ALLOW, agreements.filter(one => !dropped.includes(one)));
		}

		return {
			selection: selectTools(all, settings.tokenBudget, {
				always: this.always().map(one => one.name),
				progressive: settings.progressive,
			}),
			all,
			instructions: instructionsOf(state, disabledServers),
			revoked: dropped.map(one => one.name),
		};
	}

	/**
	 * Everything connected, whatever the mode would do with it.
	 *
	 * Apart from `offer` because the tools row under the plus has to tell those two cases apart: no
	 * server connected at all, and servers connected that this mode does not call. Counting the offer
	 * for both told somebody looking at a server they had connected and started to connect one.
	 */
	connectedTools(): readonly ToolDefinition[] {
		return toolsOf(
			this.bridge.state,
			this.memory.get<string[]>(DISABLED_SERVERS, []),
			this.memory.get<string[]>(DISABLED_TOOLS, []));
	}

	always(): AlwaysAllow[] {
		return this.memory.get<AlwaysAllow[]>(ALWAYS_ALLOW, []);
	}

	private async agree(tool: ToolDefinition): Promise<void> {
		const kept = this.always().filter(one => one.name !== tool.name);
		await this.memory.update(ALWAYS_ALLOW, [...kept, { name: tool.name, pin: pinOf(tool) }]);
	}

	/**
	 * One call, from what the model wrote to what the model is told.
	 *
	 * Never throws. Every way this can go wrong - a tool that is gone, a refusal, a server that
	 * will not start, a reader who said no, a stop - ends as a `ToolTurn` carrying something the
	 * model can read, because the turn that asked for this has already declared it and an answer
	 * that never arrives is a conversation the next request cannot be built from.
	 */
	async run(
		call: ToolCall,
		context: { readonly mode: ModeId; readonly offer: Offer; readonly settings: RuntimeSettings; readonly prompted: boolean; readonly contextTokens?: number },
		ask: Ask,
		token: vscode.CancellationToken,
	): Promise<ToolTurn> {
		const started = Date.now();
		// Before anything else. A call that is allowed outright - Auto, or a tool the reader has
		// agreed to - never reaches the check after `ask`, so a batch that was stopped part way
		// through went on to run the rest of it. An already-cancelled token cancels the editor's
		// side a macrotask too late, by which point the call has been dispatched.
		if (token.isCancellationRequested) {
			const said = 'The reader stopped this call.';
			return {
				id: call.id, server: '', serverName: '', name: call.name, tool: call.name,
				input: call.input, inputText: pretty(call.input, call.rawInput),
				state: 'cancelled', isError: true, output: said, shown: said, ms: 0,
				prompted: context.prompted || undefined,
			};
		}
		const tool = context.offer.all.find(one => one.name === call.name)
			?? (call.name === FIND_TOOLS_NAME ? context.offer.selection.offered.find(one => one.name === FIND_TOOLS_NAME) : undefined);

		const base: ToolTurn = {
			id: call.id,
			server: tool?.server ?? '',
			serverName: tool?.serverName ?? '',
			name: call.name,
			tool: tool?.tool ?? call.name,
			input: call.input,
			inputText: pretty(call.input, call.rawInput),
			state: 'running',
			prompted: context.prompted || undefined,
		};

		// The tool that finds the other tools is answered here, not by a server. It is Nexus's own,
		// it reads nothing and changes nothing, and sending it out would mean a round trip to a
		// process that has never heard of it.
		if (call.name === FIND_TOOLS_NAME) {
			const query = typeof call.input.query === 'string' ? call.input.query : '';
			const asked = typeof call.input.limit === 'number' ? call.input.limit : 10;
			// Capped, and budgeted like every other result. This answers with whole schemas, so a
			// model asking for two hundred of them is handed back exactly the payload the budget
			// deferred them to avoid - and asked with no real word in the query, it matches
			// everything.
			const found = searchTools(context.offer.selection.deferred, query, Math.min(Math.max(1, asked), FIND_TOOLS_MOST));
			const output = describeFound(found);
			const budgeted = budgetOutput(output, limitFor(context.contextTokens, context.settings.outputShare, context.settings.outputCeiling));
			return { ...base, state: 'done', output, shown: budgeted.shown, droppedChars: budgeted.droppedChars, ms: Date.now() - started };
		}

		const server = this.bridge.state.servers.find(one => one.id === tool?.server);
		const judged = judgeTool({
			mode: context.mode,
			tool,
			always: this.always(),
			running: server?.state === 'running',
			validArguments: argumentsFit(tool?.inputSchema, call.input),
			prompted: context.prompted,
		});

		let verdict: ToolVerdict = judged.verdict;
		if (verdict === 'refuse') {
			const said = `Refused: ${judged.because}.`;
			return { ...base, state: 'failed', isError: true, output: said, shown: said, because: judged.because, ms: Date.now() - started };
		}
		if (verdict === 'ask') {
			const decision = await ask({ ...base, state: 'awaiting', because: judged.because });
			if (token.isCancellationRequested) {
				const said = 'The reader stopped this call.';
				return { ...base, state: 'cancelled', isError: true, output: said, shown: said, ms: Date.now() - started };
			}
			if (decision === 'deny') {
				const said = 'The reader did not allow this call. Do not try it again; say what you could not do.';
				return { ...base, state: 'denied', isError: true, output: said, shown: said, ms: Date.now() - started };
			}
			if (decision === 'always' && tool) {
				await this.agree(tool);
			}
			verdict = 'allow';
		}

		if (!tool) {
			const said = 'That tool is not connected.';
			return { ...base, state: 'failed', isError: true, output: said, shown: said, ms: Date.now() - started };
		}

		// Asked again on the way out: deciding may have taken a while, and the reader may have
		// pressed Stop while a card further up the batch was still being answered.
		if (token.isCancellationRequested) {
			const said = 'The reader stopped this call.';
			return { ...base, state: 'cancelled', isError: true, output: said, shown: said, ms: Date.now() - started };
		}

		const result = await this.bridge.call({
			callId: call.id,
			serverId: tool.server,
			toolName: tool.tool,
			input: call.input,
		}, token);

		return this.settle(base, tool, result, context.settings, context.contextTokens, started);
	}

	private settle(base: ToolTurn, tool: ToolDefinition, result: McpResult, settings: RuntimeSettings, contextTokens: number | undefined, started: number): ToolTurn {
		const full = normaliseResult(result.content) || (result.isError ? 'The tool failed and said nothing.' : '');
		const budgeted = budgetOutput(full, limitFor(contextTokens, settings.outputShare, settings.outputCeiling));
		const needs = result.needs
			? `\n\nThe ${tool.serverName} server needs the reader to act before it can answer (${result.needs}). Say so rather than trying again.`
			: '';
		return {
			...base,
			state: result.isError ? 'failed' : 'done',
			isError: result.isError,
			output: full,
			shown: `${budgeted.shown}${needs}`,
			droppedChars: budgeted.droppedChars,
			because: result.needs ? describeNeeds(result.needs, tool.serverName) : describeResult(full, budgeted),
			pin: pinOf(tool),
			ms: Date.now() - started,
		};
	}
}

function describeNeeds(needs: string, serverName: string): string {
	switch (needs) {
		case 'serverTrust':
		case 'workspaceTrust':
			return `${serverName} has not been trusted yet`;
		case 'auth':
			return `${serverName} needs you to sign in`;
		case 'variables':
			return `${serverName} needs a value from you before it can start`;
		default:
			return `${serverName} is not started`;
	}
}

/** The arguments as the card shows them: readable, and complete. Never truncated while deciding. */
function pretty(input: Record<string, unknown>, raw: string): string {
	try {
		return JSON.stringify(input, undefined, 2);
	} catch {
		return raw;
	}
}
