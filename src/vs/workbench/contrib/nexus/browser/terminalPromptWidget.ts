/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, clearNode, IFocusTracker, trackFocus } from '../../../../base/browser/dom.js';
import { StandardKeyboardEvent } from '../../../../base/browser/keyboardEvent.js';
import { leaveWithExit, menuExit } from '../../../../base/browser/ui/nexusMotion/nexusMotion.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { KeyCode } from '../../../../base/common/keyCodes.js';
import { Disposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { localize } from '../../../../nls.js';

// NEXUS PATCH: the same gesture as the prompt bar in a file, in the terminal.
//
// A box over the terminal, a sentence, and a command on the command line. It is drawn here for the
// same reason everything else in this folder is: an extension paints inside its own view and
// nowhere near the terminal, so an overlay on the terminal is core's to draw or nobody's.
//
// It is not a `ZoneWidget`, because there is no editor to hang one on - it is a plain absolutely
// positioned element inside the terminal's own dom node, which is exactly where upstream's terminal
// chat puts its own widget and for the same reason.
//
// The one rule that is not shared with the bar in the file: **what comes back is never run.** In a
// file a proposal sits in the buffer under Accept and Reject and one Ctrl+Z takes it back. On a
// command line there is no undo, so the default answer here is Insert - the command lands on the
// line and the reader presses Enter themselves, having read it. Run exists, on a key of its own,
// and is withheld entirely from a command the safety check refuses.

export type TerminalPromptPhase = 'asking' | 'running' | 'settled';

export interface TerminalPromptHandlers {
	readonly onSubmit: (instruction: string) => void;
	/** Escape while an answer is arriving. */
	readonly onCancel: () => void;
	/** Put it on the command line without running it. */
	readonly onInsert: () => void;
	readonly onRun: () => void;
	/** Escape with nothing pending, or a click on the close button. */
	readonly onClose: () => void;
	readonly onGetModel: () => void;
}

/** How many sentences are remembered, and offered back on the up arrow. */
const HISTORY = 25;

/** As tall as the box may grow before it starts scrolling instead. */
const MOST_INPUT_PX = 120;

export class NexusTerminalPromptWidget extends Disposable {

	private readonly container: HTMLElement;
	private readonly input: HTMLTextAreaElement;
	private readonly icon: HTMLElement;
	private readonly modelName: HTMLElement;
	private readonly preview: HTMLElement;
	private readonly foot: HTMLElement;
	private readonly announcer: HTMLElement;
	private readonly tracker: IFocusTracker;

	private phase: TerminalPromptPhase = 'asking';
	private status = '';
	private problem = false;
	private ready = true;
	private command = '';
	/** Whether Run may be offered at all, which the safety check decides and this only draws. */
	private runnable = false;

	/** Where in the remembered sentences the up arrow has walked to, and what was typed before it. */
	private walked = -1;
	private draft = '';

	constructor(
		parent: HTMLElement,
		private readonly handlers: TerminalPromptHandlers,
		private readonly history: string[],
	) {
		super();
		this.container = append(parent, $('.nexus-terminal-prompt'));
		this.container.style.display = 'none';

		const body = append(this.container, $('.nexus-terminal-prompt-body'));
		const row = append(body, $('.nexus-terminal-prompt-row'));
		this.icon = append(row, $('.nexus-terminal-prompt-icon'));

		this.input = append(row, $('textarea.nexus-terminal-prompt-input')) as HTMLTextAreaElement;
		this.input.rows = 1;
		this.input.spellcheck = false;
		this.input.setAttribute('aria-label', localize('nexus.terminalPrompt.label', "Describe the command you want here"));

		this.modelName = append(row, $('.nexus-terminal-prompt-model'));

		this.preview = append(body, $('code.nexus-terminal-prompt-command'));
		this.preview.style.display = 'none';

		this.foot = append(body, $('.nexus-terminal-prompt-foot'));
		// Said once, when there is something to say. A region redrawn on every token read out on
		// every token is worse than one that is never read out at all.
		this.announcer = append(body, $('.nexus-terminal-prompt-announcer'));
		this.announcer.setAttribute('aria-live', 'polite');

		this._register(addDisposableListener(this.input, 'keydown', event => this.onKey(new StandardKeyboardEvent(event))));
		this._register(addDisposableListener(this.input, 'input', () => { this.walked = -1; this.grow(); }));
		this.tracker = this._register(trackFocus(this.container));
		// The box outlives nothing here - the terminal's dom node is its parent and goes with it -
		// but a contribution may be disposed on its own, and a text box left behind over a live
		// terminal takes clicks that were meant for the shell.
		this._register(toDisposable(() => this.container.remove()));
		this.draw();
	}

	get onDidFocus() { return this.tracker.onDidFocus; }
	get onDidBlur() { return this.tracker.onDidBlur; }

	get visible(): boolean {
		return this.container.style.display !== 'none';
	}

	get instruction(): string {
		return this.input.value.trim();
	}

	get proposed(): string {
		return this.command;
	}

	show(): void {
		this.input.value = '';
		this.phase = 'asking';
		this.walked = -1;
		this.command = '';
		this.container.style.display = '';
		this.draw();
		this.focus();
	}

	hide(): void {
		// Hidden at once, so `visible` and the focus answer as before; what fades is a copy.
		if (this.container.style.display !== 'none') {
			leaveWithExit(this.container, () => { this.container.style.display = 'none'; }, copy => [menuExit(copy)]);
		}
		this.input.value = '';
		this.command = '';
		this.phase = 'asking';
		this.status = '';
		this.problem = false;
	}

	focus(): void {
		this.input.focus();
		this.input.setSelectionRange(this.input.value.length, this.input.value.length);
	}

	/** What the bar is doing. Everything drawn follows from this and nothing else. */
	setPhase(phase: TerminalPromptPhase, status = ''): void {
		// The sentence that was asked is answered; what the box is for now is the next one. Left in
		// place it reads as a box that has not been sent, and Enter re-asks the same thing.
		if (phase === 'settled') {
			this.input.value = '';
			this.walked = -1;
		}
		if (phase !== 'settled') {
			this.command = '';
		}
		this.phase = phase;
		this.status = status;
		this.problem = false;
		this.draw();
	}

	/** What has arrived so far, drawn as it arrives. */
	setCommand(command: string, runnable: boolean): void {
		this.command = command;
		this.runnable = runnable;
		this.draw();
	}

	/** Something went wrong, in the words the reader gets. Puts the bar back to asking. */
	setProblem(because: string): void {
		this.phase = 'asking';
		this.command = '';
		this.status = because;
		this.problem = true;
		this.draw();
		this.say(because);
	}

	setModel(model: string, ready: boolean, because?: string): void {
		this.ready = ready;
		this.modelName.textContent = model;
		this.modelName.title = ready
			? localize('nexus.terminalPrompt.answering', "{0} answers here", model)
			: because ?? '';
		// Only while the box is still asking. `describe` is fired when the box opens and answers
		// whenever it answers, and unconditionally this replaced "Asking the model…" on a run
		// already going, or the "Insert only - Nexus will not offer to run this" note on a command
		// already on screen. The button ordering in `draw` guards the buttons; this guards the line
		// underneath them.
		if (!ready && because && this.phase === 'asking') {
			this.status = because;
			this.problem = true;
		}
		this.draw();
	}

	say(what: string): void {
		this.announcer.textContent = what;
	}

	remember(instruction: string): void {
		const at = this.history.indexOf(instruction);
		if (at >= 0) {
			this.history.splice(at, 1);
		}
		this.history.unshift(instruction);
		this.history.length = Math.min(this.history.length, HISTORY);
	}

	private draw(): void {
		const running = this.phase === 'running';
		this.icon.className = `nexus-terminal-prompt-icon ${ThemeIcon.asClassName(running ? Codicon.loading : Codicon.sparkle)}`;
		this.icon.classList.toggle('codicon-modifier-spin', running);
		this.input.readOnly = running;
		this.input.placeholder = this.placeholder();

		// Drawn while it is still arriving as well as after: on this machine a local model takes
		// about a second for a command, and a box that shows nothing for that second reads as one
		// that swallowed the question.
		this.preview.textContent = this.command;
		this.preview.style.display = this.command ? '' : 'none';

		clearNode(this.foot);
		if (this.status) {
			const status = append(this.foot, $('.nexus-terminal-prompt-status'));
			status.textContent = this.status;
			status.classList.toggle('is-problem', this.problem);
		}
		const keys = append(this.foot, $('.nexus-terminal-prompt-keys'));
		// The order matters, and it is the same order the bar in a file uses: a late `describe`
		// answering with nothing available must not replace Stop on a run that is going, or the
		// answer on a command already proposed.
		if (!this.ready && this.phase === 'asking') {
			this.button(keys, localize('nexus.terminalPrompt.getModel', "Get a Model"), '', true, () => this.handlers.onGetModel());
		} else if (this.phase === 'settled' && this.command) {
			// Insert is the primary and Run is not, which is the whole safety argument of this
			// widget expressed as which button is which colour.
			this.button(keys, localize('nexus.terminalPrompt.insert', "Insert"), 'Enter', true, () => this.handlers.onInsert());
			if (this.runnable) {
				this.button(keys, localize('nexus.terminalPrompt.run', "Run"), 'Ctrl+Enter', false, () => this.handlers.onRun());
			}
			this.button(keys, localize('nexus.terminalPrompt.discard', "Discard"), 'Esc', false, () => this.handlers.onClose());
		} else if (running) {
			this.button(keys, localize('nexus.terminalPrompt.stop', "Stop"), 'Esc', false, () => this.handlers.onCancel());
		} else {
			append(keys, $('span.nexus-terminal-prompt-hint', undefined,
				localize('nexus.terminalPrompt.send', "Enter to send · Esc to close")));
		}
		this.grow();
	}

	private placeholder(): string {
		switch (this.phase) {
			case 'running':
				return localize('nexus.terminalPrompt.working', "Writing it…");
			case 'settled':
				return localize('nexus.terminalPrompt.again', "Say what to change…");
			default:
				return localize('nexus.terminalPrompt.ask', "What should this command do?");
		}
	}

	private button(parent: HTMLElement, label: string, key: string, primary: boolean, run: () => void): void {
		const button = append(parent, $(`button.nexus-terminal-prompt-button${primary ? '.is-primary' : ''}`));
		button.textContent = label;
		if (key) {
			append(button, $('span.nexus-terminal-prompt-key', undefined, key));
		}
		button.onclick = () => run();
	}

	/**
	 * Every key this box handles is stopped here.
	 *
	 * Not merely for tidiness: the terminal is underneath, and a key that reaches it is typed into
	 * somebody's shell. Escape in particular - unstopped it is `^[` on the command line, under a
	 * widget the reader thinks they just closed.
	 */
	private onKey(event: StandardKeyboardEvent): void {
		if (event.keyCode === KeyCode.Escape) {
			event.preventDefault();
			event.stopPropagation();
			if (this.phase === 'running') {
				this.handlers.onCancel();
			} else {
				this.handlers.onClose();
			}
			return;
		}

		if (event.keyCode === KeyCode.Enter) {
			event.preventDefault();
			event.stopPropagation();
			if (event.shiftKey) {
				// A shell command long enough to want a second line is one worth writing out.
				const at = this.input.selectionStart;
				this.input.value = `${this.input.value.slice(0, at)}\n${this.input.value.slice(this.input.selectionEnd)}`;
				this.input.setSelectionRange(at + 1, at + 1);
				this.grow();
				return;
			}
			if (event.ctrlKey || event.metaKey) {
				if (this.phase === 'settled' && this.command) {
					if (this.runnable) {
						this.handlers.onRun();
					} else {
						// Pressed anyway, which is what anybody does when they have read the reason
						// and want the key to do something. Said again rather than swallowed - the
						// same answer the `!ready` branch below gives, for the same situation.
						this.problem = true;
						this.draw();
						this.say(this.status);
					}
				}
				return;
			}
			// A command on screen and an empty box: Enter is the answer to what is on screen. A
			// command on screen and something typed: that is a follow-up about the same request.
			if (this.phase === 'settled' && this.command && this.instruction.length === 0) {
				this.handlers.onInsert();
				return;
			}
			if (!this.ready) {
				// Pressed anyway, which is what anybody does when a box takes typing. The reason is
				// already under it; this is what makes the keystroke answer rather than vanish.
				this.problem = true;
				this.draw();
				this.say(this.status);
				return;
			}
			if (this.phase !== 'running' && this.instruction.length > 0) {
				this.handlers.onSubmit(this.instruction);
			}
			return;
		}

		if (event.keyCode === KeyCode.UpArrow || event.keyCode === KeyCode.DownArrow) {
			this.walk(event);
		}
	}

	/**
	 * The sentences already asked, on the up arrow.
	 *
	 * Only while the box holds one line: the same key has to go on moving the caret through an
	 * instruction somebody is still writing.
	 */
	private walk(event: StandardKeyboardEvent): void {
		if (this.history.length === 0 || this.input.value.includes('\n')) {
			return;
		}
		const up = event.keyCode === KeyCode.UpArrow;
		if (up && this.walked === -1) {
			this.draft = this.input.value;
		}
		const next = up ? this.walked + 1 : this.walked - 1;
		if (next >= this.history.length || next < -1) {
			return;
		}
		event.preventDefault();
		event.stopPropagation();
		this.walked = next;
		this.input.value = next === -1 ? this.draft : this.history[next];
		this.focus();
		this.grow();
	}

	private grow(): void {
		this.input.style.height = 'auto';
		this.input.style.height = `${Math.min(this.input.scrollHeight, MOST_INPUT_PX)}px`;
	}
}
