/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Disposable } from '../../../../base/common/lifecycle.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IContextKey, IContextKeyService, RawContextKey } from '../../../../platform/contextkey/common/contextkey.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { localize } from '../../../../nls.js';
import { ITerminalContribution, ITerminalInstance } from '../../terminal/browser/terminal.js';
import { ITerminalContributionContext } from '../../terminal/browser/terminalExtensions.js';
import { NexusTerminalPromptWidget } from './terminalPromptWidget.js';

// NEXUS PATCH: the other end of the box over the terminal.
//
// The split is the one the whole product uses: this file collects a sentence and puts a command
// where it can be read, and it does not know what a model is. What comes back arrives through a
// command the extension pushes, because that is the only channel there is.
//
// Two decisions in here are the ones worth arguing about, and both are about the fact that a
// command line is not a document.
//
// **Nothing is ever run without a person pressing a key for it.** There is no auto-run setting and
// there is deliberately no path that reaches `sendText(…, true)` from an answer arriving. In a file
// a wrong proposal is a Ctrl+Z; on a command line it is a deleted branch. So the answer lands under
// Insert, which puts the text on the line and stops - the reader reads it and presses Enter.
//
// **Run is withheld, not merely discouraged.** Whether it is offered at all is the extension's
// answer, from the same list that decides what the agent may run by itself. A command that list
// refuses gets no Run button anywhere: refusing in a dialog after the click is a dialog people
// learn to dismiss, and the button that was never drawn is the one that is never pressed.

/** What the extension is asked. Neither side type-checks the other, so a test holds the shape. */
export interface INexusTerminalPromptRequest {
	readonly id: string;
	/** The shell's own executable, so the model writes for the shell that will run it. */
	readonly shell: string;
	readonly cwd?: string;
	readonly instruction: string;
	/** What the last attempt produced, where this is a follow-up about the same request. */
	readonly previous?: string;
}

export interface INexusTerminalPromptOutcome {
	readonly ok: boolean;
	readonly command?: string;
	/** Whether Run may be offered. False is a refusal, not a preference. */
	readonly runnable?: boolean;
	/** Something to say about a command that worked, such as why Run is not on offer. */
	readonly note?: string;
	/** Why not, in the words the bar will show. */
	readonly error?: string;
}

export interface INexusTerminalPromptModel {
	readonly model: string;
	readonly ready: boolean;
	readonly because?: string;
}

const HISTORY_KEY = 'nexus.terminalPrompt.history';

/**
 * Whether the box over a terminal has the focus.
 *
 * Read the source before assuming this is redundant, and read it again before removing it. What
 * actually clears `terminalFocus` today is that `TerminalInstance` tracks `focus`, `blur` and
 * `focusout` on **xterm's own textarea** (`terminalInstance.ts:1216`), so focusing this box blurs
 * that textarea and the key goes false on its own. The box is inside the terminal's dom node, and
 * the day upstream tracks that node instead - which is the obvious refactor and would look
 * harmless - every keybinding that fires on a focused terminal starts firing while somebody types
 * a sentence into a text box. This key is what makes that a non-event rather than a bug report.
 */
export const NEXUS_TERMINAL_PROMPT_FOCUS = new RawContextKey<boolean>('nexusTerminalPromptFocus', false, localize('nexus.terminalPrompt.focusKey', "Whether the Nexus prompt box over a terminal has focus."));

/** Which controller is waiting on which request, keyed by the run's own id. */
const waiting = new Map<string, NexusTerminalPromptController>();

/** Counted for the window: two terminals each counting from zero minted the same id. */
let nextRun = 0;

/** Text that has arrived for a request. Called from the command the extension pushes. */
export function deliverCommand(id: string, command: string, runnable: boolean): void {
	waiting.get(id)?.receive(id, command, runnable);
}

export class NexusTerminalPromptController extends Disposable implements ITerminalContribution {

	static readonly ID = 'nexus.terminalPrompt';

