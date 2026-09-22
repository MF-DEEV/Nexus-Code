/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Running a command and reading what it printed.
//
// The whole point of the agent loop is this file: without output coming back, a model that runs
// the tests has done nothing a person could not have done by reading the code, and "iterate until
// the tests pass" is a slogan rather than a feature.
//
// It is spawned rather than typed into the reader's terminal, and that is a decision with a cost,
// so here is the reasoning. A terminal is the obvious host and shell integration will hand back
// what a command printed - but only when the reader's shell is one it supports and has finished
// installing its hooks, its output arrives with the prompt and the escape sequences mixed in, and
// the exit code frequently does not arrive at all. Every one of those is a way for the loop to be
// told the tests passed when they did not, which is the worst thing this code could do. Spawning
// gives the exit code, both streams unmixed, a timeout and a kill that works.
//
// What spawning loses is that the reader can see it happening, so that is given back: everything
// run here is mirrored into a terminal named Nexus Agent, in order, with its exit code. The
// terminal is a picture of what happened and decides nothing - the extension holds the real output
// - which is the same split as everywhere else here.
//
// The shell is `cmd.exe` on Windows and `/bin/sh` elsewhere, and the model is told which. Not
// PowerShell, deliberately: Windows PowerShell 5.1 has no `&&`, so half of what a model writes for
// a Windows box fails to parse there, and it is the one shell in common use where that is true.

import * as vscode from 'vscode';
import { ChildProcess, spawn } from 'child_process';
import { join } from 'path';
import { OutputEnds } from '../pure/agentLoop';
import { announcedUrl } from '../pure/devServer';

export interface CommandOutcome {
	readonly code: number | null;
	/** stdout and stderr as they interleaved, which is how a person reading a build log sees them. */
	readonly output: string;
	readonly ms: number;
	readonly timedOut: boolean;
	readonly cancelled: boolean;
	/** Set where the command could not be started at all, as opposed to started and failed. */
	readonly failed?: string;
}

/** What the model is told the shell is, so it writes commands that shell can run. */
export function shellName(): string {
	return process.platform === 'win32' ? 'cmd.exe on Windows' : '/bin/sh';
}

export class CommandRunner {

	private terminal: vscode.Terminal | undefined;
	private readonly writer = new vscode.EventEmitter<string>();
	private readonly closer = new vscode.EventEmitter<number | void>();
	/**
	 * What was written before the terminal was ready to be written to.
	 *
	 * A Pseudoterminal only starts listening when the editor calls `open()`, and it does that a
	 * beat after the terminal is created - so everything fired in between goes nowhere. Measured:
	 * the very first command's own `> npm test` line was missing from the log, every time, while
	 * its output was all there. Held here and flushed on open.
	 */
	private waiting: string[] | undefined = [];

	/**
	 * Processes started to keep running - a dev server - each in a terminal of its own.
	 *
	 * Kept here rather than in the runner because they outlive a run: a server started to look at
	 * a page is wanted by the next question too, and starting it again would find the port taken
	 * and Vite quietly on 5174 while the model is told 5173.
	 */
	private readonly started: StartedProcess[] = [];

	/**
	 * `name` is what the terminal everything is mirrored into is called. The panel's agent keeps
	 * the default; a task running in the background names its own after the task, so the reader
	 * looking at four terminal tabs can tell which run each one belongs to.
	 */
	constructor(private readonly cwd: () => string | undefined, private readonly name = 'Nexus Agent') { }

	dispose(): void {
		for (const one of this.started) {
			one.stop();
			one.dispose();
		}
		this.started.length = 0;
		this.terminal?.dispose();
		this.writer.dispose();
		this.closer.dispose();
	}

	/** The servers still running, newest last. */
	running(): readonly StartedProcess[] {
		return this.started.filter(one => one.alive);
	}

