/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// NEXUS PATCH

import { $, addDisposableListener, addStandardDisposableListener, clearNode, EventType, isHTMLElement } from '../../../../base/browser/dom.js';
import { IKeyboardEvent } from '../../../../base/browser/keyboardEvent.js';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { ILayoutService } from '../../../../platform/layout/browser/layoutService.js';
import { removeOverlay } from './nexusOverlay.js';

// Everything this conversation has done to the workspace, in one window.
//
// The diffs are not here. A diff belongs in the editor's own multi-file diff, which knows how to
// fold what did not change and how to revert one hunk; this window is the thing that editor cannot
// be - a list of the questions asked, in order, each with what it changed and a way back to before
// it. Review from a row opens the diff; the two surfaces answer different questions.
//
// It is drawn in core because it cannot be drawn anywhere else. An extension paints inside its own
// view and nowhere near the rest of the window, so a window over the workbench is core's to draw or
// nobody's - the same reason the model library lives here, and this follows its shape exactly:
// mounted in the active container, its own focus trap (the workbench Dialog rebuilds focus order
// from its own inputs and buttons, which a list of turns is not), a store for the chrome and a
// store torn down on every redraw, and the focus put back where it came from on the way out.
//
// The split is the one the library already uses: the extension owns the state and pushes it, core
// draws it and answers with intents. Neither side type-checks the other, so tests hold the wire.

export interface INexusSessionFile {
	readonly path: string;
	readonly added: number;
	readonly removed: number;
	readonly created?: boolean;
	/** Why no copy of this file was kept, where none was. */
	readonly omitted?: string;
}

export interface INexusSessionTurn {
	/** What the checkpoint is filed under. Sent straight back with any intent about this row. */
	readonly turn: string;
	readonly title: string;
	readonly takenAt: number;
	/** open | partial | undone | stale - the same four the panel draws. */
	readonly state: string;
	readonly said: string;
	readonly added: string;
	readonly removed: string;
	readonly why: string;
	readonly files: readonly INexusSessionFile[];
	readonly canReview: boolean;
	readonly canUndo: boolean;
	readonly canRedo: boolean;
}

export interface INexusSessionState {
	readonly title: string;
	readonly said: string;
	readonly added: string;
	readonly removed: string;
	readonly turns: readonly INexusSessionTurn[];
	readonly canReview: boolean;
	readonly canUndo: boolean;
	/** Said in place of the list where there is no list: no folder, nothing changed, kept turned off. */
	readonly empty?: string;
}

/** What a row's buttons ask for. The extension owns every one of these. */
const REVIEW_TURN = 'nexusAi.session.reviewTurn';
const UNDO_TURN = 'nexusAi.session.undoTurn';
const REDO_TURN = 'nexusAi.session.redoTurn';
const REVIEW_ALL = 'nexusAi.session.reviewAll';
const UNDO_ALL = 'nexusAi.session.undoAll';
const OPENED = 'nexusAi.session.opened';
const CLOSED = 'nexusAi.session.closed';

export class NexusSessionChanges extends Disposable {

	private block: HTMLElement | undefined;
	private box: HTMLElement | undefined;
	private list: HTMLElement | undefined;
	private summary: HTMLElement | undefined;
	private readonly whileOpen = this._register(new DisposableStore());
	/** Torn down and rebuilt with the list on every draw, unlike the listeners on the chrome. */
	private readonly whileDrawn = this._register(new DisposableStore());
	private chrome: HTMLElement[] = [];
	private inList: HTMLElement[] = [];
	private returnFocusTo: HTMLElement | undefined;

	constructor(
		@ILayoutService private readonly layoutService: ILayoutService,
		@ICommandService private readonly commandService: ICommandService,
	) {
		super();
	}

	get isOpen(): boolean {
		return !!this.block;
	}

	async show(): Promise<void> {
		if (this.block) {
			this.box?.focus();
			return;
		}
		const container = this.layoutService.activeContainer;
		const active = container.ownerDocument.activeElement;
		this.returnFocusTo = isHTMLElement(active) ? active : undefined;
		this.build(container);
		// Pulled rather than pushed, so the window opens on what is true now rather than on
		// whatever was last sent to a window that was not there.
		const state = await this.commandService.executeCommand<INexusSessionState>(OPENED);
		if (state && this.block) {
			this.draw(state);
		}
	}

