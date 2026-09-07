/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Doing what the agent asked of the browser, and saying what the page did.
//
// The shape is `toolRunner.ts`'s: every tool answers in both directions at once, a body the model
// reads and a label the trail shows, and never with nothing. What is different is that a third
// reader is added. A headless browser is invisible, so every step that can change the page ends
// with a picture for the *reader* - not for the model, which mostly cannot see and is told in
// words - drawn on the trail row, so the run reads as a strip of what happened to the page rather
// than as "Clicked Save" after the fact.
//
// Three things here were decided against the grain of what the server offers, each for a reason
// measured on this machine. The server's own answer to a navigation names files under its output
// folder and no error text; `open_page` reads the console itself and answers with the errors in
// its first sentence, mapped to workspace files, so the common case - "the page is blank" - is one
// step. A console read waits until the page has been quiet for a moment, because an error thrown
// fifty milliseconds after load was not there when asked immediately and was there 400 ms later.
// And the check after a change *reloads* rather than trusting hot module replacement: the console
// keeps everything since the last navigation, so without a reload an error the change fixed would
// still be in the list and reported as still there - the false clean bill of health the whole
// check exists to end, in reverse.

import type { BrowserSettings } from '../browserServer';
import type { StartOutcome } from './commandRunner';
import type { Detected } from '../devServers';
import { MOST_RESULT_CHARS, ToolOutcome, trimResult, framedPage } from '../pure/agentLoop';
import { ConsoleEntry, countConsole, isErrorEntry, newSince, pageSummary, parseConsole } from '../pure/browserConsole';
import { affectsPage, describeCheck, describeConsoleRead, describeOpened, describeRows, describeSnapshot, describeStaleRef, elementsIn, entriesAt, figureAlt, isNoise, labelFor, levelFrom, noTabIn, pageSaid, pathOf, resolveTarget, serverDown, snapshotIn, SnapshotElement, staleRefIn, unreachableIn } from '../pure/browserWords';
import { browserTool, judgeBrowserCall, stillLocal } from '../pure/browserTools';
import { judgeStart } from '../pure/commandSafety';
import { originOf, withScheme } from '../pure/devServer';
import { ChatImage, mediaTypeOf } from '../pure/images';
import { McpContent, McpResult } from '../pure/mcpState';
import { StepRow } from '../pure/reasoning';
import { ToolCall } from '../pure/tools';
import { Approval } from './toolRunner';

/** How long the page gets to go quiet before its console is read. The problem watcher's numbers. */
const QUIET_MS = 300;
const QUIET_CAP_MS = 1500;
const TICK_MS = 100;

/** Agreements the reader gave with "Always", per workspace. Never in settings. */
const ALLOWED_ORIGINS = 'nexusAi.browser.allowedOrigins';
const INTERACT_ALLOWED = 'nexusAi.browser.interactAllowed';

let counter = 0;

/** The browser server, as much of it as this needs: one call by the tool's own name. */
export interface PageServer {
	call(tool: string, input: Record<string, unknown>, callId: string, signal?: AbortSignal): Promise<McpResult>;
	/** Told when the server has stopped - after sitting idle, or by the reader's hand - so a page it held is not believed in. */
	onDidStop?(listener: () => void): { dispose(): void };
}

/** What starts a server and keeps it running, as much of it as this needs. */
export interface ServerStarter {
	start(command: string, waitMs: number, mostChars: number, signal?: AbortSignal): Promise<StartOutcome>;
	running(): readonly { readonly command: string; readonly url: string | undefined; readonly output: string }[];
}

/** Where an agreement is remembered, per workspace. `vscode.Memento`'s shape, and nothing of its own. */
export interface Memory {
	get<T>(key: string, fallback: T): T;
	update(key: string, value: unknown): Thenable<void>;
}

/**
 * What the executor needs from the panel, given rather than reached for.
 *
 * Structural rather than the classes, and no `vscode` import in this file at all: that is what
 * lets the eval in `src/eval` drive this executor against a real Playwright server and a real
 * model from plain Node, which is where the numbers in `docs/MEASUREMENTS.md` come from.
 */
