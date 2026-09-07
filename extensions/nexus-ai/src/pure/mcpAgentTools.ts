/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// An MCP tool, written the way the agent already asks for things.
//
// Agent mode is taught one protocol - a tag per parameter - and the reason MCP stayed out of it
// was that handing a model two protocols in one prompt makes it write one inside the other. So
// this is not a second protocol beside the first: an MCP tool becomes a `ToolSpec` like any of the
// seven built-in ones, and everything downstream - the prompt, the parser, the cut, the trail - goes
// on knowing about exactly one shape. That is also how Cline does it, and it is the only version
// of this that a 7b model gets right.
//
// The one thing that has to be translated is the arguments. A tag holds text; an MCP tool takes
// JSON with types in it, and a server that declares `limit` a number and is handed `"10"` answers
// with a schema error the model then has to guess its way out of. So the schema is read on the way
// in and each value is turned into what the tool said it takes.

import { namesOf, ToolSpec, ToolParam, TOOLS } from './tools';
import { ToolDefinition } from './toolWire';

/** The most tools from servers that are written into the prompt as tags. */
export const MOST_AGENT_TOOLS = 24;

interface SchemaProperty {
	readonly type?: string | readonly string[];
	readonly description?: string;
	readonly enum?: readonly unknown[];
}

function propertiesOf(schema: Record<string, unknown> | undefined): Record<string, SchemaProperty> {
	const properties = schema?.['properties'];
	return properties && typeof properties === 'object' ? properties as Record<string, SchemaProperty> : {};
}

function requiredOf(schema: Record<string, unknown> | undefined): string[] {
	const required = schema?.['required'];
	return Array.isArray(required) ? required.filter((one): one is string => typeof one === 'string') : [];
}

function typeOf(property: SchemaProperty): string {
	const declared = property.type;
	if (Array.isArray(declared)) {
		// A nullable field is declared `["string", "null"]`. The null is not what it takes.
		return declared.find(one => typeof one === 'string' && one !== 'null') ?? 'string';
	}
	return typeof declared === 'string' ? declared : 'string';
}

/** The one line under a parameter, saying what the value is rather than what the type is. */
function noteOf(name: string, property: SchemaProperty): string {
	const said = (property.description ?? '').trim().replace(/\s+/g, ' ');
	const kind = typeOf(property);
	const shape = kind === 'array' || kind === 'object' ? ' Write it as JSON.' : kind === 'number' || kind === 'integer' ? ' A number.' : kind === 'boolean' ? ' true or false.' : '';
	const allowed = property.enum?.length ? ` One of: ${property.enum.map(one => String(one)).join(', ')}.` : '';
	return `${said}${shape}${allowed}`.trim() || `the ${name}`;
}

/** A value that reads like something a tool would actually be given, for the worked example. */
function exampleValue(name: string, property: SchemaProperty): string {
	if (property.enum?.length) {
		return String(property.enum[0]);
	}
	switch (typeOf(property)) {
		case 'number':
		case 'integer':
			return '10';
		case 'boolean':
			return 'true';
		case 'array':
			return '["one", "two"]';
		case 'object':
			return '{"key": "value"}';
		default:
			return /path|file/i.test(name) ? 'src/checkout.ts' : /query|search|pattern/i.test(name) ? 'total' : 'value';
	}
}

/**
 * One MCP tool as a tool the agent can be taught.
 *
 * Only the *required* parameters go into the worked example. An example carrying every optional
 * field is an example a model copies whole, and it then sends a page of arguments the reader never
 * asked for to a tool that only needed a path.
 */
export function specFromMcp(tool: ToolDefinition): ToolSpec {
	const properties = propertiesOf(tool.inputSchema);
	const required = requiredOf(tool.inputSchema);
	const params: ToolParam[] = Object.entries(properties).map(([name, property]) => ({
		name,
		required: required.includes(name),
		note: noteOf(name, property),
	}));
	const shown = params.filter(one => one.required);
	const lines = [
		`<${tool.name}>`,
		...(shown.length ? shown : params.slice(0, 1)).map(one => `<${one.name}>${exampleValue(one.name, properties[one.name] ?? {})}</${one.name}>`),
		`</${tool.name}>`,
	];
	const said = (tool.description || tool.tool).trim().replace(/\s+/g, ' ');
	return {
		name: tool.name,
		summary: `${said} (from the ${tool.serverName} server)`,
		params,
		example: lines.join('\n'),
	};
}