	static get(instance: ITerminalInstance): NexusTerminalPromptController | undefined {
		return instance.getContribution<NexusTerminalPromptController>(NexusTerminalPromptController.ID) ?? undefined;
	}

	private widget: NexusTerminalPromptWidget | undefined;
	/** The run in flight, which is what the extension knows this by. */
	private run: string | undefined;
	/** What the last run offered, so a follow-up can be told what it is replacing. */
	private previous: string | undefined;
	private readonly history: string[];
	private readonly focused: IContextKey<boolean>;

	constructor(
		private readonly ctx: ITerminalContributionContext,
		@ICommandService private readonly commandService: ICommandService,
		@IStorageService private readonly storageService: IStorageService,
		@IContextKeyService contextKeyService: IContextKeyService,
	) {
		super();
		this.history = remembered(storageService);
		this.focused = NEXUS_TERMINAL_PROMPT_FOCUS.bindTo(contextKeyService);
	}

	override dispose(): void {
		this.stopRun();
		this.focused.reset();
		super.dispose();
	}

	// There is deliberately no `xtermReady`. The widget is made the first time somebody asks for
	// it, because most terminals in most windows are never asked, and a box built per terminal is a
	// box built per terminal whether or not anybody ever opens it.

	/** Opens the box over this terminal, or focuses the one already there. */
	start(): void {
		const widget = this.ensure();
		if (!widget) {
			return;
		}
		if (widget.visible) {
			widget.focus();
			return;
		}
		this.previous = undefined;
		widget.show();
		this.describe();
	}

	close(): void {
		this.stopRun();
		// A sentence half-typed and never sent goes into the history rather than nowhere - the box
		// closes for reasons that have nothing to do with the reader, and the up arrow has it back.
		const typed = this.widget?.instruction ?? '';
		if (typed.length > 0) {
			this.widget?.remember(typed);
			writeHistory(this.storageService, this.history);
		}
		this.widget?.hide();
		this.previous = undefined;
		this.ctx.instance.focus();
	}

	private ensure(): NexusTerminalPromptWidget | undefined {
		if (this.widget) {
			return this.widget;
		}
		const parent = this.ctx.instance.domElement;
		if (!parent) {
			return undefined;
		}
		const widget = this._register(new NexusTerminalPromptWidget(parent, {
			onSubmit: instruction => void this.submit(instruction),
			onCancel: () => this.cancel(),
			onInsert: () => this.put(false),
			onRun: () => this.put(true),
			onClose: () => this.close(),
			onGetModel: () => void this.commandService.executeCommand('nexus.modelLibrary.open').then(undefined, () => { }),
		}, this.history));
		this._register(widget.onDidFocus(() => this.focused.set(true)));
		this._register(widget.onDidBlur(() => this.focused.set(false)));
		this.widget = widget;
		return widget;
	}

	/** Which model would answer, asked once each time the box opens rather than assumed. */
	private describe(): void {
		this.commandService.executeCommand<INexusTerminalPromptModel>('nexusAi.terminalPrompt.describe').then(
			answer => {
				if (answer) {
					this.widget?.setModel(answer.model, answer.ready, answer.because);
				}
			},
			() => this.widget?.setModel('', false, localize('nexus.terminalPrompt.noPanel', "Nexus AI is not available in this window.")));
	}

