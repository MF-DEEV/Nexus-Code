/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, clearNode, getTotalHeight } from '../../../../base/browser/dom.js';
import { StandardKeyboardEvent } from '../../../../base/browser/keyboardEvent.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { KeyCode } from '../../../../base/common/keyCodes.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { ICodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { ZoneWidget } from '../../../../editor/contrib/zoneWidget/browser/zoneWidget.js';
import { EditorOption } from '../../../../editor/common/config/editorOptions.js';
import { localize } from '../../../../nls.js';

// NEXUS PATCH: the prompt bar. A line of code, a key, a sentence, a change - and nothing in the way.
//
// It is drawn in core because it cannot be drawn anywhere else. What it needs is a band of its own
// in the middle of a file, which is a view zone, and the extension API has no view zones - the same
// wall the inline edit widget and Node-Code both ran into. So the bar lives here and knows nothing
// about models: it collects a sentence, hands it over, and draws whatever comes back.
//
// It sits on a `ZoneWidget`, which is what the peek window and upstream's own inline chat sit on,
// and that matters for one specific reason: a zone's own dom node is placed by the editor but takes
// no clicks, so anything interactive has to be an overlay told where the zone went. ZoneWidget is
// exactly that pairing, already written and already carrying the reflow, the width and the sash.

/** What the bar is doing, which is the only thing that decides what it draws. */
export type PromptPhase = 'asking' | 'running' | 'settled';

export interface PromptHandlers {
	/** The sentence, as typed. */
	readonly onSubmit: (instruction: string) => void;
	/** Escape while an answer is arriving. */
	readonly onCancel: () => void;
	readonly onAccept: () => void;
	readonly onReject: () => void;
	/** Escape with nothing pending, or a click on the close button. */
	readonly onClose: () => void;
	/** Somewhere to go when nothing can answer the question at all. */
	readonly onGetModel: () => void;
}

/** How many sentences are remembered, and offered back on the up arrow. */
const HISTORY = 25;

export class NexusInlinePromptWidget extends ZoneWidget {

	private input!: HTMLTextAreaElement;
	private body!: HTMLElement;
	private icon!: HTMLElement;
	private modelName!: HTMLElement;
	private foot!: HTMLElement;
	private announcer!: HTMLElement;

	private phase: PromptPhase = 'asking';
	private status = '';
	private problem = false;
	private ready = true;

	/** Where in the remembered sentences the up arrow has walked to, and what was typed before it. */
	private walked = -1;
	private draft = '';

	constructor(
		editor: ICodeEditor,
		private readonly handlers: PromptHandlers,
		private readonly history: string[],
	) {
		super(editor, {
			showArrow: false,
			showFrame: false,
			// Otherwise the container is marked aria-hidden, and the one thing in it is a text box.
			isAccessible: true,
			// The reader chose these lines. Taking the selection off them to put it on the widget is
			// how the region they asked about stops being the region that changes.
			keepEditorSelection: true,
			className: 'nexus-prompt-zone',
		});
		this.create();
	}

	protected _fillContainer(container: HTMLElement): void {
		container.classList.add('nexus-prompt');
		this.body = append(container, $('.nexus-prompt-body'));

		const row = append(this.body, $('.nexus-prompt-row'));
		this.icon = append(row, $('.nexus-prompt-icon'));

		this.input = append(row, $('textarea.nexus-prompt-input')) as HTMLTextAreaElement;
		this.input.rows = 1;
		this.input.spellcheck = false;
		this.input.setAttribute('aria-label', localize('nexus.inlinePrompt.label', "Describe the change you want here"));

		this.modelName = append(row, $('.nexus-prompt-model'));

		this.foot = append(this.body, $('.nexus-prompt-foot'));
		// Said once, when there is something to say. A region that is redrawn on every token read
		// out on every token is worse than one that is never read out at all.
		this.announcer = append(this.body, $('.nexus-prompt-announcer'));
		this.announcer.setAttribute('aria-live', 'polite');

		this._disposables.add(addDisposableListener(this.input, 'keydown', event => this.onKey(new StandardKeyboardEvent(event))));
		this._disposables.add(addDisposableListener(this.input, 'input', () => { this.walked = -1; this.grow(); }));
		this.draw();
	}

	/** Puts the bar above the line the change starts on, and the caret in it. */
	open(startLine: number, instruction: string): void {
		this.input.value = instruction;
		this.phase = 'asking';
		this.walked = -1;
		this.draw();
		// One line above the region, so the bar sits between the code above and the code it is
		// about. Line zero is what puts it above the very first line of a file, and the editor
		// takes it: nothing here reads that position back.
		this.show({ lineNumber: startLine - 1, column: 1 }, this.linesNeeded());
		this.focus();
	}

	focus(): void {
		this.input.focus();
		this.input.setSelectionRange(this.input.value.length, this.input.value.length);
	}

	get instruction(): string {
		return this.input.value.trim();
	}

	/** What the bar is doing. Everything drawn follows from this and nothing else. */
	setPhase(phase: PromptPhase, status = ''): void {
		// The sentence that was asked is answered; what the box is for now is the next one. Left in
		// place it reads as a box that has not been sent, under a placeholder saying "Follow up…",
		// and Enter re-asks the same thing. The up arrow still has it.
		if (phase === 'settled') {
			this.input.value = '';
			this.walked = -1;
		}
		this.phase = phase;
		this.status = status;
		this.problem = false;
		this.draw();
	}

	/** The line under the box, changed without anything else moving. */
	setStatus(status: string): void {
		if (this.status === status && !this.problem) {
			return;
		}
		this.status = status;
		this.problem = false;
		this.draw();
	}

	/** Something went wrong, in the words the reader gets. Puts the bar back to asking. */
	setProblem(because: string): void {
		this.phase = 'asking';
		this.status = because;
		this.problem = true;
		this.draw();
		this.say(because);
	}

	/** Which model would answer, and whether anything can. */
	setModel(model: string, ready: boolean, because?: string): void {
		this.ready = ready;
		this.modelName.textContent = model;
		this.modelName.title = ready
			? localize('nexus.inlinePrompt.answering', "{0} answers here", model)
			: because ?? '';
		if (!ready && because) {
			this.status = because;
			this.problem = true;
		}
		this.draw();
	}

	/** Says it once, for a reader who is not watching the file. */
	say(what: string): void {
		this.announcer.textContent = what;
	}

	/** Keeps the sentence, for the up arrow next time. */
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
		this.icon.className = `nexus-prompt-icon ${ThemeIcon.asClassName(running ? Codicon.loading : Codicon.sparkle)}`;
		this.icon.classList.toggle('codicon-modifier-spin', running);
		this.input.readOnly = running;
		this.input.placeholder = this.placeholder();

		clearNode(this.foot);
		if (this.status) {
			const status = append(this.foot, $('.nexus-prompt-status'));
			status.textContent = this.status;
			status.classList.toggle('is-problem', this.problem);
		}
		const keys = append(this.foot, $('.nexus-prompt-keys'));
		// The order matters. Asked last, a `describe` that answers late with nothing available would
		// replace Stop on a run that is going, or Accept and Reject on a change already in the file,
		// leaving a proposal whose only answer is a key pressed blind.
		if (!this.ready && this.phase === 'asking') {
			// A box that swallows Enter and explains why in small print underneath is a dead end.
			// The sentence stays; what is added is the way out of it.
			this.button(keys, localize('nexus.inlinePrompt.getModel', "Get a Model"), '', true, () => this.handlers.onGetModel());
		} else if (this.phase === 'settled') {
			this.button(keys, localize('nexus.inlinePrompt.accept', "Accept"), 'Alt+Enter', true, () => this.handlers.onAccept());
			this.button(keys, localize('nexus.inlinePrompt.reject', "Reject"), 'Esc', false, () => this.handlers.onReject());
			append(keys, $('span.nexus-prompt-hint', undefined,
				localize('nexus.inlinePrompt.followUp', "or say what to change and press Enter")));
		} else if (running) {
			this.button(keys, localize('nexus.inlinePrompt.stop', "Stop"), 'Esc', false, () => this.handlers.onCancel());
		} else {
			append(keys, $('span.nexus-prompt-hint', undefined,
				localize('nexus.inlinePrompt.send', "Enter to send · Shift+Enter for a new line · Esc to close")));
		}
		this.grow();
	}

	private placeholder(): string {
		switch (this.phase) {
			case 'running':
				return localize('nexus.inlinePrompt.working', "Writing it…");
			case 'settled':
				return localize('nexus.inlinePrompt.again', "Follow up…");
			default:
				return localize('nexus.inlinePrompt.ask', "What should this code do?");
		}
	}

	private button(parent: HTMLElement, label: string, key: string, primary: boolean, run: () => void): void {
		const button = append(parent, $(`button.nexus-prompt-button${primary ? '.is-primary' : ''}`));
		button.textContent = label;
		if (key) {
			append(button, $('span.nexus-prompt-key', undefined, key));
		}
		button.onclick = () => run();
	}

	private onKey(event: StandardKeyboardEvent): void {
		if (event.keyCode === KeyCode.Escape) {
			event.preventDefault();
			event.stopPropagation();
			if (this.phase === 'running') {
				this.handlers.onCancel();
			} else if (this.phase === 'settled') {
				this.handlers.onReject();
			} else {
				this.handlers.onClose();
			}
			return;
		}

		if (event.keyCode === KeyCode.Enter) {
			// Shift+Enter is a new line and nothing else: an instruction long enough to need one is
			// exactly the kind worth writing.
			if (event.shiftKey) {
				return;
			}
			event.preventDefault();
			event.stopPropagation();
			if (event.altKey || event.ctrlKey || event.metaKey) {
				if (this.phase === 'settled') {
					this.handlers.onAccept();
				}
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

		if (event.keyCode === KeyCode.Backspace && event.altKey && event.shiftKey) {
			event.preventDefault();
			event.stopPropagation();
			if (this.phase === 'settled') {
				this.handlers.onReject();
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
	 * Only from the end of the box, and only while it holds one line: the same key has to go on
	 * moving the caret through an instruction somebody is still writing, or a two-line prompt
	 * becomes uneditable.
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

	/** Follows the text as it is typed, up to the point where it would take over the file. */
	private grow(): void {
		this.input.style.height = 'auto';
		this.input.style.height = `${Math.min(this.input.scrollHeight, MOST_INPUT_PX)}px`;
		this._relayout(this.linesNeeded(), true);
	}

	private linesNeeded(): number {
		const lineHeight = this.editor.getOption(EditorOption.lineHeight);
		const height = getTotalHeight(this.body) || FALLBACK_PX;
		return Math.max(2, Math.ceil((height + ZONE_PADDING_PX) / lineHeight));
	}

	protected override _doLayout(): void {
		// The width is the editor's; nothing here has a second opinion about it.
	}
}

/** As tall as the box may grow before it starts scrolling instead. */
const MOST_INPUT_PX = 140;
/** Room for the widget's own border and padding, which are not in the body's measured height. */
const ZONE_PADDING_PX = 14;
/** What to reserve before the body has ever been measured. */
const FALLBACK_PX = 56;
