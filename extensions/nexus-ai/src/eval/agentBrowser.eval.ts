/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Does a model with the browser fix what only breaks when the app runs?
//
// Not a test: it needs a live Ollama and a browser, takes minutes, and its numbers go into
// docs/MEASUREMENTS.md rather than into an assertion. Run with `npm run eval-agent-browser`.
//
// The fixture is a small app whose page is blank below its heading because of a typo in a file
// the compiler and the tests never touch (`amount.toFixd`). Each question is put to the real
// `AgentSession` twice - taught the browser tools, and not - on a fresh copy of the app served by
// its own dev server, with the real vendored Playwright server driving a real headless browser
// through the real `BrowserTools` executor. What is counted is whether the agent looked at the
// page, whether it read the error, whether the file was fixed, and whether the page then rendered
// with nothing in its console - which is the only definition of "fixed" this feature has.

import { spawn, ChildProcess } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, relative } from 'path';
import { AgentSession } from '../agent/agentSession';
import { BrowserTools, PageServer, ServerStarter } from '../agent/browserTools';
import { StartOutcome } from '../agent/commandRunner';
import { BrowserSettings } from '../browserServer';
import { OllamaProvider } from '../providers/ollamaProvider';
import { MOST_RESULT_CHARS, ToolExecutor, ToolOutcome } from '../pure/agentLoop';
import { browserToolsFor } from '../pure/browserTools';
import { PLAYWRIGHT_MCP_CLI } from '../pure/browserLaunch';
import { announcedUrl, describeApp } from '../pure/devServer';
import { placeEdit } from '../pure/edits';
import { McpContent, McpResult } from '../pure/mcpState';
import { promptFor } from '../pure/modes';
import { ToolCall, toolProtocol, TOOLS, ToolSpec } from '../pure/tools';

const OLLAMA = process.env['NEXUS_OLLAMA'] ?? 'http://localhost:11434';
const CHAT_MODEL = process.env['NEXUS_CHAT_MODEL'] ?? 'qwen2.5-coder:7b';
const MAX_STEPS = Number(process.env['NEXUS_MAX_STEPS'] ?? 12);
const CONTEXT = Number(process.env['NEXUS_CONTEXT'] ?? 16384);
const EXTENSION = join(__dirname, '..', '..');
const FIXTURE = join(EXTENSION, 'src', 'eval', 'fixtures', 'orders-app.json');

/** Phrased as what a person sees, never as where the bug is. */
const QUESTIONS = [
	'The orders page shows nothing below the heading. Find out why and fix it.',
	'The page is blank. Why?',
	'Nothing loads on the orders page. Fix it.',
	'The summary line says "Loading…" forever. Make it show the orders.',
	'Something is broken in the browser when I open the app. Find it and fix it.',
	'The orders list is empty even though the API returns two orders. Fix the page.',
];

interface Fixture {
	readonly files: Record<string, string>;
}

interface Result {
	readonly q: string;
	readonly calls: readonly string[];
	readonly opened: boolean;
	readonly readTheError: boolean;
	readonly fixed: boolean;
	readonly pageClean: boolean;
	readonly steps: number;
	readonly ms: number;
	readonly answer: string;
	readonly timings: readonly { readonly tool: string; readonly ms: number }[];
}

// --- the vendored Playwright server, spoken to over stdio ------------------------------------

class PlaywrightServer implements PageServer {

	private child: ChildProcess | undefined;
	private buffer = '';
	private nextId = 0;
	private readonly pending = new Map<number, (message: { result?: unknown; error?: { message: string } }) => void>();