	update(state: INexusSessionState): void {
		if (this.block) {
			this.draw(state);
		}
	}

	private build(container: HTMLElement): void {
		const block = this.block = container.appendChild($('.nexus-session-block'));
		const box = this.box = block.appendChild($('.nexus-session'));
		box.setAttribute('role', 'dialog');
		box.setAttribute('aria-modal', 'true');
		box.setAttribute('aria-label', localize('nexus.session.label', "Changes in this conversation"));
		box.tabIndex = -1;

		const head = box.appendChild($('.nexus-session-head'));
		const title = head.appendChild($('h2.nexus-session-title'));
		title.textContent = localize('nexus.session.title', "Changes in This Conversation");
		this.summary = head.appendChild($('span.nexus-session-summary'));

		const close = head.appendChild($('button.nexus-session-close.codicon.codicon-close'));
		close.title = localize('nexus.session.close', "Close");
		close.setAttribute('aria-label', localize('nexus.session.close', "Close"));

		this.list = box.appendChild($('.nexus-session-list'));

		const foot = box.appendChild($('.nexus-session-foot'));
		const reviewAll = foot.appendChild($('button.nexus-session-button'));
		reviewAll.textContent = localize('nexus.session.reviewAll', "Review All Changes");
		const undoAll = foot.appendChild($('button.nexus-session-button.is-undo'));
		undoAll.textContent = localize('nexus.session.undoAll', "Undo Everything");

		this.whileOpen.add(addDisposableListener(close, EventType.CLICK, () => this.hide()));
		this.whileOpen.add(addDisposableListener(reviewAll, EventType.CLICK, () => this.ask(REVIEW_ALL)));
		this.whileOpen.add(addDisposableListener(undoAll, EventType.CLICK, () => this.ask(UNDO_ALL)));
		this.whileOpen.add(addDisposableListener(block, EventType.MOUSE_DOWN, event => {
			if (event.target === block) {
				this.hide();
			}
		}));
		this.whileOpen.add(addStandardDisposableListener(box, EventType.KEY_DOWN, event => this.onKeyDown(event)));
		this.whileOpen.add(addDisposableListener(this.list, EventType.CLICK, event => this.onListClick(event)));

		this.chrome = [close, reviewAll, undoAll];
		box.focus();
	}

	private draw(state: INexusSessionState): void {
		const list = this.list;
		if (!list || !this.summary) {
			return;
		}
		this.whileDrawn.clear();
		clearNode(list);
		this.inList = [];

		this.summary.textContent = state.said
			? [state.said, state.added, state.removed].filter(Boolean).join(' ')
			: '';

		if (state.turns.length === 0) {
			const empty = list.appendChild($('.nexus-session-empty'));
			empty.textContent = state.empty ?? localize('nexus.session.nothing', "Nothing has been changed in this conversation.");
			this.setEnabled(this.chrome[1], false);
			this.setEnabled(this.chrome[2], false);
			return;
		}
		this.setEnabled(this.chrome[1], state.canReview);
		this.setEnabled(this.chrome[2], state.canUndo);

		// Newest first: the thing somebody came here to undo is nearly always the last one.
		for (const turn of [...state.turns].reverse()) {
			this.drawTurn(list, turn);
		}
	}

