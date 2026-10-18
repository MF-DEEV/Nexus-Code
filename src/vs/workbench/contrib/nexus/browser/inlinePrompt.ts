/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { toAction } from '../../../../base/common/actions.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { leaveWithExit, menuExit } from '../../../../base/browser/ui/nexusMotion/nexusMotion.js';
import { ICodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { IEditorContribution } from '../../../../editor/common/editorCommon.js';
import { EditorOption } from '../../../../editor/common/config/editorOptions.js';
import { Range } from '../../../../editor/common/core/range.js';
import { ITextModel } from '../../../../editor/common/model.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { INotificationService, Severity } from '../../../../platform/notification/common/notification.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { localize } from '../../../../nls.js';
import { NexusInlineEditController } from './inlineEditController.js';
import { NexusInlinePromptWidget } from './inlinePromptWidget.js';
import { above, below, codeIn, indentAt, linesFor, MOST_LINES, regionFor, tooMuch } from '../common/promptRegion.js';

// NEXUS PATCH: the gesture from a selection to a change.
//
// Everything after the sentence was already here - the change goes into the document, the lines it
// replaced sit in a zone above it, and Accept and Reject are on it. What was missing was the way in:
// there was no key, no box to type in, and no way for the editor to ask a model anything. This is
// that half, and it is deliberately the smaller half.
//
// Nothing in this file knows what a model is. It works out which lines the reader meant, hands the
// sentence and those lines to the extension, and puts back whatever text comes the other way. That
// is the same split the model library and the MCP window use, and it is what keeps the one file
// allowed to know about `localhost:11434` down in the extension where it belongs.

/** What the extension is asked. Neither side type-checks the other, so a test holds the shape. */
export interface INexusPromptRequest {
	readonly id: string;
	readonly resource: string;
	readonly language: string;
	/** The whole lines being replaced, or empty where this is an insertion. */
	readonly code: string;
	/** The indentation the reply has to land at. */
	readonly indent: string;
	readonly before: string;
	readonly after: string;
	readonly instruction: string;
	/** What the last attempt produced, where this is a follow-up about the same lines. */
	readonly previous?: string;
}

export interface INexusPromptOutcome {
	readonly ok: boolean;
	/** Why not, in the words the bar will show. */
	readonly error?: string;
}

export interface INexusPromptModel {
	readonly model: string;
	readonly ready: boolean;
	readonly because?: string;
}

/**
 * Lines and a sentence handed in rather than selected and typed: a quick fix on a problem the editor
 * already knows about, asking the bar to fix it. The lines are 1-based and inclusive, and are grown
 * to whole lines here whatever they say.
 */
export interface INexusPromptAsk {
	readonly resource: string;
	readonly startLine: number;
	readonly endLine: number;
	readonly instruction: string;
}

const HISTORY_KEY = 'nexus.inlinePrompt.history';

/**
 * Which controller is waiting on which request.
 *
 * The extension answers with a command rather than a callback - there is no other channel - and a
 * command reaches the window, not an editor. Two files being worked on at once is ordinary, so the
 * request's own id is what says which of them the text belongs to.
 */
const waiting = new Map<string, NexusInlinePromptController>();

/**
 * Counted for the window rather than for the editor.
 *
 * Two editors in a split each had a counter of their own starting at zero, so two runs begun in the
 * same millisecond minted the same id - and `waiting` is keyed on it, so one editor's answer was
 * written into the other's file while the first waited for text that never came.
 */
let nextRun = 0;

/** Text that has arrived for a request. Called from the command the extension pushes. */
export function deliver(id: string, code: string): void {
	waiting.get(id)?.receive(id, code);
}

interface Session {
	/** The file the bar is about. The editor may be showing another by the time it closes. */
	readonly model: ITextModel;
	/** The lines the bar was opened about, as they were then. */
	readonly range: Range;
	readonly code: string;
	readonly indent: string;
	readonly before: string;
	readonly after: string;
	/** What the last run put in the file, so a follow-up can be told what it is replacing. */
	previous?: string;
	/** The run in flight, which is what the extension knows this by. */
	run: string | undefined;
	/** Whether anything has been put in the document for this run yet. */
	opened: boolean;
}

export class NexusInlinePromptController extends Disposable implements IEditorContribution {

	static readonly ID = 'nexus.inlinePrompt';

	static get(editor: ICodeEditor): NexusInlinePromptController | null {
		return editor.getContribution<NexusInlinePromptController>(NexusInlinePromptController.ID);
	}

	private widget: NexusInlinePromptWidget | undefined;
	private session: Session | undefined;
	private readonly listeners = this._register(new DisposableStore());
	/** Shared for the window: two editors each keeping their own copy overwrote each other. */
	private readonly history: string[];
	/** True while this controller is the one writing, so its own edits do not read as somebody else's. */
	private writing = false;
	/** True while a run is being restarted, so the reject that clears the last one does not close the bar. */
	private restarting = false;

	constructor(
		private readonly editor: ICodeEditor,
		@ICommandService private readonly commandService: ICommandService,
		@IStorageService private readonly storageService: IStorageService,
		@INotificationService private readonly notificationService: INotificationService,
	) {
		super();
		this.history = remembered(storageService);
		this._register(this.editor.onDidChangeModel(() => this.close()));
	}

	override dispose(): void {
		this.close();
		super.dispose();
	}

	/**
	 * Opens the bar over whatever the reader has in front of them.
	 *
	 * With a selection, the region is that selection grown to whole lines - a change that starts in
	 * the middle of a line is one nobody can read, and the model is being asked to write code, not
	 * a fragment of one. With no selection it is the line the caret is on, which is what makes the
	 * gesture work without reaching for the mouse first; an empty line means there is nothing to
	 * rewrite and the model is asked to write something new there instead.
	 */
	start(): void {
		const model = this.editor.getModel();
		if (!model) {
			return;
		}
		const range = regionFor(model, this.editor.getSelection());
		if (this.session) {
			// Pressed again over the same lines - or while there is an answer in flight or on screen
			// - it is the box that is wanted. Pressed over a different selection it is a different
			// question, and a bar still bound to the lines it opened on would revert those and
			// rewrite them instead, with nothing on screen saying which lines it meant.
			if (this.session.run || this.session.opened || this.session.range.equalsRange(range)) {
				this.widget?.focus();
				// The caret has just jumped back to a bar sitting somewhere else in the file. Said,
				// rather than left to be worked out: selecting other lines and pressing the key again
				// is exactly what somebody does when they think nothing happened.
				if (this.session.opened && !this.session.range.equalsRange(range)) {
					this.widget?.setStatus(localize(
						'nexus.inlinePrompt.answerFirst',
						"Answer this change first, then ask about the other lines."));
				}
				return;
			}
			this.close();
		}

		if (tooMuch(model, range)) {
			// Refused before the region is emptied rather than after: `begin` takes the lines out of
			// the file the moment the question is sent, and a whole file taken out while a local
			// model reads a megabyte of it is not a thing to do and then apologise for.
			this.editor.focus();
			this.tooBig();
			return;
		}

		const widget = this.open(model, range, '');
		// A caret in every one of them, and only one region: said rather than left to be discovered
		// by watching two of the three places you meant go unchanged.
		if ((this.editor.getSelections()?.length ?? 1) > 1) {
			widget.setStatus(localize(
				'nexus.inlinePrompt.oneCursor',
				"Only the selection the caret is in is changed."));
		}
	}

	/**
	 * Opens the bar over lines somebody else chose, with a sentence somebody else wrote, and sends it.
	 *
	 * The way in for a quick fix on a problem: the lines are the function the problem sits in and the
	 * sentence is the problem itself, so there is nothing left for the reader to type and pressing
	 * Enter on a box that already says what they want would be a step for its own sake. Everything
	 * after the sentence is the same road Ctrl+K takes - the answer written into the file, Accept and
	 * Reject on the bar, a follow-up in the same box - because it is the same bar.
	 *
	 * Refused, and said, where it cannot happen: a file nobody may write to, and a file that is
	 * already carrying a change - this bar's, or one from the panel waiting on its floating pair.
	 * Asking over that change would throw it away without anybody having answered it, which is the
	 * one thing nothing here does on its own; and the lines chosen for this one were counted with it
	 * in the file, so once it was put back they would be the wrong lines.
	 */
	ask(startLine: number, endLine: number, instruction: string): boolean {
		const model = this.editor.getModel();
		const sentence = instruction.trim();
		if (!model || sentence.length === 0) {
			return false;
		}
		if (this.editor.getOption(EditorOption.readOnly)) {
			this.notificationService.notify({
				severity: Severity.Info,
				message: localize('nexus.inlinePrompt.readOnly', "This file is read-only here, so Nexus AI cannot fix it in place."),
			});
			return false;
		}
		const range = linesFor(model, startLine, endLine);
		if (this.session) {
			if (this.session.run || this.session.opened) {
				this.widget?.focus();
				this.widget?.setStatus(localize(
					'nexus.inlinePrompt.answerThisFirst',
					"Answer this change first."));
				return false;
			}
			// Open and idle, with at most a half-typed sentence in it - which `close` keeps for the
			// up arrow. The reader has just asked for something else.
			this.close();
		}
		// Somebody else's proposal - the panel's, or one of this bar's that was left to the floating
		// pair. The bar's own is the session's, answered on the bar above.
		if (NexusInlineEditController.get(this.editor)?.hasPending) {
			this.notificationService.notify({
				severity: Severity.Info,
				message: localize('nexus.inlinePrompt.pendingFirst', "Accept or reject the change already proposed in this file first."),
			});
			return false;
		}
		if (tooMuch(model, range)) {
			this.tooBig();
			return false;
		}
		this.open(model, range, sentence);
		void this.submit(sentence);
		return true;
	}

	/** The bar over `range`, with `instruction` in its box and nothing sent yet. */
	private open(model: ITextModel, range: Range, instruction: string): NexusInlinePromptWidget {
		this.session = {
			model,
			range,
			code: codeIn(model, range),
			indent: indentAt(model, range.startLineNumber),
			before: above(model, range.startLineNumber),
			after: below(model, range.endLineNumber),
			run: undefined,
			opened: false,
		};

		const widget = this.widget = new NexusInlinePromptWidget(this.editor, {
			onSubmit: instruction => this.submit(instruction),
			onCancel: () => this.cancel(),
			onAccept: () => this.accept(),
			onReject: () => this.reject(),
			onClose: () => this.close(),
			onGetModel: () => this.getModel(),
		}, this.history);
		widget.open(range.startLineNumber, instruction);
		this.watch();
		this.describe();
		return widget;
	}

	/**
	 * Too much to take out of the file at once, said where the reader is looking - with the number
	 * and with somewhere to go. "Select less" is not a limit anybody can act on, and a message with
	 * no way forward is a message people stop reading.
	 */
	private tooBig(): void {
		this.notificationService.notify({
			severity: Severity.Info,
			message: localize(
				'nexus.inlinePrompt.tooMuch',
				"Ctrl+K rewrites up to {0} lines at a time. Select fewer, or ask in the Nexus AI panel, which works a whole file at a time.",
				MOST_LINES),
			actions: {
				primary: [toAction({
					id: 'nexus.inlinePrompt.openPanel',
					label: localize('nexus.inlinePrompt.openPanel', "Open the Panel"),
					run: () => void this.commandService.executeCommand('nexusAi.chat.focus').then(undefined, () => { }),
				})],
			},
		});
	}

	/** Somewhere to go when nothing can answer: the library this product installs models from. */
	private getModel(): void {
		void this.commandService.executeCommand('nexus.modelLibrary.open').then(undefined, () => { });
	}

	/** Which model would answer, asked once each time the bar opens rather than assumed. */
	private describe(): void {
		this.commandService.executeCommand<INexusPromptModel>('nexusAi.inlinePrompt.describe').then(
			answer => {
				if (answer) {
					this.widget?.setModel(answer.model, answer.ready, answer.because);
				}
			},
			() => this.widget?.setModel('', false, localize('nexus.inlinePrompt.noPanel', "Nexus AI is not available in this window.")));
	}

	private async submit(instruction: string): Promise<void> {
		const session = this.session;
		const widget = this.widget;
		const model = this.editor.getModel();
		if (!session || !widget || !model || session.run) {
			return;
		}
		// A follow-up replaces the last attempt rather than being written on top of it, so what was
		// there before the bar opened goes back first. Its settling is this controller's own doing
		// and must not read as the reader having answered.
		this.undoRun();

		widget.remember(instruction);
		writeHistory(this.storageService, this.history);
		widget.setPhase('running', localize('nexus.inlinePrompt.asking', "Asking the model…"));

		const id = `nexus-prompt-${nextRun++}`;
		session.run = id;
		waiting.set(id, this);

		// The region empties now rather than when the first token lands: a gesture that does nothing
		// visible for two seconds is one people press twice.
		//
		// Under `restarting` for the same reason `undoRun` is, and this one was proven rather than
		// guessed: `begin` puts back any proposal already in this file - the panel's, or one of this
		// bar's own that the reader typed past and left to the floating toolbar - and that settling
		// reached the listener below, which closed the bar in the middle of its own submit. What was
		// left behind was the region emptied, a new proposal with no toolbar because the bar it
		// belonged to had gone, and a model still writing into a run nothing was listening for.
		this.restarting = true;
		this.writing = true;
		session.opened = NexusInlineEditController.get(this.editor)?.begin(session.range, { id, toolbar: false }) === true;
		this.writing = false;
		this.restarting = false;

		const request: INexusPromptRequest = {
			id,
			resource: model.uri.toString(),
			language: model.getLanguageId(),
			code: session.code,
			indent: session.indent,
			before: session.before,
			after: session.after,
			instruction,
			previous: session.previous,
		};

		let outcome: INexusPromptOutcome | undefined;
		try {
			outcome = await this.commandService.executeCommand<INexusPromptOutcome>('nexusAi.inlinePrompt.run', request);
		} catch (error) {
			outcome = { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
		waiting.delete(id);
		// The bar may have closed, or moved on to another run, while the model was thinking.
		if (this.session !== session || session.run !== id || !this.widget) {
			return;
		}
		session.run = undefined;

		if (!outcome?.ok) {
			this.undoRun();
			this.widget.setProblem(outcome?.error ?? localize('nexus.inlinePrompt.failed', "The model did not answer."));
			this.widget.focus();
			return;
		}

		const edits = NexusInlineEditController.get(this.editor);
		this.writing = true;
		edits?.settle();
		this.writing = false;
		const written = edits?.pendingRange;
		session.previous = written ? model.getValueInRange(written) : undefined;
		this.widget.setPhase('settled');
		this.widget.say(localize('nexus.inlinePrompt.done', "Change proposed. Alt+Enter to accept, Escape to reject."));
		this.widget.focus();
	}

	/** Text that has arrived for a run, put where the region was. */
	receive(id: string, code: string): void {
		const session = this.session;
		if (!session || session.run !== id || !session.opened) {
			return;
		}
		this.writing = true;
		NexusInlineEditController.get(this.editor)?.write(code);
		this.writing = false;
		// Said once. A line redrawn on every token that arrives is a line nobody can read, and it
		// takes the widget's whole layout round with it each time.
		this.widget?.setStatus(localize('nexus.inlinePrompt.writing', "Writing it…"));
	}

	private cancel(): void {
		const session = this.session;
		if (!session?.run) {
			return;
		}
		this.stopRun(session.run);
		session.run = undefined;
		this.undoRun();
		this.widget?.setPhase('asking', localize('nexus.inlinePrompt.stopped', "Stopped."));
		this.widget?.focus();
	}

	private stopRun(id: string): void {
		void this.commandService.executeCommand('nexusAi.inlinePrompt.cancel', id).then(undefined, () => { });
	}

	/** Puts the file back where the run found it, without that reading as an answer. */
	private undoRun(): void {
		const session = this.session;
		if (!session?.opened) {
			return;
		}
		this.restarting = true;
		this.writing = true;
		NexusInlineEditController.get(this.editor)?.reject();
		this.writing = false;
		this.restarting = false;
		session.opened = false;
	}

	private accept(): void {
		this.writing = true;
		NexusInlineEditController.get(this.editor)?.accept();
		this.writing = false;
		this.editor.focus();
	}

	private reject(): void {
		this.writing = true;
		NexusInlineEditController.get(this.editor)?.reject();
		this.writing = false;
		this.editor.focus();
	}

	/**
	 * Watches for the two things that make the bar wrong rather than merely stale: the change being
	 * answered in the file rather than on the bar, and somebody typing in the region it is about.
	 */
	private watch(): void {
		this.listeners.clear();
		const edits = NexusInlineEditController.get(this.editor);
		if (edits) {
			// The change was answered, and the bar comes down with it - whether that was its own
			// buttons, Alt+Enter with the caret back in the file, or the file being switched away
			// from. Nothing is reported to the extension from here: the edit controller already
			// says what settled, by the proposal's own id, on every one of those paths. Saying it
			// here as well would either say it twice or, on the path nobody was thinking about,
			// not at all.
			this.listeners.add(edits.onDidSettle(() => {
				if (!this.restarting) {
					this.close();
				}
			}));
		}
		this.listeners.add(this.editor.onDidChangeModelContent(event => {
			// Everything this controller writes is written with the flag up, so what is left is
			// somebody else's. The lines the bar recorded are a plain pair of numbers, so a change
			// at or above them makes those numbers wrong and the bar has to go - but a change
			// entirely *below* them moves nothing, and closing on that took the bar down for a
			// format-on-save or a language server's auto-import several hundred lines away, taking
			// the half-typed sentence with it.
			if (this.writing || !this.session) {
				return;
			}
			const below = this.session.range.endLineNumber;
			if (event.changes.every(one => one.range.startLineNumber > below)) {
				return;
			}
			this.close();
		}));
	}

	private close(): void {
		const session = this.session;
		if (session?.run) {
			this.stopRun(session.run);
			// Taken out here as well as when the run resolves: an extension host that has gone away
			// resolves nothing, and this map outlives the bar.
			waiting.delete(session.run);
		}
		this.listeners.clear();
		// A sentence half-typed and never sent goes into the history rather than nowhere. The bar
		// closes for reasons that have nothing to do with the reader - a save that reformatted the
		// file, another file opened - and losing what they had written to one of those is the kind
		// of thing people do not forgive twice. The up arrow has it back.
		const typed = this.widget?.instruction ?? '';
		if (typed.length > 0) {
			this.widget?.remember(typed);
			writeHistory(this.storageService, this.history);
		}
		// A change this bar was carrying but nobody answered keeps a way to be answered. Taking the
		// bar away and leaving the change in the buffer with no Accept anywhere is how a reader ends
		// up with a proposal they can only get rid of by undoing. Named by its own file, because the
		// commonest way for the bar to close is the reader opening another one - and only where
		// there is a session, since with none this would reach for whatever the editor happens to be
		// showing and promote a proposal the bar was never carrying.
		if (session) {
			this.writing = true;
			NexusInlineEditController.get(this.editor)?.showToolbar(session.model);
			this.writing = false;
		}
		// Gone at once, so the focus and everything asking whether the bar is open answer as before;
		// what fades back to 0.95 is a copy, as the terminal's bar does.
		const widget = this.widget;
		if (widget) {
			leaveWithExit(widget.domNode, () => widget.dispose(), copy => [menuExit(copy)]);
		}
		this.widget = undefined;
		this.session = undefined;
	}
}

/**
 * The sentences asked before, read once for the window.
 *
 * One array, shared by every editor: read per editor, each wrote the whole of its own copy back,
 * and the second bar to be used lost everything the first had remembered.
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

function writeHistory(storageService: IStorageService, history: readonly string[]): void {
	storageService.store(HISTORY_KEY, JSON.stringify(history), StorageScope.APPLICATION, StorageTarget.MACHINE);
}