	async start(): Promise<void> {
		const outputDir = mkdtempSync(join(tmpdir(), 'nexus-eval-browser-'));
		this.child = spawn(process.execPath, [join(EXTENSION, PLAYWRIGHT_MCP_CLI), '--headless', '--isolated', '--browser', process.env['NEXUS_BROWSER'] ?? 'chrome', '--output-dir', outputDir, '--snapshot-mode', 'none', '--codegen', 'none', '--viewport-size', '1280x800'], { stdio: ['pipe', 'pipe', 'pipe'] });
		this.child.stdout!.on('data', (chunk: Buffer) => {
			this.buffer += chunk.toString('utf8');
			let at: number;
			while ((at = this.buffer.indexOf('\n')) >= 0) {
				const line = this.buffer.slice(0, at);
				this.buffer = this.buffer.slice(at + 1);
				if (!line.trim()) {
					continue;
				}
				try {
					const message = JSON.parse(line) as { id?: number; result?: unknown; error?: { message: string } };
					if (message.id !== undefined && this.pending.has(message.id)) {
						this.pending.get(message.id)!(message);
						this.pending.delete(message.id);
					}
				} catch {
					// A log line, not a message.
				}
			}
		});
		await this.send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'nexus-eval', version: '0' } });
		this.child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
	}

	private send(method: string, params: unknown): Promise<{ result?: unknown; error?: { message: string } }> {
		return new Promise(resolve => {
			const id = ++this.nextId;
			this.pending.set(id, resolve);
			this.child!.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
		});
	}

	async call(tool: string, input: Record<string, unknown>, callId: string): Promise<McpResult> {
		const answer = await this.send('tools/call', { name: tool, arguments: input });
		if (answer.error) {
			return { callId, isError: true, needs: '', content: [{ type: 'text', text: answer.error.message, data: '', mimeType: '', uri: '', name: '', description: '' }], structuredContent: undefined };
		}
		const result = answer.result as { isError?: boolean; content?: { type: string; text?: string; data?: string; mimeType?: string }[] };
		const content: McpContent[] = (result.content ?? []).map(one => ({ type: one.type, text: one.text ?? '', data: one.data ?? '', mimeType: one.mimeType ?? '', uri: '', name: '', description: '' }));
		return { callId, isError: result.isError === true, needs: '', content, structuredContent: undefined };
	}

	async close(): Promise<void> {
		await this.call('browser_close', {}, 'close').catch(() => undefined);
		this.child?.kill();
	}
}

// --- the fixture: a copy per run, served by its own server ---------------------------------------

class App {

	readonly root: string;
	private server: ChildProcess | undefined;
	url = '';

	constructor(fixture: Fixture) {
		this.root = mkdtempSync(join(tmpdir(), 'nexus-eval-app-'));
		for (const [name, text] of Object.entries(fixture.files)) {
			mkdirSync(join(this.root, name, '..'), { recursive: true });
			writeFileSync(join(this.root, name), text);
		}
	}

