/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The MCP servers the window offers to add with one click.
//
// Real servers, run by the people who make the thing they reach, written down here as the config
// that goes into the profile's `mcp.json`. Remote first: a hosted server needs nothing on this
// machine and signs in through the browser with upstream's MCP OAuth, so it works the moment it is
// added. A local one needs Node or uv, which the window checks for before it offers Install -
// every other editor writes the `npx` line and lets the start fail.
//
// A secret is never written into the config. Where a server takes a token it is an `${input:…}`
// reference, and the value goes into the editor's encrypted input storage beside it.

import { McpServerView } from './mcpState';

export type McpCatalogGroup = 'code' | 'docs' | 'services' | 'data';

/** What has to be on this machine for the server to run. */
export type McpCatalogRuntime = 'remote' | 'node' | 'uv' | 'app';

/** A value the server takes, always a secret. Its id is the `${input:…}` the config refers to. */
export interface McpCatalogInput {
	readonly id: string;
	readonly label: string;
	/** Optional values that are left empty take whatever refers to them out of the config. */
	readonly optional: boolean;
}

export type McpCatalogConfig =
	| { readonly type: 'stdio'; readonly command: string; readonly args: readonly string[]; readonly env?: Readonly<Record<string, string>> }
	| { readonly type: 'http'; readonly url: string; readonly headers?: Readonly<Record<string, string>> };

export interface McpCatalogEntry {
	/** The server's name in `mcp.json`, which is also the label the editor lists it by. */
	readonly id: string;
	readonly name: string;
	readonly maker: string;
	/** The key of its logo in `mcpMarks.ts`. */
	readonly mark: string;
	readonly group: McpCatalogGroup;
	readonly description: string;
	readonly runtime: McpCatalogRuntime;
	/** Whether the first start opens the vendor's sign-in in the browser. */
	readonly signIn: boolean;
	readonly inputs: readonly McpCatalogInput[];
	readonly config: McpCatalogConfig;
	/** A sentence the card carries about what else it takes, where it takes more than an install. */
	readonly requires?: string;
	/** For a server that runs inside a desktop app: the link that opens the app, and what its card says while nothing answers. */
	readonly app?: { readonly opens: string; readonly closed: string };
}

/** The shape upstream's `IWorkbenchMcpManagementService.install` takes, as plain data. */
export interface McpInstallable {
	readonly name: string;
	readonly config: McpCatalogConfig;
	readonly inputs: readonly { readonly id: string; readonly type: 'promptString'; readonly description: string; readonly password: true }[];
}

