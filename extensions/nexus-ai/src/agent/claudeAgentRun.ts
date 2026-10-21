/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawn } from 'child_process';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { claudeInput } from '../providers/cliProvider';
import { CompletionStats } from '../providers/modelProvider';
import { ChatImage } from '../pure/images';
import { approvalConfig, claudeAgentArgs, claudeAgentEnv, ClaudeAgentHooks, ClaudeAgentReader } from '../pure/claudeAgent';
import { ApprovalHandler, ApprovalServer, RunTools } from './approvalServer';

export interface ClaudeAgentRun {
	/** The model as Claude Code names it: `haiku`, `opus[1m]`. */
	readonly model: string;
	readonly session: string;
	readonly resume: boolean;
	/** The workspace folder, where Claude Code works. */
	readonly cwd: string;
	readonly prompt: string;
	/** The pictures the question carries, sent as image blocks ahead of its words. */
	readonly images: readonly ChatImage[];
	readonly signal: AbortSignal;
	readonly ask: ApprovalHandler;
	readonly hooks: ClaudeAgentHooks;
	/** Tools served to this run beside the approval tool, where it has any. */
	readonly tools?: RunTools;
}

export interface ClaudeAgentOutcome {
	/** The session's id as Claude Code reported it, for the next question to resume. */
	readonly session: string | undefined;
	readonly failure: string | undefined;
	readonly stats: CompletionStats | undefined;
	readonly cancelled: boolean;
}

/**
 * Runs Claude Code headless on the workspace for one question of a conversation.
 *
 * The question goes on stdin, never on the command line, as a stream-json user message so that the
 * pictures attached to it go with it. The MCP config naming the approval server
 * is written to a file only this user can read, because it carries the run's token, and is gone
 * when the run is. Stop kills the process; an action waiting on the reader is settled by the panel.
 */
export async function runClaudeAgent(server: ApprovalServer, run: ClaudeAgentRun): Promise<ClaudeAgentOutcome> {
	const port = await server.port();
	const registration = server.register(run.ask, run.tools);
	const config = path.join(os.tmpdir(), `nexus-claude-${registration.token.slice(0, 16)}.json`);
	const reader = new ClaudeAgentReader(run.hooks);
	try {
		await fs.writeFile(config, approvalConfig(port, registration.token), { mode: 0o600 });
		const args = claudeAgentArgs({ model: run.model, session: run.session, resume: run.resume, mcpConfig: config });
		const windows = process.platform === 'win32';
		// npm installs `claude` as a `.cmd` shim on Windows, which Node starts only through a shell,
		// and a shell reads the words again: each is checked, and quoted where it holds a space.
		const words = windows ? args.map(winWord) : args;
		if (words.some(word => word === undefined)) {
			return { session: undefined, failure: 'Claude Code could not be started: an argument held something cmd.exe would act on.', stats: undefined, cancelled: false };
		}
		const stderr: string[] = [];
		const code = await new Promise<number | null | Error>(resolve => {
			const child = spawn('claude', words as string[], { cwd: run.cwd, env: claudeAgentEnv(process.env), shell: windows, windowsHide: true });
			// Stop takes the whole tree. On Windows the child is cmd.exe running npm's shim, and killing
			// the shell alone leaves Claude Code working - and asking for leave - until it is done.
			const stop = () => {
				if (windows && child.pid) {
					spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
				} else {
					child.kill();
				}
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
				stderr.splice(0, Math.max(0, stderr.length - 20));
			});
			child.on('error', error => resolve(error));
			child.on('close', exit => {
				if (partial) {
					reader.line(partial);
				}
				resolve(exit);
			});
			child.stdin.on('error', () => { /* a process that exits before reading its question says why on stdout */ });
			child.stdin.end(claudeInput(run.prompt, run.images));
		});
		if (run.signal.aborted) {
			return { session: reader.session, failure: undefined, stats: reader.stats, cancelled: true };
		}
		if (code instanceof Error) {
			return { session: undefined, failure: `Claude Code could not be started: ${code.message}`, stats: undefined, cancelled: false };
		}
		const said = stderr.join('').trim().split('\n').slice(-3).join(' ');
		const failure = reader.failure || (code !== 0 ? `Claude Code stopped (exit ${code})${said ? `: ${said}` : '.'}` : undefined);
		return { session: reader.session, failure, stats: reader.stats, cancelled: false };
	} finally {
		registration.dispose();
		await fs.rm(config, { force: true });
	}
}

/** One word as cmd.exe will read it back, or nothing where it holds what cmd.exe acts on. */
export function winWord(word: string): string | undefined {
	if (/["%^&|<>!\r\n]/.test(word)) {
		return undefined;
	}
	return /\s/.test(word) ? `"${word}"` : word;
}