	private drawTurn(list: HTMLElement, turn: INexusSessionTurn): void {
		const row = list.appendChild($(`.nexus-session-turn.is-${turn.state}`));
		row.setAttribute('role', 'group');

		const head = row.appendChild($('.nexus-session-turn-head'));
		const asked = head.appendChild($('span.nexus-session-asked'));
		asked.textContent = turn.title;
		const when = head.appendChild($('span.nexus-session-when'));
		when.textContent = timeOf(turn.takenAt);

		const counts = row.appendChild($('.nexus-session-counts'));
		const said = counts.appendChild($('span.nexus-session-said'));
		said.textContent = turn.said;
		if (turn.added) {
			counts.appendChild($('span.nexus-session-added')).textContent = turn.added;
		}
		if (turn.removed) {
			counts.appendChild($('span.nexus-session-removed')).textContent = turn.removed;
		}

		const files = row.appendChild($('.nexus-session-files'));
		for (const file of turn.files) {
			const one = files.appendChild($('.nexus-session-file'));
			const name = one.appendChild($('span.nexus-session-path'));
			name.textContent = file.path;
			if (file.created) {
				one.appendChild($('span.nexus-session-new')).textContent = localize('nexus.session.new', "new");
			}
			if (file.omitted) {
				const note = one.appendChild($('span.nexus-session-omitted'));
				note.textContent = file.omitted;
			} else {
				if (file.added > 0) {
					one.appendChild($('span.nexus-session-added')).textContent = `+${file.added}`;
				}
				if (file.removed > 0) {
					one.appendChild($('span.nexus-session-removed')).textContent = `-${file.removed}`;
				}
			}
		}

		if (turn.why) {
			row.appendChild($('.nexus-session-why')).textContent = turn.why;
		}

		const actions = row.appendChild($('.nexus-session-actions'));
		if (turn.canReview) {
			this.action(actions, localize('nexus.session.review', "Review"), REVIEW_TURN, turn.turn);
		}
		if (turn.canUndo) {
			this.action(actions, localize('nexus.session.undo', "Put Back"), UNDO_TURN, turn.turn);
		}
		if (turn.canRedo) {
			this.action(actions, localize('nexus.session.redo', "Redo"), REDO_TURN, turn.turn);
		}
	}

	private action(host: HTMLElement, label: string, command: string, turn: string): void {
		const button = host.appendChild($('button.nexus-session-button'));
		button.textContent = label;
		button.setAttribute('data-nexus-command', command);
		button.setAttribute('data-nexus-turn', turn);
		this.inList.push(button);
	}

	private onListClick(event: MouseEvent): void {
		const target = event.target;
		const button = isHTMLElement(target) ? target.closest<HTMLElement>('[data-nexus-command]') : undefined;
		const command = button?.getAttribute('data-nexus-command');
		const turn = button?.getAttribute('data-nexus-turn');
		if (!button || !command || !turn) {
			return;
		}
		// Disabled the moment it is pressed: putting files back reads them again, and two clicks in
		// the time one round trip takes would run it twice.
		this.setEnabled(button, false);
		this.ask(command, turn);
	}

	private ask(command: string, turn?: string): void {
		this.commandService.executeCommand(command, turn).then(undefined, () => { });
	}

	private setEnabled(element: HTMLElement | undefined, enabled: boolean): void {
		if (!element) {
			return;
		}
		element.toggleAttribute('disabled', !enabled);
		element.classList.toggle('is-off', !enabled);
	}

	private onKeyDown(event: IKeyboardEvent): void {
		if (event.equals(KeyCode.Escape)) {
			event.preventDefault();
			this.hide();
			return;
		}
		const forwards = event.equals(KeyCode.Tab);
		if (!forwards && !event.equals(KeyMod.Shift | KeyCode.Tab)) {
			return;
		}
		const box = this.box;
		if (!box) {
			return;
		}
		const focusable = [this.chrome[0], ...this.inList, ...this.chrome.slice(1)]
			.filter(one => one?.isConnected && !one.hasAttribute('disabled'));
		if (focusable.length === 0) {
			return;
		}
		const active = box.ownerDocument.activeElement;
		const at = isHTMLElement(active) ? focusable.indexOf(active) : -1;
		const next = forwards
			? (at === focusable.length - 1 ? 0 : at + 1)
			: (at <= 0 ? focusable.length - 1 : at - 1);
		event.preventDefault();
		focusable[next].focus();
	}

	hide(): void {
		if (!this.block) {
			return;
		}
		this.whileOpen.clear();
		this.whileDrawn.clear();
		this.inList = [];
		this.chrome = [];
		removeOverlay(this.block);
		this.block = undefined;
		this.box = undefined;
		this.list = undefined;
		this.summary = undefined;
		// Told, so the extension stops pushing at a window that is not there.
		this.commandService.executeCommand(CLOSED).then(undefined, () => { });
		this.returnFocusTo?.focus();
		this.returnFocusTo = undefined;
	}

	override dispose(): void {
		this.hide();
		super.dispose();
	}
}

/** The time of day a checkpoint was taken. The date is not drawn: these are all from today's work. */
function timeOf(takenAt: number): string {
	const when = new Date(takenAt);
	return `${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`;
}
