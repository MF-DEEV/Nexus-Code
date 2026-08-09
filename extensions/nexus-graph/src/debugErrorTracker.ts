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
	readonly event?: string;
	readonly body?: DapBody;
}

interface DapBody {
	readonly reason?: string;
	readonly threadId?: number;
	readonly description?: string;
	readonly text?: string;
}

interface DapStackFrame {
	readonly name: string;
	readonly line: number;
	readonly source?: { path?: string };
}

/** Upper bound on frames requested from the adapter for one crash. */
const MAX_STACK_FRAMES = 50;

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

/**
 * Per-session listener that reacts to an exception `stopped` event by asking the adapter
 * for the full crash stack itself. It deliberately does not piggyback on the client's own
 * `stackTrace` traffic: VS Code fetches the top frame first (`levels: 1`) and the remainder
 * asynchronously, so observed responses would yield a one-frame path.
 */
class SessionTracker implements vscode.DebugAdapterTracker {

	constructor(
		private readonly session: vscode.DebugSession,
		private readonly emitError: (session: vscode.DebugSession, error: ErrorPath) => void,
	) { }

	onDidSendMessage(message: DapMessage): void {
		if (message.type !== 'event' || message.event !== 'stopped' || !isExceptionStop(message.body?.reason)) {
			return;
		}
		const threadId = message.body?.threadId;
		if (threadId === undefined) {
			return;
		}
		const fallbackMessage = message.body?.description || message.body?.text || 'Unhandled exception';
		void this.captureCrash(threadId, fallbackMessage);
	}

	private async captureCrash(threadId: number, fallbackMessage: string): Promise<void> {
		const [message, frames] = await Promise.all([
			this.resolveExceptionMessage(threadId, fallbackMessage),
			this.resolveStackTrace(threadId),
		]);
		if (frames.length === 0) {
			return;
		}
		this.emitError(this.session, { message, frames });
	}

	private async resolveStackTrace(threadId: number): Promise<ErrorFrame[]> {
		try {
			const response = await this.session.customRequest('stackTrace', { threadId, startFrame: 0, levels: MAX_STACK_FRAMES }) as { stackFrames?: DapStackFrame[] } | undefined;
			return (response?.stackFrames ?? []).map(frame => ({
				path: frame.source?.path,
				line: frame.line,
				name: frame.name,
			}));
		} catch {
			return [];
		}
	}

	/** Best-effort richer message via the standard DAP exceptionInfo request. */
	private async resolveExceptionMessage(threadId: number, fallback: string): Promise<string> {
		try {
			const info = await this.session.customRequest('exceptionInfo', { threadId }) as { description?: string; details?: { message?: string } } | undefined;
			return info?.details?.message || info?.description || fallback;
		} catch {
			return fallback;
		}
	}
}