export interface BrowserToolsDeps {
	readonly server: PageServer;
	readonly commands: ServerStarter;
	readonly settings: () => BrowserSettings;
	readonly memory: Memory;
	/** Whether a workspace-relative path is a file, for mapping a console location to a source. */
	readonly exists: (relative: string) => boolean;
	/** The project's package.json, for judging what a script really runs. */
	readonly packageJson: () => string | undefined;
	/** The modal. `what` completes "Nexus Agent wants to …". */
	readonly ask: (what: string, because: string, offerAlways: boolean) => Promise<Approval>;
	/** The allow list for commands, as `run_command` has it. */
	readonly allowedCommands: () => readonly string[];
}

/** What one run knows: the servers found before the question, and whether the model can see. */
export interface RunFacts {
	readonly detected: Detected;
	/** The browser tools the model was taught this run, by name. A route to one it was not taught is a route to nowhere. */
	readonly taught: readonly string[];
	/** Whether pictures go to the model at all: it can see, and pictures may leave the composer. */
	readonly vision: boolean;
	/**
	 * Asked once per conversation before a picture goes to a service off this machine. Answers
	 * whether it may; the answer is remembered by the caller.
	 */
	readonly mayShow: () => Promise<boolean>;
}

/** What a change did to the page, in the three places a change is spoken about. */
export interface PageCaused {
	readonly body: string;
	readonly label: string;
	readonly detail: string;
	readonly rows: readonly StepRow[];
	readonly figure?: ChatImage;
	readonly figureAlt: string;
	/** Errors the page logs now that it did not before, counted like the editor's. */
	readonly fresh: number;
}

export class BrowserTools {

	private facts: RunFacts | undefined;
	private currentUrl: string | undefined;
	private elements: SnapshotElement[] = [];
	private baseline: readonly ConsoleEntry[] = [];
	private known: string[] = [];
	private taught: ReadonlySet<string> = new Set();

	constructor(private readonly deps: BrowserToolsDeps) {
		// The page went with the server that held it. Left believed in, the next read_console
		// restarted a fresh server with no tab in it, took its "No open tabs" for an empty console
		// and told the model the page logs no errors - the false clean bill of health.
		deps.server.onDidStop?.(() => this.forgetPage());
	}

	/** Called before each run with what detection found, so the default page and the origins are this question's. */
	beginRun(facts: RunFacts): void {
		this.facts = facts;
		this.taught = new Set(facts.taught);
		this.known = [
			...facts.detected.servers.map(one => originOf(one.url)).filter((one): one is string => !!one),
			...this.deps.memory.get<string[]>(ALLOWED_ORIGINS, []),
		];
	}

	/** Where the agent's browser is, for the pill and the after-change check. */
	get pageUrl(): string | undefined {
		return this.currentUrl;
	}

	handles(name: string): boolean {
		return browserTool(name) !== undefined;
	}

	/** Whether the model was taught this tool in the run under way. */
	offers(name: string): boolean {
		return this.taught.has(name);
	}

	/**
	 * Whether a change to `path` would be checked in the page - which is what decides whether the
	 * file is saved to disk first. Nothing is saved for a check that is not going to happen: an
	 * edit lands unsaved so that one Ctrl+Z takes it back, and the rule that the agent's buffers
	 * reach the disk only when something is about to read them from there is the same rule as for
	 * a command.
	 */
	wouldCheck(path: string): boolean {
		const url = this.currentUrl;
		return !!url && this.deps.settings().checkAfterChange && affectsPage(path) && stillLocal(url, this.known);
	}

	/** Forgets every Always the reader gave this workspace: the origins off this machine, and clicking. */
	async forget(): Promise<void> {
		await this.deps.memory.update(ALLOWED_ORIGINS, undefined);
		await this.deps.memory.update(INTERACT_ALLOWED, undefined);
		this.known = (this.facts?.detected.servers ?? []).map(one => originOf(one.url)).filter((one): one is string => !!one);
	}

	async run(call: ToolCall, signal: AbortSignal, note?: (label: string) => void): Promise<ToolOutcome> {
		const spec = browserTool(call.name);
		if (!spec) {
			return { ok: false, body: `There is no tool called ${call.name}.`, label: `${call.name} is not a tool` };
		}
		try {
			switch (spec.name) {
				case 'open_page': return await this.openPage(call, signal, note);
				case 'read_page': return await this.readPage(signal);
				case 'read_console': return await this.readConsole(call, signal);
				case 'take_screenshot': return await this.takeScreenshot(signal);
				case 'click_element': return await this.act('click_element', call, signal, note);
				case 'type_text': return await this.act('type_text', call, signal, note);
				case 'start_server': return await this.startServer(call, signal, note);
			}
		} catch (error) {
			if (error instanceof ConsoleUnreadable) {
				return this.consoleUnreadable(error);
			}
			throw error;
		}
	}