	private async submit(instruction: string): Promise<void> {
		const widget = this.widget;
		if (!widget || this.run) {
			return;
		}
		widget.remember(instruction);
		writeHistory(this.storageService, this.history);
		widget.setPhase('running', localize('nexus.terminalPrompt.asking', "Asking the model…"));

		const id = `nexus-terminal-${nextRun++}`;
		this.run = id;
		waiting.set(id, this);

		const request: INexusTerminalPromptRequest = {
			id,
			shell: this.shellName(),
			cwd: this.ctx.instance.cwd,
			instruction,
			previous: this.previous,
		};

		let outcome: INexusTerminalPromptOutcome | undefined;
		try {
			outcome = await this.commandService.executeCommand<INexusTerminalPromptOutcome>('nexusAi.terminalPrompt.run', request);
		} catch (error) {
			outcome = { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
		waiting.delete(id);
		// The box may have closed, or moved on to another run, while the model was thinking.
		if (this.run !== id || !this.widget) {
			return;
		}
		this.run = undefined;

		if (!outcome?.ok || !outcome.command) {
			// Cleared, or the next attempt is told "you last answered X, that was not right" about a
			// command from before the reader changed the subject.
			this.previous = undefined;
			this.widget.setProblem(outcome?.error ?? localize('nexus.terminalPrompt.failed', "The model did not answer with a command."));
			this.widget.focus();
			return;
		}

		this.previous = outcome.command;
		// The note goes on before the command does, so the one draw that follows carries both -
		// and after `setPhase`, which clears the status the run put there.
		this.widget.setPhase('settled', outcome.note ?? '');
		this.widget.setCommand(outcome.command, outcome.runnable === true);
		this.widget.say(outcome.runnable
			? localize('nexus.terminalPrompt.ready', "{0}. Enter to put it on the command line, Ctrl+Enter to run it.", outcome.command)
			: localize('nexus.terminalPrompt.readyNoRun', "{0}. Enter to put it on the command line.", outcome.command));
		this.widget.focus();
	}

	/** A command as it arrives, drawn while the model is still writing it. */
	receive(id: string, command: string, runnable: boolean): void {
		if (this.run !== id) {
			return;
		}
		this.widget?.setCommand(command, runnable);
	}

	private cancel(): void {
		this.stopRun();
		this.widget?.setPhase('asking');
		this.widget?.focus();
	}

	private stopRun(): void {
		const id = this.run;
		if (!id) {
			return;
		}
		this.run = undefined;
		// Taken out here as well as when the run resolves: an extension host that has gone away
		// resolves nothing, and this map outlives the box.
		waiting.delete(id);
		void this.commandService.executeCommand('nexusAi.terminalPrompt.cancel', id).then(undefined, () => { });
	}

	/**
	 * The command, onto the line.
	 *
	 * `shouldExecute` is false for Insert and true for Run, and those are the only two callers -
	 * there is no third that decides for itself. The box closes either way, because a box still
	 * offering Insert over a line that already has the command on it is a second copy waiting to
	 * happen.
	 */
	private put(execute: boolean): void {
		const command = this.widget?.proposed;
		if (!command) {
			return;
		}
		this.widget?.hide();
		this.previous = undefined;
		void this.ctx.instance.sendText(command, execute);
		this.ctx.instance.focus();
	}

	/** What the shell is called, for the model. The path is not useful to it; the name is. */
	private shellName(): string {
		const executable = this.ctx.instance.shellLaunchConfig.executable ?? '';
		const name = executable.split(/[\\/]/).pop() ?? '';
		return name.replace(/\.exe$/i, '') || 'the shell';
	}
}

/**
 * The sentences asked before, read once for the window.
 *
 * One array, shared by every terminal: read per terminal, each wrote the whole of its own copy
 * back, and the second box to be used lost everything the first had remembered. The same bug the
 * bar in a file already had, and the same fix.
 */
function remembered(storageService: IStorageService): string[] {
	kept ??= readHistory(storageService);
	return kept;
}

let kept: string[] | undefined;

function readHistory(storageService: IStorageService): string[] {
	try {
		const raw = storageService.get(HISTORY_KEY, StorageScope.APPLICATION, '[]');
		const parsed: unknown = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed.filter((one): one is string => typeof one === 'string') : [];
	} catch {
		return [];
	}
}

/**
 * Kept at `MACHINE` rather than `USER`, as the bar in a file is.
 *
 * A prompt here quotes what somebody is doing on this machine - a host name, a container, a path
 * through their home directory - and this is a product that keeps things on the machine.
 */
function writeHistory(storageService: IStorageService, history: readonly string[]): void {
	storageService.store(HISTORY_KEY, JSON.stringify(history), StorageScope.APPLICATION, StorageTarget.MACHINE);
}
