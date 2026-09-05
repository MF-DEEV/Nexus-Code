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
import { spawn } from 'child_process';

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

	constructor(private readonly cwd: () => string | undefined) { }

	dispose(): void {
		this.terminal?.dispose();
		this.writer.dispose();
		this.closer.dispose();
	}

	async run(command: string, signal: AbortSignal, timeoutMs: number, mostChars: number): Promise<CommandOutcome> {
		const cwd = this.cwd();
		if (!cwd) {
			return { code: null, output: '', ms: 0, timedOut: false, cancelled: false, failed: 'there is no folder open to run it in' };
		}
		this.show(`\r\n\x1b[36m> ${command}\x1b[0m\r\n`);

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

			let output = '';
			let timedOut = false;
			let cancelled = false;
			let done = false;

			const take = (chunk: Buffer) => {
				const text = chunk.toString('utf8');
				// Kept whole for the terminal and capped for the model: a build that prints a
				// hundred thousand lines must not be able to push the conversation out of the
				// window, and the reader may still want to scroll through all of it.
				this.show(text.replace(/\r?\n/g, '\r\n'));
				if (output.length < mostChars * 2) {
					output += text;
				}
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
				resolve({ code, output, ms, timedOut, cancelled, failed });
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
				name: 'Nexus Agent',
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