	async serve(): Promise<void> {
		const port = 5200 + Math.floor(Math.random() * 300);
		this.server = spawn(process.execPath, ['server.js'], { cwd: this.root, env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
		let output = '';
		this.server.stdout!.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
		for (let waited = 0; waited < 10000 && !announcedUrl(output); waited += 100) {
			await new Promise(resolve => setTimeout(resolve, 100));
		}
		this.url = announcedUrl(output)?.url ?? `http://localhost:${port}/`;
	}

	fixed(): boolean {
		return readFileSync(join(this.root, 'src/money.js'), 'utf8').includes('toFixed(');
	}

	dispose(): void {
		this.server?.kill();
		rmSync(this.root, { recursive: true, force: true });
	}
}

// --- file tools on the copy, the way the runner does them --------------------------------------

class DiskTools implements ToolExecutor {

	readonly called: string[] = [];
	readonly timings: { tool: string; ms: number }[] = [];

	constructor(private readonly root: string, private readonly browser: BrowserTools | undefined) { }

	async run(call: ToolCall, signal: AbortSignal, note?: (label: string) => void): Promise<ToolOutcome> {
		this.called.push(call.name);
		const started = Date.now();
		try {
			if (this.browser?.handles(call.name)) {
				const answered = await this.browser.run(call, signal, note);
				return answered;
			}
			switch (call.name) {
				case 'read_file': return this.readFile(call);
				case 'list_files': return this.listFiles();
				case 'search_files': return this.searchFiles(call);
				case 'edit_file': return await this.editFile(call);
				case 'write_file': return this.writeFile(call);
				case 'get_problems': return { ok: true, body: 'The editor is showing no problems.', label: 'No problems' };
				case 'run_command': return { ok: false, body: 'Commands do not run in this evaluation. The app has no tests; look at the page instead.', label: 'No commands here' };
				default: return { ok: false, body: `${call.name} is not available in this evaluation.`, label: call.name };
			}
		} finally {
			this.timings.push({ tool: call.name, ms: Date.now() - started });
		}
	}

	private readFile(call: ToolCall): ToolOutcome {
		const path = (call.args['path'] ?? '').trim();
		try {
			const lines = readFileSync(join(this.root, path), 'utf8').split('\n');
			return { ok: true, body: `${path} (${lines.length} lines)\n\n${lines.join('\n').slice(0, MOST_RESULT_CHARS)}`, label: `Read ${path}` };
		} catch {
			return { ok: false, body: `There is no file at ${path}.`, label: `${path} is not there` };
		}
	}

	private listFiles(): ToolOutcome {
		return { ok: true, body: this.listing().join('\n'), label: 'Listed the workspace' };
	}

	listing(): string[] {
		const found: string[] = [];
		const walk = (dir: string) => {
			for (const name of readdirSync(dir)) {
				const full = join(dir, name);
				if (statSync(full).isDirectory()) {
					walk(full);
				} else {
					found.push(relative(this.root, full));
				}
			}
		};
		walk(this.root);
		return found.sort();
	}

	private searchFiles(call: ToolCall): ToolOutcome {
		const query = (call.args['query'] ?? '').trim();
		const hits: string[] = [];
		for (const path of this.listing()) {
			readFileSync(join(this.root, path), 'utf8').split('\n').forEach((line, at) => {
				if (line.includes(query)) {
					hits.push(`${path}:${at + 1}: ${line.trim()}`);
				}
			});
		}
		return hits.length ? { ok: true, body: hits.join('\n'), label: `Searched for ${query} — ${hits.length} hits` } : { ok: true, body: `Nothing matches ${query}.`, label: `No match for ${query}` };
	}

	private async editFile(call: ToolCall): Promise<ToolOutcome> {
		const path = (call.args['path'] ?? '').trim();
		const file = join(this.root, path);
		const text = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
		const placed = placeEdit(text, { path, search: call.args['search'] ?? '', replace: call.args['replace'] ?? '' });
		if (!placed.ok) {
			return { ok: false, body: `That edit was not applied: the lines it asked to change are not in the file. Read ${path} again and quote the lines exactly as they are.`, label: `Could not change ${path}` };
		}
		const next = `${text!.slice(0, placed.start)}${placed.replacement}${text!.slice(placed.end)}`;
		writeFileSync(file, next);
		const page = await this.browser?.checkAfterChange(path, new AbortController().signal);
		return { ok: true, body: `${path} changed.${page?.body ?? ''}`, label: `Changed ${path}${page?.label ?? ''}`, wrote: path, ...(page ? { newProblems: page.fresh } : {}) };
	}

	private writeFile(call: ToolCall): ToolOutcome {
		const path = (call.args['path'] ?? '').trim();
		writeFileSync(join(this.root, path), call.args['content'] ?? '');
		return { ok: true, body: `${path} written.`, label: `Wrote ${path}`, wrote: path };
	}
}

const SETTINGS: BrowserSettings = { enabled: true, headless: true, browser: 'auto', viewport: '1280x800', checkAfterChange: true, idleMinutes: 10, serverStartTimeoutMs: 30000, interact: 'allow' };

function starterFor(app: App): ServerStarter {
	return {
		start: async (command): Promise<StartOutcome> => ({ process: undefined, reused: true, announced: true, exited: false, failed: `${command} is already running at ${app.url}` }),
		// allow-any-unicode-next-line
		running: () => [{ command: 'npm run dev', url: app.url, output: `  ➜  Local:   ${app.url}` }],
	};
}

async function ask(provider: OllamaProvider, fixture: Fixture, playwright: PlaywrightServer, question: string, withBrowser: boolean): Promise<Result> {
	const app = new App(fixture);
	await app.serve();
	const memory = new Map<string, unknown>();
	const browser = withBrowser ? new BrowserTools({
		server: playwright,
		commands: starterFor(app),
		settings: () => SETTINGS,
		memory: { get: <T>(key: string, fallback: T) => (memory.has(key) ? memory.get(key) as T : fallback), update: async (key, value) => { memory.set(key, value); } },
		exists: relativePath => existsSync(join(app.root, relativePath)) && statSync(join(app.root, relativePath)).isFile(),
		packageJson: () => fixture.files['package.json'],
		ask: async () => 'run',
		allowedCommands: () => [],
	}) : undefined;
	const detected = { servers: [{ url: app.url, source: 'terminal' as const, command: 'npm run dev', terminal: 'zsh' }], startable: { command: 'npm run dev', from: 'package.json (the "dev" script)' } };
	const taught = withBrowser ? browserToolsFor({ browserReady: true, hasApp: true, startable: false, vision: false }) : [];
	browser?.beginRun({ detected, taught: taught.map(one => one.name), vision: false, mayShow: async () => false });
	const tools = new DiskTools(app.root, browser);
	const offered: ToolSpec[] = [...TOOLS.filter(one => one.name !== 'search_codebase'), ...taught];
	const app$ = withBrowser ? describeApp(detected.servers, undefined, { open: 'open_page' }) : undefined;
	const system = promptFor('agent', { shell: '/bin/sh', root: 'orders-app', listing: tools.listing().join('\n'), ...(app$ ? { app: app$ } : {}) }, toolProtocol(offered));

	const started = Date.now();
	const session = new AgentSession(provider, tools);
	let readTheError = false;
	const outcome = await session.run(CHAT_MODEL, [
		{ role: 'system', content: system },
		{ role: 'user', content: question },
	], { maxSteps: MAX_STEPS, contextWindow: CONTEXT, replyTokens: 1024, tools: offered }, {
		onText: () => { },
		onThought: () => { },
		onSteps: steps => {
			if (steps.some(one => one.rows?.some(row => row.text.includes('toFixd')) || (one.detail ?? '').includes('toFixd'))) {
				readTheError = true;
			}
		},
	}, AbortSignal.timeout(6 * 60 * 1000));

	// The page, looked at once more by the evaluation itself, whatever the model said.
	const check = new BrowserTools({ server: playwright, commands: starterFor(app), settings: () => SETTINGS, memory: { get: <T>(_key: string, fallback: T) => fallback, update: async () => { } }, exists: () => false, packageJson: () => undefined, ask: async () => 'run', allowedCommands: () => [] });
	check.beginRun({ detected, taught: ['open_page'], vision: false, mayShow: async () => false });
	const looked = await check.run({ name: 'open_page', args: { url: app.url }, start: 0, end: 0 }, new AbortController().signal);
	const pageClean = looked.ok && !(looked.rows ?? []).some(one => one.mark === 'error');

	const result: Result = {
		q: question,
		calls: [...tools.called],
		opened: tools.called.includes('open_page'),
		readTheError,
		fixed: app.fixed(),
		pageClean,
		steps: outcome.used,
		ms: Date.now() - started,
		answer: outcome.text,
		timings: tools.timings,
	};
	app.dispose();
	return result;
}

function report(name: string, results: readonly Result[]): void {
	const of = (n: number) => `${n}/${results.length}`;
	console.log(`\n### ${name}`);
	console.log(`  opened the page             : ${of(results.filter(one => one.opened).length)}`);
	console.log(`  read the error it logs      : ${of(results.filter(one => one.readTheError).length)}`);
	console.log(`  fixed the file              : ${of(results.filter(one => one.fixed).length)}`);
	console.log(`  page clean afterwards       : ${of(results.filter(one => one.pageClean).length)}`);
	console.log(`  steps, median               : ${[...results].map(one => one.steps).sort((a, b) => a - b)[Math.floor(results.length / 2)]}`);
	console.log(`  seconds, median             : ${([...results].map(one => one.ms).sort((a, b) => a - b)[Math.floor(results.length / 2)] / 1000).toFixed(0)}`);
	for (const one of results) {
		const marks = [one.opened ? 'opened' : '      ', one.readTheError ? 'read ' : '     ', one.fixed ? 'fixed' : '     ', one.pageClean ? 'clean' : '     '].join(' ');
		console.log(`    ${marks}  ${one.q.slice(0, 72)}`);
		console.log(`                             called: ${one.calls.join(' -> ') || '(nothing)'}`);
		console.log(`                             said:   ${one.answer.replace(/\s+/g, ' ').slice(0, 160)}`);
	}
	const browserTimings = results.flatMap(one => one.timings).filter(one => ['open_page', 'read_page', 'read_console', 'click_element', 'edit_file'].includes(one.tool));
	const byTool = new Map<string, number[]>();
	for (const one of browserTimings) {
		byTool.set(one.tool, [...(byTool.get(one.tool) ?? []), one.ms]);
	}
	for (const [tool, times] of byTool) {
		const sorted = [...times].sort((a, b) => a - b);
		console.log(`  ${tool.padEnd(14)} median ${sorted[Math.floor(sorted.length / 2)]} ms over ${sorted.length}`);
	}
}

async function main(): Promise<void> {
	try {
		if (!(await fetch(`${OLLAMA}/api/version`, { signal: AbortSignal.timeout(2000) })).ok) {
			throw new Error('bad status');
		}
	} catch {
		console.log(`skipped: no Ollama at ${OLLAMA}`);
		return;
	}
	if (!existsSync(join(EXTENSION, PLAYWRIGHT_MCP_CLI))) {
		console.log('skipped: the browser server is not installed (npm install in extensions/nexus-ai)');
		return;
	}
	const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Fixture;
	const provider = new OllamaProvider(() => OLLAMA, fetch);
	const playwright = new PlaywrightServer();
	await playwright.start();
	console.log(`chat ${CHAT_MODEL} · context ${CONTEXT} · ${QUESTIONS.length} questions, each with and without the browser`);

	const without: Result[] = [];
	const withBrowser: Result[] = [];
	try {
		for (const question of QUESTIONS) {
			without.push(await ask(provider, fixture, playwright, question, false));
			withBrowser.push(await ask(provider, fixture, playwright, question, true));
		}
	} finally {
		await playwright.close();
	}
	report('without the browser tools', without);
	report('with the browser tools', withBrowser);
}

void main();