	/** The one failure that must never read as "no errors": the console could not be read at all. */
	private consoleUnreadable(error: ConsoleUnreadable): ToolOutcome {
		if (error.stopped) {
			return STOPPED;
		}
		const gone = this.currentUrl === undefined;
		return {
			ok: false,
			body: `The browser could not read the console: ${error.reason}. ${gone ? 'It has no page open any more; open_page opens the page again.' : 'Nothing is known about what the page logs; open_page again, then read_console.'}`,
			label: 'Could not read the console',
			detail: error.reason,
		};
	}

	/** The page is gone with the server that held it, or with the tab: nothing here may go on believing in it. */
	private forgetPage(): void {
		this.currentUrl = undefined;
		this.elements = [];
		this.baseline = [];
	}

	// --- opening -------------------------------------------------------------------------------

	private async openPage(call: ToolCall, signal: AbortSignal, note?: (label: string) => void): Promise<ToolOutcome> {
		const asked = withScheme(call.args['url'] ?? '');
		const servers = this.facts?.detected.servers ?? [];
		const running = this.deps.commands.running().find(one => one.url);
		const url = asked || running?.url || servers[0]?.url;
		if (!url) {
			const startable = this.facts?.detected.startable;
			return {
				ok: false,
				body: startable
					? `No dev server is running and no url was given. Start one with start_server (\`${startable.command}\`), then open_page.`
					: 'No dev server is running and no url was given. Give open_page the address of the page, or start the app first with start_server.',
				label: 'Nothing to open',
			};
		}
		const judged = judgeBrowserCall({ name: 'open_page', args: { url }, knownOrigins: this.known, currentUrl: this.currentUrl });
		if (judged.verdict === 'refuse') {
			return { ok: false, body: `${url} was not opened: ${judged.because}.`, label: `Refused to open ${url}` };
		}
		if (judged.verdict === 'ask') {
			note?.(`Waiting for you to allow the browser to open ${url}`);
			const answer = await this.deps.ask(`open ${url} in its own browser`, judged.because, true);
			if (answer === 'skip') {
				return { ok: false, declined: true, body: `The person said no to opening ${url}, so it was not opened.`, label: `Did not open ${url}`, detail: 'you said no' };
			}
			if (answer === 'always') {
				await this.allowOrigin(url);
			}
		}

		const result = await this.call('browser_navigate', { url }, signal);
		const said = textOf(result);
		if (result.isError) {
			const reason = unreachableIn(said);
			if (reason && serverDown(reason)) {
				this.currentUrl = undefined;
				const startable = this.facts?.detected.startable;
				return {
					ok: false,
					body: `Nothing is answering at ${url} (${reason}). The dev server may not be running${startable ? `: start_server with \`${startable.command}\` starts it` : ''}.`,
					label: `Nothing is answering at ${hostOf(url)}`,
					detail: said,
				};
			}
			if (reason) {
				// Something answered and the browser would not take it. Not "start the server":
				// told that about a certificate, the model started a second one on the same port.
				this.currentUrl = undefined;
				return {
					ok: false,
					body: `The browser could not load ${url}: ${reason}. Something is answering there, so starting another server would not help; what the server's own terminal printed may say what is wrong.`,
					label: `Could not load ${pathOf(url)}`,
					detail: said,
				};
			}
			return this.failed(said, `Could not open ${pathOf(url)}`);
		}

