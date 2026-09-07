/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Watching the reader's own terminals, so the panel can be asked about them.
//
// This is deliberately not `commandRunner.ts`. That one *runs* things: it spawns a process because
// the agent has to be told the truth about an exit code, and it mirrors what happened into a
// terminal of its own. This one runs nothing at all. It watches the terminals a person opened and
// typed in, which is where the failure they want to ask about actually is.
//
// It hangs on the stable shell-integration API and on nothing else. That has one consequence worth
// stating plainly rather than discovering: with shell integration off, or before it has finished
// installing its hooks in a shell that has just started, there is nothing here to read - so every
// surface that reads this has to say "shell integration is not active in this terminal" rather
// than "nothing has run", which are not the same sentence and only one of them is actionable.
//
// The recording starts at `read()` and the API is explicit that data written before that first
// call is gone. So `read()` is called synchronously in the start handler, before anything is
// awaited: one `await` placed above it is an unbounded amount of a command's own output missed,
// and the shape of that bug is a build log that begins in the middle.

import * as vscode from 'vscode';
import { forgetFinished, RanCommand, readTerminal } from './pure/terminal';

/**
 * How many commands are kept.
 *
 * Small on purpose. This is a window over what somebody is doing now, not a shell history - and
 * every one of these holds its own captured output, so the number is also a memory budget.
 */
const REMEMBERED = 16;

/**
 * How much of one command's output is captured, in characters of raw stream.
 *
 * Raw, because that is what arrives and what has to be held before it can be read. A `watch`, a
 * dev server or a `tail -f` never ends, so without a cap this grows for as long as the window is
 * open, and this is therefore a memory budget rather than a display one. Chosen to be far larger
 * than a test run rather than measured against one: what is read out of it is cut to the message's
 * budget anyway, so the only thing this number decides is when a long-running command stops being
 * recorded - and the reader is told when that happens.
 */
const MOST_RAW_CHARS = 512 * 1024;

interface Recording {
	readonly terminal: vscode.Terminal;
	/**
	 * Kept so the command line can be read again when the command ends.
	 *
	 * The API says the value "may become more accurate after `onDidEndTerminalShellExecution`
	 * fires", and a shell that reports nothing at the start is exactly the case that matters: an
	 * empty Enter fires an execution with no command line at all.
	 */
	readonly execution: vscode.TerminalShellExecution;
	command: string;
	readonly cwd?: string;
	readonly startedAt: number;
	/** The raw stream so far, capped. Read into text only when somebody asks. */
	raw: string;
	/** True once the cap was hit, so what is kept is the *beginning* and is labelled as such. */
	full: boolean;
	exitCode?: number;
	endedAt?: number;
	/** Cached text, thrown away whenever `raw` grows. */
	text?: string;
}

export class TerminalWatcher {

	private readonly recordings: Recording[] = [];

	register(): vscode.Disposable[] {
		return [
			vscode.window.onDidStartTerminalShellExecution(event => this.began(event)),
			vscode.window.onDidEndTerminalShellExecution(event => this.ended(event)),
			// A terminal that is gone is not one anybody is asking about, and its output is the
			// largest thing here. Dropped rather than kept for a history nothing reads.
			vscode.window.onDidCloseTerminal(terminal => this.closed(terminal)),
			// The captured output is the largest thing this extension holds. Dropped on the way out
			// rather than left for the host to collect along with everything else.
			new vscode.Disposable(() => { this.recordings.length = 0; }),
		];
	}

	/**
	 * Whether anything here can answer at all, and if not, why not.
	 *
	 * Asked before every surface that reads a terminal, because all three of the failures below
	 * look identical from the outside - an empty list - and only one of them is the reader's to
	 * fix. Saying "nothing has run yet" to somebody whose shell integration never started is the
	 * single most confusing thing this feature could do.
	 */
	why(terminal = vscode.window.activeTerminal): string | undefined {
		if (!terminal) {
			return vscode.l10n.t('No terminal is open.');
		}
		if (this.forTerminal(terminal).length > 0) {
			return undefined;
		}
		if (!terminal.shellIntegration) {
			return vscode.l10n.t('Shell integration is not active in this terminal yet, so Nexus cannot read what ran in it. It usually starts a moment after the shell does.');
		}
		// The fourth empty, and the one nobody would guess: what is remembered is remembered in
		// memory, from the moment this extension started watching. A terminal restored with a
		// window, or one that outlived an extension-host restart, has its scrollback on screen and
		// nothing here - so the sentence says "since Nexus started watching" rather than flatly
		// denying that anything ran.
		return vscode.l10n.t('Nothing has run in this terminal since Nexus started watching it. Run the command again and it will be read.');
	}

	/** Everything remembered, oldest first. */
	all(): RanCommand[] {
		return this.recordings.filter(worthReading).map(one => this.readOut(one));
	}