	/**
	 * Starts a command and leaves it running.
	 *
	 * The other way round from `run`: that one resolves when the process ends and kills it at the
	 * timeout, which for `npm run dev` means three minutes of a working server followed by SIGKILL.
	 * This resolves as soon as the process has said where it serves, or has exited, or `waitMs`
	 * has passed - and then leaves it alone. The same command asked for twice is answered with the
	 * one already running.
	 *
	 * Each one gets a terminal named after it, and that terminal is the handle: closing it stops
	 * the process, Ctrl+C in it stops the process, and what it prints goes on being printed there
	 * for as long as it runs - because a server the reader cannot see is a server they cannot stop.
	 */
	async start(command: string, waitMs: number, mostChars: number, signal?: AbortSignal, direct?: { readonly file: string; readonly args: readonly string[]; readonly env?: Readonly<Record<string, string>> }): Promise<StartOutcome> {
		const wanted = command.trim();
		const already = this.started.find(one => one.alive && one.command === wanted);
		if (already) {
			return { process: already, reused: true, announced: already.url !== undefined, exited: false };
		}
		const cwd = this.cwd() ?? (direct ? process.cwd() : undefined);
		if (!cwd) {
			return { process: undefined, reused: false, announced: false, exited: true, failed: 'there is no folder open to run it in' };
		}
		const one = new StartedProcess(wanted, cwd, mostChars, direct);
		const failed = one.spawn();
		if (failed) {
			one.dispose();
			return { process: undefined, reused: false, announced: false, exited: true, failed };
		}
		this.started.push(one);
		// Forgotten once it is gone, but not before: the reader may still be reading its terminal.
		while (this.started.length > MOST_STARTED) {
			const oldest = this.started.findIndex(each => !each.alive);
			if (oldest < 0) {
				break;
			}
			this.started[oldest].dispose();
			this.started.splice(oldest, 1);
		}
		await one.settled(waitMs, signal);
		return { process: one, reused: false, announced: one.url !== undefined, exited: !one.alive };
	}

	/**
	 * `inside` is a folder of the workspace to run in rather than its root, and it is only ever this
	 * extension's own: a project whose `AGENTS.md` sits in `packages/api` names the tests of that
	 * package, and run from the root that line is either the wrong package's tests or a missing
	 * script. Whoever passes it has checked it is inside the workspace.
	 */
	async run(command: string, signal: AbortSignal, timeoutMs: number, mostChars: number, inside?: string): Promise<CommandOutcome> {
		const root = this.cwd();
		if (!root) {
			return { code: null, output: '', ms: 0, timedOut: false, cancelled: false, failed: 'there is no folder open to run it in' };
		}
		const cwd = inside ? join(root, inside) : root;
		this.show(`\r\n\x1b[36m> ${command}\x1b[0m${inside ? `\x1b[90m  (in ${inside})\x1b[0m` : ''}\r\n`);

		const started = Date.now();
		return await new Promise<CommandOutcome>(resolve => {
			const shell = process.platform === 'win32' ? process.env['ComSpec'] || 'cmd.exe' : '/bin/sh';
			const args = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command];
			let child;
			try {
				child = spawn(shell, args, {
					cwd,
					windowsVerbatimArguments: process.platform === 'win32',
					// A process group of its own, so killing it kills what it started. Without this
					// `npm test` leaves mocha running after Stop, and the reader is looking at a
					// stopped panel and a machine that is still busy.
					detached: process.platform !== 'win32',
					env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', CI: '1' },
				});
			} catch (error) {
				const failed = error instanceof Error ? error.message : String(error);
				this.show(`\x1b[31m${failed}\x1b[0m\r\n`);
				resolve({ code: null, output: '', ms: Date.now() - started, timedOut: false, cancelled: false, failed });
				return;
			}

			// Both ends, not the first 24 000 characters: what a failing suite has to say is the
			// part it says last.
			const kept = new OutputEnds(mostChars);
			let timedOut = false;
			let cancelled = false;
			let done = false;

			const take = (chunk: Buffer) => {
				const text = chunk.toString('utf8');
				// Kept whole for the terminal and capped for the model: a build that prints a
				// hundred thousand lines must not be able to push the conversation out of the
				// window, and the reader may still want to scroll through all of it.
				this.show(text.replace(/\r?\n/g, '\r\n'));
				kept.add(text);
			};
			child.stdout?.on('data', take);
			child.stderr?.on('data', take);

			const stop = (why: 'timeout' | 'cancel') => {
				if (done) {
					return;
				}
				if (why === 'timeout') {
					timedOut = true;
				} else {
					cancelled = true;
				}
				kill(child.pid);
			};
			const timer = setTimeout(() => stop('timeout'), timeoutMs);
			const onAbort = () => stop('cancel');
			signal.addEventListener('abort', onAbort, { once: true });

			const settle = (code: number | null, failed?: string) => {
				if (done) {
					return;
				}
				done = true;
				clearTimeout(timer);
				signal.removeEventListener('abort', onAbort);
				const ms = Date.now() - started;
				this.show(`\x1b[90m[${timedOut ? 'timed out' : cancelled ? 'stopped' : `exit ${code}`} after ${ms}ms]\x1b[0m\r\n`);
				resolve({ code, output: kept.text, ms, timedOut, cancelled, failed });
			};

			child.on('error', error => settle(null, error.message));
			child.on('close', code => settle(code));
		});
	}

	/**
	 * The terminal is made the first time something runs, not when the extension loads: a terminal
	 * tab that appears in every window whether or not anybody ever asks the agent for anything is
	 * one more thing to close.
	 */
	private show(text: string): void {
		if (!this.terminal || this.terminal.exitStatus) {
			this.waiting = [];
			this.terminal = vscode.window.createTerminal({
				name: this.name,
				iconPath: new vscode.ThemeIcon('sparkle'),
				pty: {
					onDidWrite: this.writer.event,
					onDidClose: this.closer.event,
					open: () => {
						const held = this.waiting ?? [];
						this.waiting = undefined;
						this.writer.fire('\x1b[90mWhat the agent runs appears here.\x1b[0m\r\n');
						for (const one of held) {
							this.writer.fire(one);
						}
					},
					close: () => { /* nothing to tear down: the process is owned by the runner. */ },
				},
			});
		}
		if (this.waiting) {
			this.waiting.push(text);
			return;
		}
		this.writer.fire(text);
	}
}

/** How many started processes are remembered, dead ones included, so their terminals can be read. */
const MOST_STARTED = 8;

/** How often a starting process is looked at for the address it serves. */
const START_TICK_MS = 200;

export interface StartOutcome {
	/** Absent only where nothing could be started at all. */
	readonly process: StartedProcess | undefined;
	/** True where the same command was already running and nothing new was started. */
	readonly reused: boolean;
	/** True where the process said which address it serves before this returned. */
	readonly announced: boolean;
	/** True where the process ended before this returned - a server that failed to start. */
	readonly exited: boolean;
	readonly failed?: string;
}

/**
 * A process started to keep running, and the terminal that shows it.
 *
 * What it printed is kept in two pieces: the beginning, which is where a server says its address,
 * and a rolling tail, which is where it says what went wrong an hour later. A single cap keeping
 * the beginning alone would leave the model reading a banner from this morning about a server
 * that has been printing stack traces since lunch.
 */
export class StartedProcess {

