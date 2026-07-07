/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Nexus Code — Visual Debugging: observes the Debug Adapter Protocol traffic of every
// debug session and, when execution stops on an unhandled exception, extracts the crash
// stack trace. The ordered stack frames (crash site first, callers after) are handed to a
// callback so the dependency graph can light up the exact path the data flow broke along.
//
// This lives entirely in the extension via vscode.debug.registerDebugAdapterTrackerFactory,
// so it works for any debug adapter that speaks standard DAP (Node, etc.) with zero coupling
// to VS Code core.

import * as vscode from 'vscode';

/** A single frame of the crash stack, resolved to an absolute source path. */
export interface ErrorFrame {
	/** Absolute filesystem path of the frame's source, or undefined for framework/anonymous frames. */
	readonly path: string | undefined;
	readonly line: number;
	readonly name: string;
}

/** The captured crash: an ordered stack (top = crash site) plus a human-readable message. */
export interface ErrorPath {
	readonly message: string;
	readonly frames: ErrorFrame[];
}

// Minimal shapes of the DAP messages we care about — the adapter sends far more.
interface DapMessage {
	readonly type: 'request' | 'response' | 'event';
	readonly seq?: number;
	readonly command?: string;
	readonly event?: string;
	readonly request_seq?: number;
	readonly success?: boolean;
	readonly arguments?: { threadId?: number };
	readonly body?: DapBody;
}

interface DapBody {
	readonly reason?: string;
	readonly threadId?: number;
	readonly description?: string;
	readonly text?: string;
	readonly stackFrames?: DapStackFrame[];
}

interface DapStackFrame {
	readonly name: string;
	readonly line: number;
	readonly source?: { path?: string };
}

/** Reasons in a DAP `stopped` event that mean "the program threw", not a breakpoint/step. */
function isExceptionStop(reason: string | undefined): boolean {
	return reason === 'exception' || reason === 'uncaught' || reason === 'unhandledRejection';
}

/**
 * Registers a DAP tracker for all debug sessions. Invokes `onError` whenever a session
 * stops on an unhandled exception, with the crash stack trace. Returns a disposable that
 * removes the factory.
 */
export function registerDebugErrorTracker(onError: (session: vscode.DebugSession, error: ErrorPath) => void): vscode.Disposable {
	return vscode.debug.registerDebugAdapterTrackerFactory('*', {
		createDebugAdapterTracker(session: vscode.DebugSession): vscode.DebugAdapterTracker {
			return new SessionTracker(session, onError);
		},
	});
}

/** Per-session state machine that correlates an exception `stopped` event with its `stackTrace` response. */
class SessionTracker implements vscode.DebugAdapterTracker {

	/** threadId of a thread currently stopped on an exception, or undefined when running/at a breakpoint. */
	private pendingThreadId: number | undefined;
	/** Message describing the pending exception, resolved lazily from exceptionInfo. */
	private pendingMessage = 'Unhandled exception';
	/** Maps an outgoing stackTrace request seq -> the threadId it asked about. */
	private readonly stackTraceThreadBySeq = new Map<number, number>();

	constructor(
		private readonly session: vscode.DebugSession,
		private readonly emitError: (session: vscode.DebugSession, error: ErrorPath) => void,
	) { }

	onWillReceiveMessage(message: DapMessage): void {
		// Client -> adapter. Remember which thread each stackTrace request is for so we can
		// match it to the exception thread when the response comes back.
		if (message.type === 'request' && message.command === 'stackTrace' && message.seq !== undefined) {
			const threadId = message.arguments?.threadId;
			if (threadId !== undefined) {
				this.stackTraceThreadBySeq.set(message.seq, threadId);
			}
		}
	}

	onDidSendMessage(message: DapMessage): void {
		// Adapter -> client.
		if (message.type === 'event') {
			if (message.event === 'stopped' && isExceptionStop(message.body?.reason)) {
				this.pendingThreadId = message.body?.threadId;
				this.pendingMessage = message.body?.description || message.body?.text || 'Unhandled exception';
				void this.resolveExceptionMessage(this.pendingThreadId);
			} else if (message.event === 'continued' || message.event === 'terminated' || message.event === 'exited') {
				this.pendingThreadId = undefined;
			}
			return;
		}

		if (message.type === 'response' && message.command === 'stackTrace' && message.request_seq !== undefined) {
			const requestThread = this.stackTraceThreadBySeq.get(message.request_seq);
			this.stackTraceThreadBySeq.delete(message.request_seq);
			if (this.pendingThreadId === undefined || requestThread !== this.pendingThreadId) {
				return; // not the exception thread's stack — ignore (breakpoints, other threads)
			}
			const frames = message.body?.stackFrames;
			if (!message.success || !frames || frames.length === 0) {
				return;
			}
			const errorPath: ErrorPath = {
				message: this.pendingMessage,
				frames: frames.map(frame => ({
					path: frame.source?.path,
					line: frame.line,
					name: frame.name,
				})),
			};
			this.pendingThreadId = undefined; // consume: one highlight per exception stop
			this.emitError(this.session, errorPath);
		}
	}

	/** Best-effort richer message via the standard DAP exceptionInfo request. */
	private async resolveExceptionMessage(threadId: number | undefined): Promise<void> {
		if (threadId === undefined) {
			return;
		}
		try {
			const info = await this.session.customRequest('exceptionInfo', { threadId }) as { description?: string; details?: { message?: string } } | undefined;
			const description = info?.details?.message || info?.description;
			if (description) {
				this.pendingMessage = description;
			}
		} catch {
			// adapter doesn't support exceptionInfo — keep the stopped-event message
		}
	}
}