	/**
	 * What ran in one terminal, oldest first. The active one where none is named.
	 *
	 * An execution the shell never named is dropped here rather than at the start, because at the
	 * start it may only be *not named yet*. Pressing Enter on an empty line fires a real execution,
	 * and left in it drew a `$ ` row with a status after it in the transcript the model reads, and
	 * took a slot of the ring buffer away from a command somebody actually ran.
	 */
	forTerminal(terminal = vscode.window.activeTerminal): RanCommand[] {
		if (!terminal) {
			return [];
		}
		return this.recordings
			.filter(one => one.terminal === terminal && worthReading(one))
			.map(one => this.readOut(one));
	}

	/**
	 * What the reader has selected in a terminal, where they have selected anything.
	 *
	 * Behind a proposed API, so it is asked for defensively: a build where the proposal is not
	 * enabled must lose the selection and keep the feature, not throw on the way to a completion.
	 */
	selectionIn(terminal = vscode.window.activeTerminal): string | undefined {
		try {
			const selected = terminal?.selection;
			return selected?.trim() ? selected : undefined;
		} catch {
			return undefined;
		}
	}

	private began(event: vscode.TerminalShellExecutionStartEvent): void {
		const recording: Recording = {
			terminal: event.terminal,
			execution: event.execution,
			command: event.execution.commandLine.value.trim(),
			cwd: event.execution.cwd?.fsPath,
			startedAt: Date.now(),
			raw: '',
			full: false,
		};
		this.recordings.push(recording);
		// The oldest *finished* one goes, never one still running: a dev server is a command that
		// never ends, and it is the one the panel reads to know where the app is.
		forgetFinished(this.recordings, REMEMBERED);
		// Started here and never awaited by the caller: the event handler must return, and the
		// stream outlives it. `read()` itself is called before the first await inside `capture`.
		void this.capture(recording, event.execution);
	}

	private async capture(recording: Recording, execution: vscode.TerminalShellExecution): Promise<void> {
		let stream: AsyncIterable<string>;
		try {
			stream = execution.read();
		} catch {
			// Some executions cannot be read at all. The command line and the exit code are still
			// worth having, and are what the record falls back to.
			return;
		}
		try {
			for await (const chunk of stream) {
				if (recording.full) {
					// Still drained rather than broken out of: abandoning the iterator on a command
					// that never ends leaves the editor's own reader with nowhere to put the data.
					continue;
				}
				recording.raw += chunk;
				recording.text = undefined;
				if (recording.raw.length > MOST_RAW_CHARS) {
					// Never between the two halves of a character: a lone surrogate is not a crash,
					// it is a corrupt prompt that nothing reports.
					const end = recording.raw.charCodeAt(MOST_RAW_CHARS - 1);
					const safe = end >= 0xd800 && end <= 0xdbff ? MOST_RAW_CHARS - 1 : MOST_RAW_CHARS;
					recording.raw = recording.raw.slice(0, safe);
					recording.full = true;
				}
			}
		} catch {
			// The terminal went away mid-command. Whatever arrived is still what it printed.
		}
	}

	private ended(event: vscode.TerminalShellExecutionEndEvent): void {
		// Matched from the newest backwards: the same command line run twice in a row is ordinary,
		// and the one that just ended is the later of the two.
		for (let at = this.recordings.length - 1; at >= 0; at--) {
			const one = this.recordings[at];
			if (one.terminal === event.terminal && one.endedAt === undefined) {
				// Read again rather than trusted from the start: the API says the value may only
				// become accurate now, and a shell that reported nothing at the start is the case
				// that matters.
				one.command = one.command || safeCommandLine(one.execution);
				one.exitCode = event.exitCode ?? undefined;
				// Set whether or not there is a code. A shell may end a command and report no code
				// - this product's own PowerShell integration does exactly that after Ctrl+C - and
				// this is the only field that can tell "finished" from "still going".
				one.endedAt = Date.now();
				return;
			}
		}
	}

	private closed(terminal: vscode.Terminal): void {
		for (let at = this.recordings.length - 1; at >= 0; at--) {
			if (this.recordings[at].terminal === terminal) {
				this.recordings.splice(at, 1);
			}
		}
	}

	/** Read into text once and remembered, since a transcript is asked for far more often than it grows. */
	private readOut(one: Recording): RanCommand {
		if (one.text === undefined) {
			const text = readTerminal(one.raw);
			// Said, not hidden: what is kept of a command that outran the cap is its *beginning*,
			// which is the opposite of everywhere else here, because the beginning is all there was
			// room to record. A reader told nothing would assume they were looking at the end.
			// Only while it is still going. Left on a command that has since exited, the model was
			// told a finished build was still running.
			one.text = one.full && text
				? `${text}\n…[${one.endedAt === undefined ? 'still going; ' : ''}Nexus stopped recording here]…`
				: text;
		}
		return {
			command: one.command,
			terminal: one.terminal.name,
			exitCode: one.exitCode,
			cwd: one.cwd,
			output: one.text,
			startedAt: one.startedAt,
			endedAt: one.endedAt,
		};
	}
}

/** An execution the shell named. Nothing without a command line ever reaches a reader or a model. */
function worthReading(one: Recording): boolean {
	return one.command.trim().length > 0;
}

/** The command line as the shell has it now, defensively: this is read after the command is over. */
function safeCommandLine(execution: vscode.TerminalShellExecution): string {
	try {
		return execution.commandLine.value.trim();
	} catch {
		return '';
	}
}