	readonly startedAt = Date.now();
	readonly terminalName: string;
	private child: ChildProcess | undefined;
	private terminal: vscode.Terminal | undefined;
	private readonly writer = new vscode.EventEmitter<string>();
	private readonly closer = new vscode.EventEmitter<number | void>();
	private waiting: string[] | undefined = [];
	private head = '';
	private tail = '';
	private cut = false;
	private ended = false;
	private code: number | null | undefined;
	private announced: string | undefined;

	/**
	 * `command` is what the terminal is named and what a second `start` is matched on. Through
	 * the shell unless `direct` says otherwise; direct is for a program this extension itself
	 * names with its arguments - the browser download - where a shell would only add quoting.
	 */
	constructor(
		readonly command: string,
		private readonly cwd: string,
		private readonly mostChars: number,
		private readonly direct?: { readonly file: string; readonly args: readonly string[]; readonly env?: Readonly<Record<string, string>> },
	) {
		this.terminalName = command.length > 40 ? `${command.slice(0, 39)}…` : command;
	}

	get alive(): boolean {
		return this.child !== undefined && !this.ended;
	}

	get exitCode(): number | null | undefined {
		return this.code;
	}

	/** The address it announced, the first time it announced one. */
	get url(): string | undefined {
		return this.announced;
	}

	/** What it has printed: the beginning, and where that was cut, the most recent part too. */
	get output(): string {
		return this.cut ? `${this.head}\n…[output cut here; the terminal "${this.terminalName}" has all of it]…\n${this.tail}` : this.head;
	}

