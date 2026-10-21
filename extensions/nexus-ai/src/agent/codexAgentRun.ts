/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawn } from 'child_process';
import { CompletionStats } from '../providers/modelProvider';
import { winWord } from './claudeAgentRun';
import { codexAgentArgs, CodexAgentHooks, CodexAgentReader, codexStderrFailure } from '../pure/codexAgent';

export interface CodexAgentRun {
	/** As Codex names it: `gpt-5.6-luna`. */
	readonly model: string;
	/** The thread to resume; a new one where absent. */
	readonly thread?: string;
	/** The worktree, where Codex works and the edge of what its sandbox lets it write. */
	readonly cwd: string;
	readonly prompt: string;
	readonly readOnly: boolean;
	/** The repository the worktree belongs to, by its real path, which Codex keys its trust by. */
	readonly trustRoot?: string;
	readonly signal: AbortSignal;
	readonly hooks: CodexAgentHooks;
}

export interface CodexAgentOutcome {
	/** The thread's id as Codex reported it, for the next turn to resume. */
	readonly thread: string | undefined;
	readonly failure: string | undefined;
	readonly stats: CompletionStats | undefined;
	readonly cancelled: boolean;
}

/**
 * Runs `codex exec` headless in a task's worktree for one turn. The question goes on stdin, never on
 * the command line; Stop kills the process tree. There is nothing to approve - see `pure/codexAgent.ts`.
 */
/** How long Codex has to stop on SIGINT before it is sent SIGTERM. */
const STOP_GRACE_MS = 3000;

export async function runCodexAgent(run: CodexAgentRun): Promise<CodexAgentOutcome> {
	const reader = new CodexAgentReader(run.hooks);
	const args = codexAgentArgs({ model: run.model, ...(run.thread ? { thread: run.thread } : {}), readOnly: run.readOnly, ...(run.trustRoot ? { trustRoot: run.trustRoot } : {}) });
	const windows = process.platform === 'win32';
	// npm installs `codex` as a `.cmd` shim on Windows, which Node starts only through a shell, and a
	// shell reads the words again: each is checked, and quoted where it holds a space.
	const words = windows ? args.map(winWord) : args;
	if (words.some(word => word === undefined)) {
		return { thread: undefined, failure: 'Codex could not be started: an argument held something cmd.exe would act on.', stats: undefined, cancelled: false };
	}
	const stderr: string[] = [];
	const code = await new Promise<number | null | Error>(resolve => {
		const child = spawn('codex', words as string[], { cwd: run.cwd, env: process.env, shell: windows, windowsHide: true });
		// Codex runs each command in a process group of its own, which SIGTERM leaves behind: measured,
		// a `sleep` was still running, its parent gone, after Codex was. SIGINT is Codex's own Ctrl+C,
		// which takes the command down with it; SIGTERM follows for a Codex that does not stop.
		const stop = () => {
			if (windows && child.pid) {
				spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
				return;
			}
			child.kill('SIGINT');
			const late = setTimeout(() => child.kill('SIGTERM'), STOP_GRACE_MS);
			child.on('close', () => clearTimeout(late));
		};
		if (run.signal.aborted) {
			stop();
		}
		run.signal.addEventListener('abort', stop, { once: true });
		child.on('close', () => run.signal.removeEventListener('abort', stop));
		let partial = '';
		// Decoded across chunks, so a character split between two of them arrives whole.
		child.stdout.setEncoding('utf8');
		child.stdout.on('data', (chunk: string) => {
			partial += chunk;
			let at = partial.indexOf('\n');
			while (at >= 0) {
				reader.line(partial.slice(0, at));
				partial = partial.slice(at + 1);
				at = partial.indexOf('\n');
			}
		});
		child.stderr.on('data', (chunk: Buffer) => {
			stderr.push(chunk.toString('utf8'));
			stderr.splice(0, Math.max(0, stderr.length - 40));
		});
		child.on('error', error => resolve(error));
		child.on('close', exit => {
			if (partial) {
				reader.line(partial);
			}
			resolve(exit);
		});
		child.stdin.on('error', () => { /* a process that exits before reading its question says why */ });
		child.stdin.end(run.prompt);
	});
	if (run.signal.aborted) {
		return { thread: reader.thread, failure: undefined, stats: reader.stats, cancelled: true };
	}
	if (code instanceof Error) {
		return { thread: undefined, failure: `Codex could not be started: ${code.message}`, stats: undefined, cancelled: false };
	}
	const said = codexStderrFailure(stderr);
	const exit = code === null ? 'Codex stopped' : `Codex stopped (exit ${code})`;
	const failure = reader.failure || (code !== 0 ? `${exit}${said ? `: ${said}` : '.'}` : undefined);
	return { thread: reader.thread, failure, stats: reader.stats, cancelled: false };
}
