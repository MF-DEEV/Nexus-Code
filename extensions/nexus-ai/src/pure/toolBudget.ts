/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// How many tools a model is given, and what happens to the rest.
//
// Every product that ships MCP has a limit here and every one of them is complained about: Cursor
// caps at about forty and truncates in silence, VS Code at 128, Windsurf at 100. The complaint is
// never the number, it is that the tools which did not make it are simply gone - nothing on screen
// says which, so a model that cannot do the thing looks broken rather than under-equipped.
//
// So two rules, and the first one is the whole point:
//
// **Nothing is ever dropped silently.** `offered` and `deferred` together are always exactly what
// was passed in, and `deferred` is named. A test asserts that union on a generated set, because it
// is the invariant a future optimisation would quietly break.
//
// **The limit is tokens, not tools.** A count is the wrong unit: a tool definition here measures
// anywhere from 60 to 900 tokens depending on how much JSON Schema it carries, so twenty of one
// server's tools can cost more than a hundred of another's. Measured against the default context
// window of 16384, past about a fifth of the window spent describing tools there is no room left
// for the file the question was about.
//
// Over the budget, the model is given one tool that finds the others rather than a shortened list.
// The published measurement for that shape is Anthropic's: 77k tokens of definitions became 8.7k.
// It is also the only shape that works at all on a small local model, where the whole window is
// smaller than a large server's tool list.

import { ToolDefinition } from './toolWire';
import { toOpenAiTools } from './toolWire';

/**
 * Roughly how many tokens a piece of text costs.
 *
 * Four characters to the token, which is the usual rule of thumb for English and code, and is
 * named an estimate everywhere it surfaces because it is one. Counting exactly would need each
 * backend's tokenizer, and the answer is used to decide whether to defer - a decision that does
 * not turn on the last two hundred tokens.
 */
export function estimateTokens(text: string): number {
	return Math.ceil(text.length / 4);
}

/** What a definition costs, measured over the JSON that actually goes on the wire. */
export function tokensOf(tool: ToolDefinition): number {
	return estimateTokens(JSON.stringify(toOpenAiTools([tool])[0]));
}

export function tokensIn(tools: readonly ToolDefinition[]): number {
	return tools.reduce((total, tool) => total + tokensOf(tool), 0);
}

/**
 * A fixed order: server, then tool.
 *
 * Deliberately not by relevance. An order that moves between turns changes the prompt for a
 * question that did not change, which throws away the prompt cache on every backend that has one
 * and makes the same question cost differently twice.
 */
export function orderTools(tools: readonly ToolDefinition[]): ToolDefinition[] {
	return [...tools].sort((a, b) => a.server.localeCompare(b.server) || a.tool.localeCompare(b.tool));
}

export const FIND_TOOLS_NAME = 'nexus__find_tools';

/**
 * The tool that finds the others.
 *
 * Its description has to teach the whole arrangement, because the model is being told that most of
 * what it can do is not in front of it - and a model that does not understand that answers "I have
 * no tool for that" instead of looking.
 */
export const FIND_TOOLS: ToolDefinition = {
	name: FIND_TOOLS_NAME,
	description: [
		'Find the tools that are connected but not listed here.',
		'Most of the available tools are held back to save room; this is how you reach them.',
		'Search by what you want to do - "read a file", "open a pull request" - and you get back the',
		'matching tools with their arguments, which you can then call by name.',
		'Use this before saying that something cannot be done.',
	].join(' '),
	inputSchema: {
		type: 'object',
		properties: {
			query: { type: 'string', description: 'What you are trying to do, in a few words.' },
			limit: { type: 'number', description: 'How many tools to return. 10 by default.' },
		},
		required: ['query'],
	},
	server: 'nexus',
	serverName: 'Nexus',
	tool: 'find_tools',
	annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, declared: true },
};

export interface Selection {
	/** `all` where everything fit; `search` where the rest is behind `nexus__find_tools`. */
	readonly mode: 'all' | 'search';
	readonly offered: readonly ToolDefinition[];
	/** Never empty in `search` mode, and always named in `note`. */
	readonly deferred: readonly ToolDefinition[];
	readonly tokens: number;
	readonly budget: number;
	/** The one sentence the meter and the system prompt share. */
	readonly note: string;
}