/**
 * The tools of the connected servers, as tools the agent may be taught.
 *
 * Capped, and the cap is said out loud by the caller rather than being a silent truncation - the
 * rule `toolBudget.ts` is built on. A name that collides with a built-in tool is dropped rather
 * than shadowing it: `read_file` must keep meaning the editor's own, or the agent's whole
 * file-reading path silently starts going through somebody's server. Qualified names make that all
 * but impossible, and "all but" is not a thing to leave to a server's choice of id.
 *
 * **Every name a built-in answers to**, not only its own: `search_codebase` also answers to
 * `codebase_search`, which is the name the other editors gave this and therefore the one that
 * arrives out of a model's weights. Guarding the real name alone would leave the alias free for a
 * server to take, and a shadowed alias is worse than a shadowed name - the model reaches for it
 * *because* it was trained to, and nothing on screen says the search it got was somebody else's.
 */
export function agentToolsFromMcp(tools: readonly ToolDefinition[], most = MOST_AGENT_TOOLS, reserved: readonly string[] = []): ToolSpec[] {
	// The built-in names, and every other name this window answers to on its own: the browser's
	// tools are a second catalogue with Playwright's own names as aliases, and a reader who has a
	// Playwright server of their own in mcp.json would otherwise have its `browser_navigate` given
	// the same bare alias - after which the model's `<browser_navigate>` lands on whichever came
	// first, and nothing on screen says which browser it drove.
	const builtIn = new Set([...TOOLS.flatMap(namesOf), ...reserved].map(one => one.toLowerCase()));
	const taken = tools.filter(one => !builtIn.has(one.name.toLowerCase())).slice(0, most);

	// How many of them would answer to each short name. A model taught `files__get_file_info`
	// writes `<get_file_info>` anyway - measured against `qwen2.5-coder:7b`, and the run then ended
	// having done nothing, because that is not a call. So the short name is an alias, but only
	// where exactly one tool would answer to it: guessing which server a shared name meant is the
	// one thing that must never be guessed.
	const bare = new Map<string, number>();
	for (const one of taken) {
		const short = one.tool.toLowerCase();
		bare.set(short, (bare.get(short) ?? 0) + 1);
	}

	const specs = taken.map(specFromMcp);

	// **No name here may be a parameter name**, which is the rule `tools.ts` states outright and has
	// already paid for once: `edit_file` takes a `<search>`, and a tool called `search` turned a
	// half-arrived edit into a call to something else. A server may name a tool `path` or `search`
	// as easily as anything else, and while the earliest-opening-tag rule happens to hold for a
	// well-formed call, a parameter tag written on its own before one is read as a call to it. The
	// qualified name is unaffected; only the short alias is given up, and the model is still taught
	// the real name.
	const parameters = new Set([...TOOLS, ...specs].flatMap(one => one.params.flatMap(param => [param.name, ...(param.aliases ?? [])].map(name => name.toLowerCase()))));

	return specs.map((spec, at) => {
		const short = taken[at].tool;
		const usable = bare.get(short.toLowerCase()) === 1
			&& !builtIn.has(short.toLowerCase())
			&& !parameters.has(short.toLowerCase())
			&& short.toLowerCase() !== spec.name.toLowerCase();
		return usable ? { ...spec, aliases: [short] } : spec;
	});
}

/**
 * What the tags said, turned into what the tool takes.
 *
 * A tag holds text and an MCP tool takes typed JSON, so a server that declared `limit` a number and
 * is handed `"10"` answers with a schema error the model then has to guess its way back out of. A
 * value that will not parse as its declared type is passed through as the text it is: the server
 * validates properly and says so in words the model can act on, which is a better answer than
 * anything invented here.
 */
export function mcpInputFromTags(schema: Record<string, unknown> | undefined, args: Readonly<Record<string, string>>): Record<string, unknown> {
	const properties = propertiesOf(schema);
	const input: Record<string, unknown> = {};
	for (const [name, raw] of Object.entries(args)) {
		const property = properties[name];
		if (!property) {
			input[name] = raw;
			continue;
		}
		input[name] = coerce(raw, typeOf(property));
	}
	return input;
}

function coerce(raw: string, kind: string): unknown {
	const text = raw.trim();
	switch (kind) {
		case 'number':
		case 'integer': {
			const asNumber = Number(text);
			return text !== '' && Number.isFinite(asNumber) ? asNumber : raw;
		}
		case 'boolean':
			return text.toLowerCase() === 'true' ? true : text.toLowerCase() === 'false' ? false : raw;
		case 'array':
		case 'object':
			try {
				return JSON.parse(text) as unknown;
			} catch {
				return raw;
			}
		default:
			return raw;
	}
}