		const landed = pageSummary(said);
		this.currentUrl = landed.url ?? url;
		this.elements = [];
		await this.quiet(signal);
		if (signal.aborted) {
			return STOPPED;
		}
		const entries = await this.entries(signal);
		this.baseline = entries;
		const { shown, others } = entriesAt(entries.filter(one => !isNoise(one)), 'warning');
		// A glance at the tree, so a page with nothing wrong is described rather than only cleared -
		// and so a click by label can follow without a read_page in between.
		const tree = await this.tree(signal);
		const figure = await this.figure(signal);
		const worth = shown;
		const count = worth.length ? countConsole(worth) : 'no errors';
		const left = this.leftTheApp();
		return {
			ok: true,
			body: `${describeOpened({ url: this.currentUrl, ...(landed.title ? { title: landed.title } : {}), entries: shown, others, ...(tree ? { snapshot: tree } : {}) }, this.deps.exists)}${left}`,
			label: labelFor('opened', this.currentUrl, count),
			detail: describeRowsDetail(worth),
			rows: rowsOf(worth),
			...(figure ? { figure, figureAlt: figureAlt(this.currentUrl, 'as opened') } : {}),
		};
	}

	/** The page's tree, for a glance and for the refs a click by label resolves against. Empty where it cannot be read. */
	private async tree(signal: AbortSignal): Promise<string> {
		const result = await this.call('browser_snapshot', {}, signal);
		if (result.isError) {
			return '';
		}
		const tree = snapshotIn(textOf(result));
		this.elements = elementsIn(tree);
		return tree;
	}

	// --- reading -------------------------------------------------------------------------------

	private async readPage(signal: AbortSignal): Promise<ToolOutcome> {
		const url = this.currentUrl;
		if (!url) {
			return this.noPage('read');
		}
		const result = await this.call('browser_snapshot', {}, signal);
		const said = textOf(result);
		if (result.isError) {
			return this.failed(said, `Could not read ${pathOf(url)}`);
		}
		const tree = snapshotIn(said);
		this.elements = elementsIn(tree);
		return {
			ok: true,
			body: framedPage(`what the page at ${url} shows`, describeSnapshot(url, tree)),
			label: labelFor('read', url),
			detail: tree || '(nothing on the page)',
		};
	}

	private async readConsole(call: ToolCall, signal: AbortSignal): Promise<ToolOutcome> {
		const url = this.currentUrl;
		if (!url) {
			return this.noPage('read the console of');
		}
		const level = levelFrom(call.args['level']);
		await this.quiet(signal);
		if (signal.aborted) {
			return STOPPED;
		}
		const entries = await this.entries(signal);
		this.baseline = entries;
		// The favicon's 404 is kept off the model's plate here as everywhere else, or open_page
		// says "no errors" and the read_console right after it says one.
		const { shown, others } = entriesAt(entries.filter(one => !isNoise(one)), level);
		return {
			ok: true,
			body: framedPage(`the console of ${url}`, describeConsoleRead(url, shown, level, others, this.deps.exists)),
			label: labelFor('console', url, shown.length ? countConsole(shown) : level === 'log' ? 'nothing' : 'no errors'),
			detail: describeRowsDetail(shown),
			rows: rowsOf(shown),
		};
	}

	private async takeScreenshot(signal: AbortSignal): Promise<ToolOutcome> {
		const url = this.currentUrl;
		if (!url) {
			return this.noPage('take a picture of');
		}
		const picture = await this.figure(signal);
		if (!picture) {
			return { ok: false, body: 'The browser did not return a picture. read_page describes what is on the page instead.', label: 'No screenshot came back' };
		}
		if (!this.facts?.vision) {
			return {
				ok: true,
				body: 'The picture was taken and shown to the reader. This model cannot read pictures; read_page describes what is on the page in words.',
				label: labelFor('screenshot', url, 'shown to you'),
				figure: picture,
				figureAlt: figureAlt(url, 'as photographed'),
			};
		}
		if (!(await this.facts.mayShow())) {
			return {
				ok: true,
				body: 'The picture was taken and shown to the reader, who chose not to send it to the service answering this conversation. read_page describes the page in words.',
				label: labelFor('screenshot', url, 'shown to you'),
				figure: picture,
				figureAlt: figureAlt(url, 'as photographed'),
			};
		}
		return {
			ok: true,
			body: `Here is the page at ${url} as a picture.`,
			label: labelFor('screenshot', url, 'shown to the model'),
			images: [picture],
			figure: picture,
			figureAlt: figureAlt(url, 'as photographed'),
		};
	}

	// --- acting --------------------------------------------------------------------------------

	private async act(name: 'click_element' | 'type_text', call: ToolCall, signal: AbortSignal, note?: (label: string) => void): Promise<ToolOutcome> {
		const url = this.currentUrl;
		if (!url) {
			return this.noPage(name === 'click_element' ? 'click on' : 'type into');
		}
		const target = (call.args['target'] ?? '').trim();
		const resolved = resolveTarget(target, this.elements);
		if (resolved.kind !== 'ref') {
			return { ok: false, body: resolved.said, label: name === 'click_element' ? `Could not find "${target}" to click` : `Could not find "${target}" to type into` };
		}
		const what = name === 'click_element' ? `click ${describeElement(resolved.element, target)}` : `type into ${describeElement(resolved.element, target)}`;

		const judged = judgeBrowserCall({ name, args: call.args, knownOrigins: this.known, currentUrl: url });
		const mustAsk = judged.verdict === 'ask' || (this.deps.settings().interact === 'ask' && !this.deps.memory.get<boolean>(INTERACT_ALLOWED, false));
		if (mustAsk) {
			note?.(`Waiting for you to allow the browser to ${what}`);
			const because = judged.verdict === 'ask' ? judged.because : `on ${url}. A click is not undoable, so the first one in this project is asked about`;
			const answer = await this.deps.ask(`${what} on ${pathOf(url)}`, because, judged.verdict !== 'ask');
			if (answer === 'skip') {
				return { ok: false, declined: true, body: `The person said no to that, so nothing was ${name === 'click_element' ? 'clicked' : 'typed'}.`, label: `Did not ${what}`, detail: 'you said no' };
			}
			if (answer === 'always') {
				await this.deps.memory.update(INTERACT_ALLOWED, true);
			}
		}

		const input: Record<string, unknown> = { target: resolved.ref, element: resolved.element };
		if (name === 'type_text') {
			input['text'] = call.args['text'] ?? '';
			if ((call.args['submit'] ?? '').trim().toLowerCase() === 'true') {
				input['submit'] = true;
			}
		}
		const before = this.baseline;
		const result = await this.call(name === 'click_element' ? 'browser_click' : 'browser_type', input, signal);
		const said = textOf(result);
		if (result.isError) {
			const stale = staleRefIn(said);
			if (stale) {
				this.elements = [];
				return { ok: false, body: describeStaleRef(stale), label: `${target} is no longer on the page` };
			}
			return this.failed(said, `Could not ${what}`);
		}

		const landed = pageSummary(said);
		if (landed.url && landed.url !== this.currentUrl) {
			this.currentUrl = landed.url;
			this.elements = [];
		}
		await this.quiet(signal);
		if (signal.aborted) {
			return STOPPED;
		}
		const entries = await this.entries(signal);
		this.baseline = entries;
		const fresh = newSince(before, entries).filter(one => (isErrorEntry(one) || one.level === 'warning') && !isNoise(one));
		const figure = await this.figure(signal);
		const did = name === 'click_element' ? `Clicked ${describeElement(resolved.element, target)}` : `Typed into ${describeElement(resolved.element, target)}`;
		const moved = landed.url && landed.url !== url ? ` The page is now at ${this.currentUrl}.` : '';
		const logged = fresh.length
			? ` The page then logged ${countConsole(fresh)}:\n${pageSaid(describeRows(fresh, this.deps.exists))}`
			: ' The page logged nothing new after it.';
		return {
			ok: true,
			body: `${did}.${moved}${logged}${this.leftTheApp()}\nread_page shows what is on the page now.`,
			label: name === 'click_element' ? labelFor('clicked', undefined, nameOf(resolved.element, target)) : labelFor('typed', undefined, nameOf(resolved.element, target)),
			detail: fresh.length ? describeRowsDetail(fresh) : `${did}.${moved} Nothing new was logged.`,
			rows: rowsOf(fresh),
			...(figure ? { figure, figureAlt: figureAlt(this.currentUrl, name === 'click_element' ? 'after the click' : 'after typing') } : {}),
		};
	}

	// --- starting ------------------------------------------------------------------------------

	private async startServer(call: ToolCall, signal: AbortSignal, note?: (label: string) => void): Promise<ToolOutcome> {
		const command = (call.args['command'] ?? '').trim().replace(/\r?\n+/g, ' ');
		if (!command) {
			return { ok: false, body: 'There was no command to start.', label: 'Empty command' };
		}
		const judged = judgeStart(command, this.deps.packageJson(), this.deps.allowedCommands());
		if (judged.verdict === 'refuse') {
			return { ok: false, body: `That command was refused and did not run: ${judged.because}. Do not try it again.`, label: `Refused \`${command}\``, detail: judged.because };
		}
		if (judged.verdict === 'ask') {
			note?.(`Waiting for you to allow \`${command}\``);
			const answer = await this.deps.ask(`start \`${command}\` and keep it running`, judged.because, false);
			if (answer === 'skip') {
				return { ok: false, declined: true, body: `The person said no to \`${command}\`, so it was not started.`, label: `Did not start \`${command}\``, detail: 'you said no' };
			}
		}
		const settings = this.deps.settings();
		note?.(`Starting \`${command}\` — waiting for it to say where it serves`);
		const watching = setInterval(() => {
			const last = this.deps.commands.running().find(one => one.command === command)?.output.trim().split('\n').pop()?.trim();
			if (last) {
				note?.(`Starting \`${command}\` — ${last.length > 60 ? `${last.slice(0, 59)}…` : last}`);
			}
		}, 500);
		let outcome;
		try {
			outcome = await this.deps.commands.start(command, settings.serverStartTimeoutMs, MOST_RESULT_CHARS, signal);
		} finally {
			clearInterval(watching);
		}
		if (!outcome.process || outcome.failed) {
			return { ok: false, body: `\`${command}\` could not be started: ${outcome.failed ?? 'unknown reason'}.`, label: `Could not start \`${command}\`` };
		}
		const started = outcome.process;
		const printed = started.output.trim().length ? trimResult(started.output.trim(), Math.floor(MOST_RESULT_CHARS / 3)) : '(it has printed nothing yet)';
		if (outcome.reused) {
			return {
				ok: true,
				body: started.url
					? `\`${command}\` is already running from earlier and serves ${started.url}. open_page opens it.`
					: `\`${command}\` is already running from earlier but has not said where it serves. Its output so far:\n${printed}`,
				label: `\`${command}\` was already running${started.url ? ` — ${hostOf(started.url)}` : ''}`,
				detail: printed,
			};
		}
		if (outcome.exited) {
			// A command that finished with nothing wrong is a command that finished, not a server
			// that failed: reported as the latter, a build routed here was read as having broken.
			if (started.exitCode === 0) {
				return {
					ok: true,
					body: `\`${command}\` ran and finished (exit 0) without serving anything, so there is nothing to open from it. It printed:\n${printed}`,
					label: `Ran \`${command}\` — exited 0`,
					detail: printed,
				};
			}
			return {
				ok: false,
				body: `\`${command}\` exited ${started.exitCode ?? 'without a code'} before it said where it serves. It printed:\n${printed}`,
				label: `\`${command}\` exited ${started.exitCode ?? ''}`.trim(),
				detail: printed,
			};
		}
		if (started.url) {
			this.known = [...this.known, ...(originOf(started.url) ? [originOf(started.url)!] : [])];
			return {
				ok: true,
				body: `Started \`${command}\`. It serves ${started.url} and keeps running in the terminal "${started.terminalName}". open_page opens it.\nIt printed:\n${printed}`,
				label: `Started \`${command}\` — ${hostOf(started.url)}`,
				detail: printed,
			};
		}
		return {
			ok: true,
			body: `Started \`${command}\`. After ${Math.round(settings.serverStartTimeoutMs / 1000)} s it has not said where it serves; it keeps running in the terminal "${started.terminalName}". Its output so far:\n${printed}\nIf you know the address, open_page with a url opens it.`,
			label: `Started \`${command}\` — still starting`,
			detail: printed,
		};
	}

	// --- after a change ------------------------------------------------------------------------

	/**
	 * What the page says after a change to `path`, or nothing where there is no page to ask.
	 *
	 * Reloads, deliberately, and says so. The console keeps everything since the last navigation,
	 * so a page updated in place by its dev server would keep the error the change just fixed in
	 * the list, and "still logs" would be a lie in the direction that matters most. What a reload
	 * costs is the page's in-memory state; what it buys is an answer to the only question a fix
	 * has: is it gone. The route is kept - the reload is of the page the agent was on.
	 */
	async checkAfterChange(path: string, signal: AbortSignal): Promise<PageCaused | undefined> {
		const url = this.currentUrl;
		if (!url || !this.wouldCheck(path) || signal.aborted) {
			return undefined;
		}
		const before = this.baseline;
		const result = await this.call('browser_navigate', { url }, signal);
		if (result.isError || signal.aborted) {
			return undefined;
		}
		let after: readonly ConsoleEntry[];
		try {
			await this.quiet(signal);
			if (signal.aborted) {
				return undefined;
			}
			after = await this.entries(signal);
		} catch (error) {
			if (!(error instanceof ConsoleUnreadable)) {
				throw error;
			}
			// Said rather than skipped: a check that silently did not happen reads as a page with
			// nothing wrong, which is the one thing this check must never say by accident.
			return {
				body: `\n\nThe page at ${url} reloaded after that change, but the browser could not read its console: ${error.reason}. Nothing is known about what it logs now.`,
				label: ' — page: console unreadable',
				detail: error.reason,
				rows: [],
				figureAlt: figureAlt(url, 'after the change'),
				fresh: 0,
			};
		}
		this.baseline = after;
		this.elements = [];
		const tree = await this.tree(signal);
		const said = describeCheck({ url, before: before.filter(one => !isNoise(one)), after: after.filter(one => !isNoise(one)), ...(tree ? { snapshot: tree } : {}) }, this.deps.exists);
		const figure = await this.figure(signal);
		const shown = after.filter(one => isErrorEntry(one) && !isNoise(one));
		return {
			body: said.body,
			label: said.label,
			detail: said.detail,
			rows: rowsOf(shown),
			...(figure ? { figure } : {}),
			figureAlt: figureAlt(url, 'after the change'),
			fresh: said.fresh,
		};
	}

	// --- the server ----------------------------------------------------------------------------

	private call(tool: string, input: Record<string, unknown>, signal: AbortSignal): Promise<McpResult> {
		// A signal already aborted never fires its listener, so a call made after Stop went out
		// whole - measured, three of them, one of which reloaded the reader's page.
		if (signal.aborted) {
			return Promise.resolve(stoppedResult(`browser_${++counter}`));
		}
		return this.deps.server.call(tool, input, `browser_${++counter}`, signal);
	}

	/**
	 * Everything the page has logged since it was opened, at every level.
	 *
	 * A read that fails is thrown, never an empty list: an empty list is "the page logs nothing",
	 * and a server that could not be asked has said no such thing. The server's own "No open
	 * tabs" is a fresh server after the old one stopped, and the page is forgotten with it.
	 */
	private async entries(signal: AbortSignal): Promise<readonly ConsoleEntry[]> {
		const result = await this.call('browser_console_messages', { level: 'debug' }, signal);
		if (result.isError) {
			const said = textOf(result);
			if (noTabIn(said)) {
				this.forgetPage();
			}
			throw new ConsoleUnreadable(said.replace(/^###\s+Error\s*/i, '').trim() || 'the browser did not say why', signal.aborted);
		}
		return parseConsole(textOf(result)).entries;
	}

	/**
	 * Waits until the console has stopped growing for `QUIET_MS`, or `QUIET_CAP_MS` has passed.
	 *
	 * Measured: an error thrown 50 ms after load was absent from a read made immediately after the
	 * navigation and present 400 ms later. A model that writes open_page and then read_console
	 * would otherwise be answered from the earlier count.
	 */
	private async quiet(signal: AbortSignal): Promise<void> {
		const started = Date.now();
		let count = -1;
		let quietSince = Date.now();
		while (!signal.aborted && Date.now() - started < QUIET_CAP_MS) {
			const now = (await this.entries(signal)).length;
			if (now !== count) {
				count = now;
				quietSince = Date.now();
			} else if (Date.now() - quietSince >= QUIET_MS) {
				return;
			}
			await new Promise(resolve => setTimeout(resolve, TICK_MS));
		}
	}

	/** A picture of the page for the reader. JPEG: a screenshot of an app is mostly flat colour, and a fifth of the bytes. */
	private async figure(signal: AbortSignal): Promise<ChatImage | undefined> {
		const result = await this.call('browser_take_screenshot', { type: 'jpeg', scale: 'css' }, signal);
		if (result.isError) {
			return undefined;
		}
		const part = result.content.find(one => one.type === 'image' && one.data);
		if (!part) {
			return undefined;
		}
		// The type is read off the bytes, never off what the server said it sent.
		const sniffed = mediaTypeOf(Buffer.from(part.data, 'base64'));
		return sniffed ? { mediaType: sniffed, data: part.data } : undefined;
	}

	private async allowOrigin(url: string): Promise<void> {
		const origin = originOf(url) ?? safeOrigin(url);
		if (!origin) {
			return;
		}
		this.known = [...this.known, origin];
		const kept = this.deps.memory.get<string[]>(ALLOWED_ORIGINS, []);
		if (!kept.includes(origin)) {
			await this.deps.memory.update(ALLOWED_ORIGINS, [...kept, origin]);
		}
	}

	/** Said after any step that can move the page: a page that left the app takes the agent's hands off it. */
	private leftTheApp(): string {
		if (stillLocal(this.currentUrl, this.known)) {
			return '';
		}
		return `\nThe page went to ${this.currentUrl}, which is not your app. Clicking and typing there will be asked about; open_page with the app's address comes back.`;
	}

	private noPage(what: string): ToolOutcome {
		return { ok: false, body: `No page is open to ${what}. Call open_page first.`, label: 'No page is open' };
	}

	private failed(said: string, label: string): ToolOutcome {
		const reason = said.replace(/^###\s+Error\s*/i, '').trim() || 'the browser did not say why';
		if (noTabIn(said)) {
			this.forgetPage();
			return { ok: false, body: 'The browser has no page open any more: its server was stopped and started afresh. open_page opens the page again.', label: 'No page is open any more', detail: reason };
		}
		return { ok: false, body: `That did not work: ${reason}`, label, detail: reason };
	}
}

/** Thrown where the console could not be read, so that no caller can mistake the failure for an empty console. */
class ConsoleUnreadable extends Error {
	constructor(readonly reason: string, readonly stopped: boolean) {
		super(reason);
	}
}

const STOPPED: ToolOutcome = { ok: false, body: 'The run was stopped before this finished.', label: 'Stopped' };

function stoppedResult(callId: string): McpResult {
	return { callId, isError: true, needs: '', content: [{ type: 'text', text: 'the run was stopped', data: '', mimeType: '', uri: '', name: '', description: '' }], structuredContent: undefined };
}

function textOf(result: McpResult): string {
	return result.content.filter((one: McpContent) => one.type === 'text').map(one => one.text).join('\n');
}

function hostOf(url: string): string {
	try {
		const parsed = new URL(url);
		return parsed.port ? `:${parsed.port}` : parsed.host;
	} catch {
		return url;
	}
}

function safeOrigin(url: string): string | undefined {
	try {
		return new URL(url).origin;
	} catch {
		return undefined;
	}
}

/** `- button "Save" [ref=e3]` → `the Save button`; a bare ref stays a ref. */
function describeElement(line: string, fallback: string): string {
	const match = /^-\s*([a-z]+)(?:\s+"((?:[^"\\]|\\.)*)")?/i.exec(line);
	if (!match) {
		return fallback;
	}
	return match[2] ? `the ${match[2]} ${match[1]}` : `the ${match[1]}`;
}

function nameOf(line: string, fallback: string): string {
	const match = /^-\s*[a-z]+\s+"((?:[^"\\]|\\.)*)"/i.exec(line);
	return match?.[1] ?? fallback;
}

function rowsOf(entries: readonly ConsoleEntry[]): StepRow[] {
	return entries.map(one => ({
		mark: isErrorEntry(one) ? 'error' : one.level === 'warning' ? 'warning' : 'log',
		text: one.text.split('\n')[0],
		...(one.where ? { where: one.where.replace(/\?t=\d+/, '') } : {}),
	}));
}

/** Behind the row, for a screen reader and for the expanded detail: every line, whole. */
function describeRowsDetail(entries: readonly ConsoleEntry[]): string {
	return entries.length ? entries.map(one => `${isErrorEntry(one) ? 'error' : one.level}: ${one.text}${one.where ? ` (${one.where})` : ''}`).join('\n') : 'Nothing was logged.';
}