	/** Starts it. Returns why it could not, where it could not. */
	spawn(): string | undefined {
		const shell = process.platform === 'win32' ? process.env['ComSpec'] || 'cmd.exe' : '/bin/sh';
		const args = process.platform === 'win32' ? ['/d', '/s', '/c', this.command] : ['-c', this.command];
		try {
			this.child = spawn(this.direct?.file ?? shell, this.direct ? [...this.direct.args] : args, {
				cwd: this.cwd,
				windowsVerbatimArguments: !this.direct && process.platform === 'win32',
				windowsHide: true,
				detached: process.platform !== 'win32',
				// Colour is left on here, unlike `run`: this output is for the terminal first and
				// the model second, and the model's copy is stripped below.
				env: { ...process.env, CI: '1', ...(this.direct?.env ?? {}) },
				stdio: ['pipe', 'pipe', 'pipe'],
			});
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
		this.child.stdout?.on('data', (chunk: Buffer) => this.take(chunk));
		this.child.stderr?.on('data', (chunk: Buffer) => this.take(chunk));
		this.child.on('error', error => {
			this.show(`\r\n\x1b[31m${error.message}\x1b[0m\r\n`);
			this.finish(null);
		});
		this.child.on('close', code => this.finish(code));
		this.open();
		this.show(`\x1b[36m> ${this.command}\x1b[0m\r\n`);
		return undefined;
	}

	/** Resolves once it has said where it serves, or ended, or `waitMs` has passed, or the run was stopped. */
	settled(waitMs: number, signal?: AbortSignal): Promise<void> {
		return new Promise(resolve => {
			const until = Date.now() + waitMs;
			const look = () => {
				if (this.announced !== undefined || this.ended || Date.now() >= until || signal?.aborted) {
					clearInterval(timer);
					resolve();
				}
			};
			const timer = setInterval(look, START_TICK_MS);
			look();
		});
	}

	stop(): void {
		if (this.alive) {
			kill(this.child?.pid);
		}
	}

	dispose(): void {
		this.terminal?.dispose();
		this.writer.dispose();
		this.closer.dispose();
	}

	private take(chunk: Buffer): void {
		const text = chunk.toString('utf8');
		this.show(text.replace(/\r?\n/g, '\r\n'));
		const plain = stripAnsi(text);
		if (this.head.length < this.mostChars) {
			this.head += plain;
		} else {
			this.cut = true;
			this.tail = (this.tail + plain).slice(-this.mostChars);
		}
		if (this.announced === undefined) {
			this.announced = announcedUrl(this.head)?.url ?? announcedUrl(this.tail)?.url;
		}
	}

	private finish(code: number | null): void {
		if (this.ended) {
			return;
		}
		this.ended = true;
		this.code = code;
		this.show(`\r\n\x1b[90m[exited ${code === null ? 'without a code' : code}]\x1b[0m\r\n`);
	}

	private open(): void {
		this.terminal = vscode.window.createTerminal({
			name: this.terminalName,
			iconPath: new vscode.ThemeIcon('server-process'),
			pty: {
				onDidWrite: this.writer.event,
				onDidClose: this.closer.event,
				open: () => {
					const held = this.waiting ?? [];
					this.waiting = undefined;
					this.writer.fire('\x1b[90mStarted by the Nexus agent and kept running. Closing this terminal stops it.\x1b[0m\r\n');
					for (const one of held) {
						this.writer.fire(one);
					}
				},
				// The terminal is the handle: closed, the process goes with it.
				close: () => this.stop(),
				// Ctrl+C is what a person does to a server in a terminal, so it does that here too;
				// anything else goes to the process, which is how Vite's `h` and `r` keys keep working.
				handleInput: (data: string) => {
					if (data === '\x03') {
						this.stop();
						return;
					}
					this.child?.stdin?.write(data);
				},
			},
		});
		// Shown, so the reader sees a server come up, and without taking their focus.
		this.terminal.show(true);
	}

	private show(text: string): void {
		if (this.waiting) {
			this.waiting.push(text);
			return;
		}
		this.writer.fire(text);
	}
}

const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;

function stripAnsi(text: string): string {
	return text.replace(ANSI, '');
}

/**
 * Kills the command and whatever it started. `npm test` is a shell that started node that started
 * mocha: killing the shell alone leaves the tests running and the reader wondering why Stop did
 * nothing.
 */
function kill(pid: number | undefined): void {
	if (pid === undefined) {
		return;
	}
	try {
		if (process.platform === 'win32') {
			spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
		} else {
			process.kill(-pid, 'SIGKILL');
		}
	} catch {
		try {
			process.kill(pid, 'SIGKILL');
		} catch {
			// It has already gone, which is the outcome that was wanted.
		}
	}
}