export const MCP_CATALOG: readonly McpCatalogEntry[] = [
	{
		id: 'github', name: 'GitHub', maker: 'GitHub', mark: 'github', group: 'code',
		description: 'Repositories, issues, pull requests and Actions runs. Read a PR, open an issue, look at why a workflow failed.',
		runtime: 'remote', signIn: true,
		inputs: [{ id: 'github-token', label: 'Personal access token (optional, otherwise sign in with GitHub)', optional: true }],
		config: { type: 'http', url: 'https://api.githubcopilot.com/mcp/', headers: { 'X-MCP-Toolsets': 'repos,issues,pull_requests,actions', 'Authorization': 'Bearer ${input:github-token}' } },
	},
	{
		id: 'git', name: 'Git', maker: 'Model Context Protocol', mark: 'git', group: 'code',
		description: 'Log, diff, blame, branches and commits of the repository open here, without going through a terminal.',
		runtime: 'uv', signIn: false, inputs: [],
		config: { type: 'stdio', command: 'uvx', args: ['mcp-server-git'] },
	},
	{
		id: 'filesystem', name: 'Filesystem', maker: 'Model Context Protocol', mark: 'modelcontextprotocol', group: 'code',
		description: 'Reads, writes, moves and searches files in the folders open here, and nothing outside them. With no folder open it can reach nothing.',
		runtime: 'node', signIn: false, inputs: [],
		config: { type: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem'] },
	},
	{
		id: 'context7', name: 'Context7', maker: 'Upstash', mark: 'context7', group: 'docs',
		description: 'Current documentation and examples for thousands of libraries, so answers use the API as it is today and not as the model remembers it.',
		runtime: 'remote', signIn: false,
		inputs: [{ id: 'context7-api-key', label: 'API key (optional, raises the rate limit)', optional: true }],
		config: { type: 'http', url: 'https://mcp.context7.com/mcp', headers: { 'Authorization': 'Bearer ${input:context7-api-key}' } },
	},
	{
		id: 'fetch', name: 'Fetch', maker: 'Model Context Protocol', mark: 'modelcontextprotocol', group: 'docs',
		description: 'Opens a web page and turns it into Markdown the model can read: a changelog, an issue thread, a blog post.',
		runtime: 'uv', signIn: false, inputs: [],
		config: { type: 'stdio', command: 'uvx', args: ['mcp-server-fetch'] },
	},
	{
		id: 'linear', name: 'Linear', maker: 'Linear', mark: 'linear', group: 'services',
		description: 'Find, create and update issues, projects and comments in your Linear workspace.',
		runtime: 'remote', signIn: true, inputs: [],
		config: { type: 'http', url: 'https://mcp.linear.app/mcp' },
	},
	{
		id: 'notion', name: 'Notion', maker: 'Notion', mark: 'notion', group: 'services',
		description: 'Search your workspace, read pages and databases, and write specs and notes back to them.',
		runtime: 'remote', signIn: true, inputs: [],
		config: { type: 'http', url: 'https://mcp.notion.com/mcp' },
	},
	{
		id: 'sentry', name: 'Sentry', maker: 'Sentry', mark: 'sentry', group: 'services',
		description: 'Errors, stack traces and releases from your Sentry projects, next to the code they point at.',
		runtime: 'remote', signIn: true, inputs: [],
		config: { type: 'http', url: 'https://mcp.sentry.dev/mcp' },
	},
	{
		id: 'vercel', name: 'Vercel', maker: 'Vercel', mark: 'vercel', group: 'services',
		description: 'Projects, deployments and build logs on Vercel, and a search of Vercel\'s documentation.',
		runtime: 'remote', signIn: true, inputs: [],
		config: { type: 'http', url: 'https://mcp.vercel.com' },
		requires: 'Vercel lets in only the editors it has reviewed, so its sign-in may turn Nexus Code away.',
	},
	{
		id: 'supabase', name: 'Supabase', maker: 'Supabase', mark: 'supabase', group: 'services',
		description: 'Tables, SQL, migrations, logs and edge functions of your Supabase projects.',
		runtime: 'remote', signIn: true, inputs: [],
		config: { type: 'http', url: 'https://mcp.supabase.com/mcp' },
	},
	{
		id: 'stripe', name: 'Stripe', maker: 'Stripe', mark: 'stripe', group: 'services',
		description: 'Customers, payments, subscriptions and invoices in your Stripe account, plus Stripe\'s documentation.',
		runtime: 'remote', signIn: true, inputs: [],
		config: { type: 'http', url: 'https://mcp.stripe.com' },
	},
	{
		id: 'figma', name: 'Figma', maker: 'Figma', mark: 'figma', group: 'services',
		description: 'The frame selected in Figma, its variables and components, so a design can be built as it was drawn.',
		runtime: 'app', signIn: false, inputs: [],
		config: { type: 'http', url: 'http://127.0.0.1:3845/mcp' },
		requires: 'Runs inside the Figma desktop app: in Dev Mode, turn on "Enable desktop MCP server" in the inspect panel. Needs a Dev or Full seat.',
		app: {
			opens: 'figma:',
			closed: 'Figma isn\'t answering: the app is closed, or its MCP server is off. Open Figma, switch to Dev Mode (Shift+D), turn on "Enable desktop MCP server" in the inspect panel, then Try Again.',
		},
	},
	{
		id: 'postgres', name: 'Postgres', maker: 'Crystal DBA', mark: 'postgresql', group: 'data',
		description: 'Schema, read-only queries, query plans and index advice for a Postgres database.',
		runtime: 'uv', signIn: false,
		inputs: [{ id: 'postgres-database-uri', label: 'Connection string, postgresql://user:password@host:5432/db', optional: false }],
		config: { type: 'stdio', command: 'uvx', args: ['postgres-mcp', '--access-mode=restricted'], env: { 'DATABASE_URI': '${input:postgres-database-uri}' } },
	},
	{
		id: 'memory', name: 'Memory', maker: 'Model Context Protocol', mark: 'modelcontextprotocol', group: 'data',
		description: 'A knowledge graph the assistant keeps between conversations: people, projects and decisions it was told about.',
		runtime: 'node', signIn: false, inputs: [],
		// Its graph lives beside the package by default, which under `npx` is a cache that a clean or an
		// update empties: the memory the card promises between conversations would go with it.
		config: { type: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'], env: { 'MEMORY_FILE_PATH': '${userHome}/.nexus-code-memory.jsonl' } },
	},
	{
		id: 'sequential-thinking', name: 'Sequential Thinking', maker: 'Model Context Protocol', mark: 'modelcontextprotocol', group: 'data',
		description: 'Lets a model work through a hard problem in numbered steps it can revise, instead of answering in one go.',
		runtime: 'node', signIn: false, inputs: [],
		config: { type: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-sequential-thinking'] },
	},
];

export function catalogEntry(id: string): McpCatalogEntry | undefined {
	return MCP_CATALOG.find(one => one.id === id);
}

/** The `${input:…}` ids a value refers to. */
function referencesIn(value: string): string[] {
	return [...value.matchAll(/\$\{input:([\w.-]+)\}/g)].map(one => one[1]);
}

/**
 * The config to write, given which values were filled in.
 *
 * An optional value left empty takes the header or variable that refers to it out with it: left
 * in, the editor would stop on the first start to ask for a value the reader already chose not to
 * give, and a header of `Bearer ` with nothing after it is a 401 from every server here.
 */
export function installableOf(entry: McpCatalogEntry, filled: ReadonlySet<string>): McpInstallable {
	const dropped = new Set(entry.inputs.filter(one => one.optional && !filled.has(one.id)).map(one => one.id));
	const keep = (record: Readonly<Record<string, string>> | undefined) => {
		if (!record) {
			return undefined;
		}
		const kept = Object.fromEntries(Object.entries(record).filter(([, value]) => !referencesIn(value).some(id => dropped.has(id))));
		return Object.keys(kept).length > 0 ? kept : undefined;
	};
	const config: McpCatalogConfig = entry.config.type === 'http'
		? withOptional({ type: 'http', url: entry.config.url }, 'headers', keep(entry.config.headers))
		: withOptional({ type: 'stdio', command: entry.config.command, args: [...entry.config.args] }, 'env', keep(entry.config.env));

	const used = new Set(referencesIn(JSON.stringify(config)));
	return {
		name: entry.id,
		config,
		inputs: entry.inputs.filter(one => used.has(one.id)).map(one => ({ id: one.id, type: 'promptString', description: one.label, password: true })),
	};
}

function withOptional<T extends object, K extends string>(base: T, key: K, value: Readonly<Record<string, string>> | undefined): T {
	return value ? { ...base, [key]: value } : base;
}

/**
 * The server this entry put in, where the editor lists one.
 *
 * By label, which for a server in `mcp.json` is its key there: the one thing this side can see
 * that the install chose. A server of the same name added by hand counts too, which is right -
 * adding a second one would only collide with it.
 */
export function installedServer(entry: McpCatalogEntry, servers: readonly McpServerView[]): McpServerView | undefined {
	const wanted = entry.id.toLowerCase();
	return servers.find(one => one.label.toLowerCase() === wanted);
}

/** The protocol's own mark, for a server the catalogue did not add: Nexus Browser, or one added by hand. */
export const PROTOCOL_MARK = 'modelcontextprotocol';

/** A listed server's logo: the catalogue's, where the server is one of its entries by name. */
export function markOfServer(server: Pick<McpServerView, 'label'>): string {
	const wanted = server.label.toLowerCase();
	return MCP_CATALOG.find(one => one.id === wanted)?.mark ?? PROTOCOL_MARK;
}

/**
 * The catalogue entry of a listed server that runs inside an app nothing is answering for: the app
 * is closed, or its server is switched off in it. Only a refusal at the entry's own address counts,
 * so a server the reader pointed somewhere else, or one that failed in some other way, keeps its error.
 */
export function closedApp(server: Pick<McpServerView, 'label' | 'state' | 'error'>): McpCatalogEntry | undefined {
	if (server.state !== 'error' || !server.error.includes('ECONNREFUSED')) {
		return undefined;
	}
	const wanted = server.label.toLowerCase();
	const entry = MCP_CATALOG.find(one => one.id === wanted);
	if (!entry?.app || entry.config.type !== 'http') {
		return undefined;
	}
	return server.error.includes(new URL(entry.config.url).host) ? entry : undefined;
}

/** What the card says will run, so the reader sees it before agreeing to it. */
export function launchOf(entry: McpCatalogEntry): string {
	return entry.config.type === 'http' ? entry.config.url : [entry.config.command, ...entry.config.args].join(' ');
}

/** The command a runtime is found by, or none for a server that needs nothing local. */
export function commandFor(runtime: McpCatalogRuntime): string | undefined {
	switch (runtime) {
		case 'node': return 'npx';
		case 'uv': return 'uvx';
		default: return undefined;
	}
}

/**
 * Whether a command is on the PATH, read the way a spawn would find it.
 *
 * Windows looks for each of `PATHEXT` after the bare name - `npx` is `npx.cmd` there, and a check
 * for the bare name finds nothing on a machine where `npx` runs fine.
 */
export function onPath(command: string, env: { readonly PATH?: string; readonly Path?: string; readonly PATHEXT?: string }, platform: string, exists: (file: string) => boolean): boolean {
	const windows = platform === 'win32';
	const separator = windows ? ';' : ':';
	const join = (dir: string) => `${dir.replace(/[\\/]+$/, '')}${windows ? '\\' : '/'}${command}`;
	const endings = windows ? ['', ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map(one => one.toLowerCase())] : [''];
	const dirs = (env.PATH ?? env.Path ?? '').split(separator).filter(Boolean);
	return dirs.some(dir => endings.some(ending => exists(join(dir) + ending)));
}