export interface SelectionOptions {
	/** Tools the reader has already allowed, which are offered up front rather than found. */
	readonly always?: readonly string[];
	/** False makes the budget a hard line: the rest is deferred and named, but not findable. */
	readonly progressive?: boolean;
}

function countBy(tools: readonly ToolDefinition[]): string {
	const perServer = new Map<string, number>();
	for (const tool of tools) {
		perServer.set(tool.serverName, (perServer.get(tool.serverName) ?? 0) + 1);
	}
	return [...perServer].map(([name, count]) => `${count} from ${name}`).join(', ');
}

/**
 * Which tools go to the model this turn.
 *
 * A single tool larger than the whole budget is offered anyway, with the note saying so: a tool
 * that can never be reached at all is a worse failure than one turn spent over budget, and it is
 * a failure nothing on screen would explain.
 */
export function selectTools(tools: readonly ToolDefinition[], budget: number, options: SelectionOptions = {}): Selection {
	const ordered = orderTools(tools);
	const total = tokensIn(ordered);
	if (ordered.length === 0) {
		return { mode: 'all', offered: [], deferred: [], tokens: 0, budget, note: '' };
	}
	if (total <= budget) {
		return { mode: 'all', offered: ordered, deferred: [], tokens: total, budget, note: '' };
	}

	const always = new Set(options.always ?? []);
	const kept: ToolDefinition[] = ordered.filter(tool => always.has(tool.name));
	const rest = ordered.filter(tool => !always.has(tool.name));

	if (options.progressive === false) {
		// A hard line. Fill up to the budget in the fixed order, and name what did not fit.
		const offered: ToolDefinition[] = [];
		let spent = tokensIn(kept);
		for (const tool of rest) {
			const cost = tokensOf(tool);
			if (spent + cost > budget && offered.length + kept.length > 0) {
				continue;
			}
			offered.push(tool);
			spent += cost;
		}
		const deferred = ordered.filter(tool => !kept.includes(tool) && !offered.includes(tool));
		return {
			mode: 'all',
			offered: orderTools([...kept, ...offered]),
			deferred,
			tokens: spent,
			budget,
			note: deferred.length ? `${deferred.length} tools are not being offered this turn (${countBy(deferred)}). Turn on progressive disclosure or switch some servers off.` : '',
		};
	}

	const offered = orderTools([FIND_TOOLS, ...kept]);
	return {
		mode: 'search',
		offered,
		deferred: rest,
		tokens: tokensIn(offered),
		budget,
		note: `${rest.length} more tools are connected (${countBy(rest)}) and are not listed here. Call ${FIND_TOOLS_NAME} to find them by what you want to do.`,
	};
}

/**
 * The tools a search finds.
 *
 * Scored rather than filtered, because a model asks in its own words: "read a file" has to reach
 * `read_text_file`, and a filter on the whole phrase reaches nothing. Every word that appears
 * anywhere in the name, the server or the description counts, and a match in the name counts for
 * more than one in the prose - which is what stops a server whose description names every tool it
 * has from winning every search.
 */
export function searchTools(tools: readonly ToolDefinition[], query: string, limit = 10): ToolDefinition[] {
	const words = query.toLowerCase().split(/[^a-z0-9]+/i).filter(one => one.length > 1);
	if (words.length === 0) {
		return orderTools(tools).slice(0, limit);
	}
	const scored = tools.map(tool => {
		const name = `${tool.tool} ${tool.serverName}`.toLowerCase();
		const prose = tool.description.toLowerCase();
		let score = 0;
		for (const word of words) {
			if (name.includes(word)) {
				score += 3;
			}
			if (prose.includes(word)) {
				score += 1;
			}
		}
		return { tool, score };
	}).filter(one => one.score > 0);

	scored.sort((a, b) => b.score - a.score
		|| a.tool.server.localeCompare(b.tool.server)
		|| a.tool.tool.localeCompare(b.tool.tool));
	return scored.slice(0, Math.max(1, limit)).map(one => one.tool);
}

/** What a search answers with: enough to call the tool, and nothing the model has to guess at. */
export function describeFound(tools: readonly ToolDefinition[]): string {
	if (tools.length === 0) {
		return 'No connected tool matches that. Say what you cannot do rather than guessing at a name.';
	}
	return tools.map(tool => JSON.stringify({
		name: tool.name,
		description: tool.description,
		inputSchema: tool.inputSchema,
	})).join('\n');
}
