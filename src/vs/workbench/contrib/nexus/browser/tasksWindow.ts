/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// NEXUS PATCH

import { $, addDisposableListener, addStandardDisposableListener, clearNode, disposableWindowInterval, EventType, isHTMLElement, isSVGElement } from '../../../../base/browser/dom.js';
import { disposableTimeout } from '../../../../base/common/async.js';
import { toErrorMessage } from '../../../../base/common/errorMessage.js';
import { KeyCode } from '../../../../base/common/keyCodes.js';
import { IDisposable } from '../../../../base/common/lifecycle.js';
import { nexusMotion } from '../../../../base/common/nexusMotion.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { ILayoutService } from '../../../../platform/layout/browser/layoutService.js';
import { NexusOverlay } from './nexusOverlay.js';

// The tasks that run on their own, in one window.
//
// A background task is a conversation pinned to a git worktree, and this is the list of them: what
// each is doing, what it changed, and the thing to press about it. It is drawn in core for the
// reason the model library and the session window are - a window over the workbench is core's to
// draw or nobody's - and it sits on the same shell, so a reader who has opened one has opened all
// of them. The split is the shell's too: the extension composes every sentence and decides which
// buttons exist (the `can*` flags), and this draws that and answers with intents.
//
// What is different here is that the list is alive. A row changes every few hundred milliseconds
// while a task runs, and the shell's `redraw()` only rescues the focus to the box once the element
// under it is gone - so a list cleared and rebuilt on every push would put the reader back at the
// top of the Tab ring each tick. Rows are reconciled by task id in place instead: the element is
// reused, a text is rewritten only where it differs, and the action strip is rebuilt only when the
// set of actions changed, with the focus put back on the same action by name. Elapsed time ticks
// here rather than on the wire, from `startedAt` and `endedAt`, because a push a second to redraw
// one number is a push a second.
//
// Two things the shell does not do and this one must. `hide()` tells nobody, so `onHidden` is
// overridden to send `nexusAi.tasks.closed` - or the extension goes on pushing at a window that is
// not there (the MCP window inherits that silence; it is noted, not fixed here). And a screen
// reader is told about a task only when its state changes, through a single polite region, never
// on a label or a count - which would read the whole list out loud every tick.

export interface INexusTaskRow {
	readonly id: string;
	readonly title: string;
	readonly model: string;
	/** queued | waiting | setting-up | running | needs-you | done | failed | stopped | interrupted | applied | kept | lost */
	readonly state: string;
	readonly word: string;
	readonly label: string;
	readonly because: string;
	readonly files: string;
	readonly added: string;
	readonly removed: string;
	readonly branch: string;
	readonly startedAt: number;
	readonly endedAt: number;
	readonly spoken: string;
	readonly current: boolean;
	readonly canOpen: boolean;
	readonly canStop: boolean;
	readonly canAnswer: boolean;
	readonly canReview: boolean;
	readonly canApply: boolean;
	readonly canKeep: boolean;
	readonly canDiscard: boolean;
	readonly canOpenWindow: boolean;
	readonly canContinue: boolean;
	readonly canForget: boolean;
}

export interface INexusTasksState {
	readonly tasks: readonly INexusTaskRow[];
	readonly summary: string;
	readonly footer: string;
	readonly empty: string;
	readonly model: string;
	readonly newTaskNote: string;
}

/** The twelve states a row can be in, as written on the wire and as its `is-<state>` class. */
export const NEXUS_TASK_STATES: readonly string[] = [
	'queued',
	'waiting',
	'setting-up',
	'running',
	'needs-you',
	'done',
	'failed',
	'stopped',
	'interrupted',
	'applied',
	'kept',
	'lost',
];

/** The states before a task runs. Together they are one event, said once when it does. */
const PRELUDE = new Set(['queued', 'waiting', 'setting-up']);

const EMPTY: INexusTasksState = { tasks: [], summary: '', footer: '', empty: '', model: '', newTaskNote: '' };

/** One row's elements, kept so a push rewrites what changed rather than rebuilding the row. */
interface IRowElements {
	readonly id: string;
	readonly root: HTMLElement;
	readonly main: HTMLButtonElement;
	readonly mark: HTMLElement;
	readonly title: HTMLElement;
	readonly model: HTMLElement;
	readonly branch: HTMLElement;
	readonly word: HTMLElement;
	readonly label: HTMLElement;
	readonly because: HTMLElement;
	readonly files: HTMLElement;
	readonly added: HTMLElement;
	readonly removed: HTMLElement;
	readonly elapsed: HTMLElement;
	readonly actions: HTMLElement;
	/** The strip's buttons, in order, kept so nothing is looked up by selector afterwards. */
	buttons: HTMLButtonElement[];
	/** The row as it was last drawn; undefined before the first draw. */
	drawn: INexusTaskRow | undefined;
	/** The strip as it was last built, so it is rebuilt only when its buttons change. */
	actionKey: string;
}

interface IAction {
	readonly action: string;
	readonly label: string;
	readonly primary: boolean;
}

/** A button the focus was on, named rather than held: the element may be rebuilt under it. */
interface IFocusedAction {
	readonly id: string;
	readonly action: string;
}

export class NexusTasks extends NexusOverlay {

	private state: INexusTasksState = EMPTY;
	private summary: HTMLElement | undefined;
	private list: HTMLElement | undefined;
	private emptyText: HTMLElement | undefined;
	private input: HTMLInputElement | undefined;
	private startButton: HTMLButtonElement | undefined;
	private newNote: HTMLElement | undefined;
	private footerText: HTMLElement | undefined;
	private refusal: HTMLElement | undefined;
	private announcer: HTMLElement | undefined;
	private announceTimer: IDisposable | undefined;
	private readonly rows = new Map<string, IRowElements>();
	/** Rows on their way out: still drawn while they collapse, no longer in `rows`. */
	private readonly leaving = new Map<string, { readonly root: HTMLElement; readonly timer: IDisposable }>();
	/** Tasks already announced as started, so queued → waiting → setting up → running is said once. */
	private readonly started = new Set<string>();
	/** The last button pressed, for a push that finds the focus dropped by a disabled button. */
	private pressed: IFocusedAction | undefined;

	constructor(
		@ICommandService private readonly commandService: ICommandService,
		@ILayoutService layoutService: ILayoutService,
	) {
		super(localize('nexus.tasks.window', "Background Tasks"), layoutService);
	}

	async show(): Promise<void> {
		const fresh = !this.isOpen;
		this.open();
		// Pulled rather than pushed, so the window opens on what is true now rather than on
		// whatever was last sent to a window that was not there.
		const state = await this.commandService.executeCommand<INexusTasksState>('nexusAi.tasks.opened');
		if (state && this.isOpen) {
			this.update(state);
			// The shell put the focus on the input, which was all there was to focus. Now that the
			// rows are drawn, the first thing to answer is where the focus belongs.
			if (fresh) {
				this.firstFocus()?.focus();
			}
		}
	}

	update(state: INexusTasksState): void {
		this.state = state ?? EMPTY;
		if (!this.isOpen || !this.list) {
			return;
		}
		// Where the focus was is read before anything moves, and put back after the shell has had
		// its say: `redraw()` sends the focus to the box when the element under it is gone, which
		// a rebuilt strip is, and the box is not where the reader was.
		const focus = this.focusedAction();
		this.redraw(() => this.reconcile());
		this.restoreFocus(focus);
	}

	protected fill(body: HTMLElement): void {
		this.block?.classList.add('nexus-tasks-block');
		this.box?.classList.add('nexus-tasks');
		this.head?.classList.add('nexus-tasks-head');
		this.foot?.classList.add('nexus-tasks-foot');

		// Between the title and the close button, which is the last thing the shell put in the
		// head: a count is part of the heading.
		const head = this.head;
		if (head) {
			this.summary = head.insertBefore($('span.nexus-tasks-summary'), head.lastElementChild);
		}

		this.list = body;
		body.classList.add('nexus-tasks-list');
		body.setAttribute('role', 'list');
		body.setAttribute('aria-label', localize('nexus.tasks.list', "Background tasks"));
		this.emptyText = $('.nexus-tasks-empty');

		const foot = this.foot;
		if (foot) {
			const row = foot.appendChild($('.nexus-tasks-new'));
			const input = this.input = row.appendChild($<HTMLInputElement>('input.nexus-tasks-new-input'));
			input.type = 'text';
			input.placeholder = localize('nexus.tasks.placeholder', "Describe a task to run in the background");
			input.setAttribute('aria-label', localize('nexus.tasks.newTask', "New background task"));
			input.spellcheck = false;
			const go = this.startButton = row.appendChild($<HTMLButtonElement>('button.nexus-tasks-new-go'));
			go.textContent = localize('nexus.tasks.startTask', "Start");
			this.newNote = row.appendChild($('span.nexus-tasks-new-note'));

			const line = foot.appendChild($('.nexus-tasks-foot-line'));
			this.footerText = line.appendChild($('span.nexus-tasks-footer'));
			const refusal = this.refusal = line.appendChild($('span.nexus-tasks-note'));
			refusal.setAttribute('role', 'status');

			this.whileOpen.add(addDisposableListener(go, EventType.CLICK, () => {
				void this.start();
			}));
			// Enter is Start, and it is settled on the input before the shell hears the key. The
			// shell only acts on Escape and Tab, but the browser's own answer to Enter in a box
			// with a button in it is a form's, and this is not a form.
			this.whileOpen.add(addStandardDisposableListener(input, EventType.KEY_DOWN, event => {
				if (event.equals(KeyCode.Enter)) {
					event.preventDefault();
					event.stopPropagation();
					void this.start();
				}
			}));
			// A refusal is about the sentence as it was; edited, it is about nothing.
			this.whileOpen.add(addDisposableListener(input, EventType.INPUT, () => this.sayRefusal('')));
		}

		const announcer = this.announcer = $('.nexus-tasks-announcer.nexus-tasks-sr-only');
		announcer.setAttribute('role', 'status');
		announcer.setAttribute('aria-live', 'polite');
		this.box?.appendChild(announcer);

		this.whileOpen.add(addDisposableListener(body, EventType.CLICK, event => this.onClick(event)));
		this.whileOpen.add(disposableWindowInterval(this.ownWindow(), () => this.tick(), 1000));
		this.reconcile();
	}

	protected override focusOrder(): HTMLElement[] {
		// The list first, then the footer: what a reader came here to do is answer a row.
		const order: HTMLElement[] = [];
		for (const row of this.rowsInOrder()) {
			order.push(row.main, ...row.buttons);
		}
		if (this.input) {
			order.push(this.input);
		}
		if (this.startButton) {
			order.push(this.startButton);
		}
		return order;
	}

	protected override firstFocus(): HTMLElement | undefined {
		// A question first: a task waiting on an answer is the one thing here that is waiting on
		// the reader. Then the newest task, then the field.
		const rows = this.rowsInOrder();
		const asking = rows.find(row => row.drawn?.state === 'needs-you');
		const allow = asking ? buttonOf(asking, 'allow') : undefined;
		return allow ?? rows[0]?.main ?? this.input;
	}

	protected override onHidden(): void {
		this.summary = undefined;
		this.list = undefined;
		this.emptyText = undefined;
		this.input = undefined;
		this.startButton = undefined;
		this.newNote = undefined;
		this.footerText = undefined;
		this.refusal = undefined;
		this.announcer = undefined;
		this.announceTimer = undefined;
		this.rows.clear();
		// Their timers were on `whileOpen`, which the shell cleared before calling this.
		this.leaving.clear();
		this.started.clear();
		this.pressed = undefined;
		this.state = EMPTY;
		// Told, so the extension stops pushing at a window that is not there.
		this.commandService.executeCommand('nexusAi.tasks.closed').then(undefined, () => { });
	}

	// --- drawing ---------------------------------------------------------------------------------

	private reconcile(): void {
		const list = this.list;
		if (!list) {
			return;
		}
		if (this.summary) {
			setText(this.summary, this.state.summary);
		}
		if (this.footerText) {
			setText(this.footerText, this.state.footer);
		}
		if (this.newNote) {
			setText(this.newNote, this.state.newTaskNote);
		}

		// Newest first: the task somebody came here about is nearly always the last one started.
		const tasks = [...this.state.tasks].sort((a, b) => b.startedAt - a.startedAt);
		const seen = new Set<string>();
		const said: string[] = [];
		let arriving = 0;
		let anchor: Element | null = null;
		for (const task of tasks) {
			seen.add(task.id);
			let row = this.rows.get(task.id);
			if (!row) {
				this.dropLeaving(task.id);
				row = this.createRow(task.id);
				this.rows.set(task.id, row);
				this.arrive(row.root, arriving++);
			}
			const transition = this.drawRow(row, task);
			if (transition) {
				said.push(transition);
			}
			// In order, moving only what is out of place: an element moved in the tree loses the
			// focus it held, and the rows that did not move are the ones the reader is on.
			const next = keptAfter(anchor, list);
			if (row.root !== next) {
				list.insertBefore(row.root, next);
			}
			anchor = row.root;
		}
		for (const [id, row] of this.rows) {
			if (!seen.has(id)) {
				this.rows.delete(id);
				this.leave(id, row.root);
			}
		}

		const empty = this.emptyText;
		if (empty) {
			if (tasks.length === 0) {
				if (!empty.isConnected) {
					list.insertBefore(empty, list.firstChild);
				}
				setText(empty, this.state.empty);
			} else {
				empty.remove();
			}
		}
		if (said.length > 0) {
			this.announce(said.join(' '));
		}
	}

	private createRow(id: string): IRowElements {
		const root = $('.nexus-tasks-row');
		root.setAttribute('role', 'listitem');
		root.setAttribute('data-nexus-task', id);

		// The row is a button: Enter and Space open its conversation, and a screen reader is given
		// the whole sentence rather than the punctuation of the pieces.
		const main = root.appendChild($<HTMLButtonElement>('button.nexus-tasks-main'));
		main.setAttribute('data-nexus-action', 'open');
		main.setAttribute('data-nexus-task', id);
		const mark = main.appendChild($('span.nexus-tasks-mark'));
		mark.setAttribute('aria-hidden', 'true');

		const text = main.appendChild($('span.nexus-tasks-text'));
		const titleRow = text.appendChild($('span.nexus-tasks-title-row'));
		const title = titleRow.appendChild($('span.nexus-tasks-title'));
		const model = titleRow.appendChild($('span.nexus-tasks-model'));
		const branch = titleRow.appendChild($('span.nexus-tasks-branch'));
		const line = text.appendChild($('span.nexus-tasks-line'));
		const word = line.appendChild($('span.nexus-tasks-word'));
		const label = line.appendChild($('span.nexus-tasks-label'));
		const because = text.appendChild($('span.nexus-tasks-because'));

		const counts = main.appendChild($('span.nexus-tasks-counts'));
		const files = counts.appendChild($('span.nexus-tasks-files'));
		const added = counts.appendChild($('span.nexus-tasks-added'));
		const removed = counts.appendChild($('span.nexus-tasks-removed'));

		// Not read out: the elapsed time is already in the spoken sentence, and a number that
		// changes every second would otherwise be a sentence that changes every second.
		const elapsed = main.appendChild($('span.nexus-tasks-elapsed'));
		elapsed.setAttribute('aria-hidden', 'true');

		const actions = root.appendChild($('.nexus-tasks-actions'));

		return { id, root, main, mark, title, model, branch, word, label, because, files, added, removed, elapsed, actions, buttons: [], drawn: undefined, actionKey: '' };
	}

	/** Draws what differs. Returns what to say about it, where the state changed. */
	private drawRow(row: IRowElements, task: INexusTaskRow): string | undefined {
		const before = row.drawn;
		row.drawn = task;
		let transition: string | undefined;
		if (before?.state !== task.state) {
			if (before) {
				row.root.classList.remove(`is-${before.state}`);
				row.mark.classList.remove(`is-${before.state}`, ...glyphFor(before.state));
			}
			row.root.classList.add(`is-${task.state}`);
			row.mark.classList.add(`is-${task.state}`, ...glyphFor(task.state));
			if (before) {
				this.changed(row.root);
				if (this.worthSaying(task)) {
					transition = task.spoken;
				}
			}
		}
		// A row first drawn past the prelude has started, whether or not this window saw it.
		if (!PRELUDE.has(task.state)) {
			this.started.add(task.id);
		}
		row.root.classList.toggle('is-current', task.current);

		setAttribute(row.main, 'aria-label', task.spoken);
		setAttribute(row.main, 'title', task.label);
		setText(row.title, task.title);
		setText(row.model, task.model);
		setText(row.branch, task.branch);
		setText(row.word, task.word);
		setText(row.label, task.label);
		setText(row.because, task.state === 'needs-you' ? task.because : '');
		setText(row.files, task.files);
		setText(row.added, task.added);
		setText(row.removed, task.removed);
		setAttribute(row.elapsed, 'data-nexus-started', String(task.startedAt));
		setAttribute(row.elapsed, 'data-nexus-ended', String(task.endedAt));
		setText(row.elapsed, elapsedOf(task.startedAt, task.endedAt, Date.now()));

		const actions = actionsFor(task);
		const key = actions.map(one => one.primary ? `${one.action}!` : one.action).join(' ');
		if (key !== row.actionKey) {
			row.actionKey = key;
			clearNode(row.actions);
			row.buttons = actions.map(one => {
				const button = row.actions.appendChild($<HTMLButtonElement>('button.nexus-tasks-button'));
				button.classList.toggle('is-primary', one.primary);
				button.textContent = one.label;
				button.setAttribute('data-nexus-action', one.action);
				button.setAttribute('data-nexus-task', row.id);
				return button;
			});
		} else {
			// Switched back on by every push. A button is disabled the moment it is pressed, and a
			// strip that is not rebuilt would otherwise keep it dead - which is what the pending
			// bar did to its second answer.
			for (const button of row.buttons) {
				button.removeAttribute('disabled');
			}
		}
		return transition;
	}

	/**
	 * Whether a change of state is news. Into the prelude it is not: nothing has happened yet.
	 * Into running it is, once - the chain queued, waiting, setting up, running is one event, and
	 * running again after the reader answered a question is the reader's own doing.
	 */
	private worthSaying(task: INexusTaskRow): boolean {
		if (PRELUDE.has(task.state)) {
			return false;
		}
		if (task.state === 'running') {
			return !this.started.has(task.id);
		}
		return true;
	}

	private arrive(root: HTMLElement, index: number): void {
		root.classList.add('is-arriving');
		// Staggered by its place, 30ms a row and no more than three rows' worth, so that the last
		// of them still lands on Animate UI's panel spring (500ms) inside the timer below.
		root.style.animationDelay = `${Math.min(index, 3) * 30}ms`;
		const done = () => {
			root.classList.remove('is-arriving');
			root.style.removeProperty('animation-delay');
			this.whileOpen.delete(listener);
			this.whileOpen.delete(timer);
		};
		// Dropped when its own animation ends. The timer is for the reader whose motion is off,
		// where nothing ends because nothing ran, and it allows for the longest stagger.
		const listener = this.whileOpen.add(addDisposableListener(root, EventType.ANIMATION_END, event => {
			if (event.target === root) {
				done();
			}
		}));
		const timer = disposableTimeout(done, 600, this.whileOpen);
	}

	private changed(root: HTMLElement): void {
		root.classList.add('is-changed');
		disposableTimeout(() => root.classList.remove('is-changed'), 300, this.whileOpen);
	}

	private leave(id: string, root: HTMLElement): void {
		root.classList.add('is-leaving');
		root.setAttribute('aria-hidden', 'true');
		// Removed by a timer whatever the animation does: with motion off it never ends, and a row
		// that only looks gone is a row a push can still find.
		const timer = disposableTimeout(() => {
			root.remove();
			this.leaving.delete(id);
		}, nexusMotion.durationMs.accordion + 30, this.whileOpen);
		this.leaving.set(id, { root, timer });
	}

	/** A row that came back while it was on its way out is drawn afresh rather than un-collapsed. */
	private dropLeaving(id: string): void {
		const gone = this.leaving.get(id);
		if (gone) {
			gone.timer.dispose();
			gone.root.remove();
			this.leaving.delete(id);
		}
	}

	/** The rows as drawn, top to bottom, leaving out the ones on their way out. */
	private rowsInOrder(): IRowElements[] {
		const rows: IRowElements[] = [];
		for (const element of this.list?.children ?? []) {
			const id = element.getAttribute('data-nexus-task');
			const row = id ? this.rows.get(id) : undefined;
			if (row && row.root === element) {
				rows.push(row);
			}
		}
		return rows;
	}

	private tick(): void {
		const now = Date.now();
		for (const row of this.rows.values()) {
			const started = Number(row.elapsed.getAttribute('data-nexus-started'));
			const ended = Number(row.elapsed.getAttribute('data-nexus-ended'));
			if (started > 0 && ended === 0) {
				setText(row.elapsed, elapsedLabel(now - started));
			}
		}
	}

	/**
	 * Said once, out loud, to whoever is listening. A live region handed the same string twice says
	 * nothing the second time, so it is emptied first and written a moment later.
	 */
	private announce(text: string): void {
		const region = this.announcer;
		if (!region) {
			return;
		}
		region.textContent = '';
		this.announceTimer?.dispose();
		this.announceTimer = disposableTimeout(() => {
			region.textContent = text;
		}, 50, this.whileOpen);
	}

	// --- focus -----------------------------------------------------------------------------------

	private focusedAction(): IFocusedAction | undefined {
		const box = this.box;
		const active = box?.ownerDocument.activeElement;
		const button = isHTMLElement(active) && box?.contains(active) ? active.closest<HTMLElement>('[data-nexus-action]') : null;
		const id = button?.getAttribute('data-nexus-task');
		const action = button?.getAttribute('data-nexus-action');
		return id && action ? { id, action } : undefined;
	}

	/**
	 * Puts the focus back where it was, by name. The same action on the same row first, since a
	 * rebuilt strip has a new button under the old name; then the row itself; then the top row,
	 * for a reader whose row has gone; then the field.
	 */
	private restoreFocus(was: IFocusedAction | undefined): void {
		const box = this.box;
		if (!box) {
			return;
		}
		const active = box.ownerDocument.activeElement;
		if (isHTMLElement(active) && active !== box && box.contains(active) && !active.closest('.is-leaving')) {
			return;
		}
		const wanted = was ?? this.pressed;
		this.pressed = undefined;
		if (!wanted) {
			return;
		}
		const row = this.rows.get(wanted.id);
		const same = row ? (wanted.action === 'open' ? row.main : buttonOf(row, wanted.action)) : undefined;
		(same ?? row?.main ?? this.rowsInOrder()[0]?.main ?? this.input ?? box).focus();
	}

	// --- intents ---------------------------------------------------------------------------------

	private onClick(event: MouseEvent): void {
		const target = event.target;
		// From an Element, not only an HTMLElement: a click on a codicon or an SVG glyph reports
		// the glyph as its target, and a handler that narrows to HTMLElement first throws away
		// every click a mouse makes on one.
		const source = isHTMLElement(target) || isSVGElement(target) ? target : undefined;
		const button = source?.closest<HTMLElement>('[data-nexus-action]');
		const action = button?.getAttribute('data-nexus-action') ?? '';
		const id = button?.getAttribute('data-nexus-task') ?? '';
		if (!button || !action || !id || button.hasAttribute('disabled')) {
			return;
		}
		// Disabled the moment it is pressed, and switched back on by the next push: two clicks in
		// the time one round trip takes would apply a change twice. The row's own button is left
		// alone, because it is the row, and opening a conversation twice opens it once.
		if (action !== 'open') {
			button.setAttribute('disabled', '');
			this.pressed = { id, action };
		}
		// Written out rather than composed. `executeCommand` takes a string either way, but a
		// composed id cannot be grepped, and the test that holds these against the ids the panel
		// registers is the only thing standing between a renamed command and a button that
		// silently does nothing.
		switch (action) {
			case 'open':
				void this.commandService.executeCommand('nexusAi.tasks.open', id);
				return;
			case 'stop':
				void this.commandService.executeCommand('nexusAi.tasks.stop', id);
				return;
			case 'allow':
				void this.commandService.executeCommand('nexusAi.tasks.allow', id);
				return;
			case 'allowAlways':
				void this.commandService.executeCommand('nexusAi.tasks.allowAlways', id);
				return;
			case 'deny':
				void this.commandService.executeCommand('nexusAi.tasks.deny', id);
				return;
			case 'review':
				void this.commandService.executeCommand('nexusAi.tasks.review', id);
				return;
			case 'apply':
				void this.commandService.executeCommand('nexusAi.tasks.apply', id);
				return;
			case 'keep':
				void this.commandService.executeCommand('nexusAi.tasks.keep', id);
				return;
			case 'discard':
				void this.commandService.executeCommand('nexusAi.tasks.discard', id);
				return;
			case 'openWindow':
				void this.commandService.executeCommand('nexusAi.tasks.openWindow', id);
				return;
			case 'continue':
				void this.commandService.executeCommand('nexusAi.tasks.continue', id);
				return;
			case 'forget':
				void this.commandService.executeCommand('nexusAi.tasks.forget', id);
				return;
			default:
				return;
		}
	}

	/**
	 * Asks for a task. An empty answer is a task started, and the field is cleared for the next;
	 * a sentence is a refusal, drawn under the field with the text kept, so the reader can fix
	 * what was refused rather than type it again.
	 */
	private async start(): Promise<void> {
		const input = this.input;
		const go = this.startButton;
		if (!input || !go) {
			return;
		}
		const text = input.value.trim();
		if (!text) {
			return;
		}
		input.disabled = true;
		go.disabled = true;
		let said = '';
		try {
			said = await this.commandService.executeCommand<string>('nexusAi.tasks.start', text) ?? '';
		} catch (error) {
			said = toErrorMessage(error);
		}
		// Closed while it was being asked: there is nothing left to write on.
		if (this.input !== input) {
			return;
		}
		input.disabled = false;
		go.disabled = false;
		if (said) {
			this.sayRefusal(said);
		} else {
			input.value = '';
		}
		input.focus();
	}

	private sayRefusal(text: string): void {
		if (this.refusal) {
			setText(this.refusal, text);
		}
	}
}

/**
 * The first row after `anchor` that is a row and is staying, or the first in the list where there is
 * no anchor. Rows on their way out and the empty sentence are stepped over: they are in the list
 * but not in the order.
 */
function keptAfter(anchor: Element | null, list: HTMLElement): Element | null {
	let next = anchor ? anchor.nextElementSibling : list.firstElementChild;
	while (next && (next.classList.contains('is-leaving') || !next.hasAttribute('data-nexus-task'))) {
		next = next.nextElementSibling;
	}
	return next;
}

/** The strip's button for an action, where the row has one. */
function buttonOf(row: IRowElements, action: string): HTMLButtonElement | undefined {
	return row.buttons.find(button => button.getAttribute('data-nexus-action') === action);
}

function setText(element: HTMLElement, text: string): void {
	if (element.textContent !== text) {
		element.textContent = text;
	}
}

function setAttribute(element: HTMLElement, name: string, value: string): void {
	if (element.getAttribute(name) !== value) {
		element.setAttribute(name, value);
	}
}

/** The codicon a mark wears, where a shape drawn with a border would not say it. */
function glyphFor(state: string): string[] {
	switch (state) {
		case 'done':
		case 'applied':
			return ['codicon', 'codicon-check'];
		case 'failed':
			return ['codicon', 'codicon-close'];
		case 'lost':
			return ['codicon', 'codicon-circle-slash'];
		default:
			return [];
	}
}

function action(name: string, label: string, primary = false): IAction {
	return { action: name, label, primary };
}

/** What a finished task offers, in the order the buttons sit. Each only where the extension says it may. */
function finishedActions(row: INexusTaskRow, applyIsPrimary: boolean): IAction[] {
	return [
		...(row.canReview ? [action('review', localize('nexus.tasks.review', "Review"))] : []),
		...(row.canApply ? [action('apply', localize('nexus.tasks.apply', "Apply to Workspace"), applyIsPrimary)] : []),
		...(row.canKeep ? [action('keep', localize('nexus.tasks.keep', "Keep the Branch"))] : []),
		...(row.canDiscard ? [action('discard', localize('nexus.tasks.discard', "Discard"))] : []),
		...(row.canOpenWindow ? [action('openWindow', localize('nexus.tasks.openWindow', "Open in a New Window"))] : []),
	];
}

/**
 * The buttons a row gets for its state. The extension decides whether each may be pressed (the
 * `can*` flags); this decides only which ones a state is about and which is the primary - the
 * one thing to press. Apply is primary until it has been applied; Continue outranks it on a task
 * the editor closed under, since finishing is what that row is for.
 */
function actionsFor(row: INexusTaskRow): IAction[] {
	const stop = row.canStop ? [action('stop', localize('nexus.tasks.stop', "Stop"))] : [];
	switch (row.state) {
		case 'queued':
		case 'waiting':
		case 'setting-up':
		case 'running':
			return stop;
		case 'needs-you':
			return row.canAnswer
				? [
					action('allow', localize('nexus.tasks.allow', "Allow"), true),
					action('allowAlways', localize('nexus.tasks.allowAlways', "Always Allow")),
					action('deny', localize('nexus.tasks.deny', "Deny")),
				]
				: stop;
		case 'done':
		case 'applied':
		case 'failed':
		case 'stopped':
			return finishedActions(row, row.state !== 'applied');
		case 'interrupted':
			return [
				...(row.canContinue ? [action('continue', localize('nexus.tasks.continue', "Continue"), true)] : []),
				...finishedActions(row, false),
			];
		case 'kept':
			return [
				...(row.canDiscard ? [action('discard', localize('nexus.tasks.deleteBranch', "Delete Branch"))] : []),
				...(row.canForget ? [action('forget', localize('nexus.tasks.forget', "Forget"))] : []),
			];
		case 'lost':
			return [
				...(row.canKeep ? [action('keep', localize('nexus.tasks.keepLost', "Keep the Branch"))] : []),
				...(row.canForget ? [action('forget', localize('nexus.tasks.forgetLost', "Forget"))] : []),
			];
		default:
			return [];
	}
}

function elapsedOf(startedAt: number, endedAt: number, now: number): string {
	if (startedAt <= 0) {
		return '';
	}
	return elapsedLabel((endedAt > 0 ? endedAt : now) - startedAt);
}

/**
 * `12 s`, `4 min`, `1 h 12 min`, `1 h`: the extension's own format, kept here as well because a
 * row that ticks every second must not need a push every second to say so. Held against the
 * extension's by a test there.
 */
export function elapsedLabel(ms: number): string {
	const seconds = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0;
	if (seconds < 60) {
		return `${seconds} s`;
	}
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) {
		return `${minutes} min`;
	}
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	return rest > 0 ? `${hours} h ${rest} min` : `${hours} h`;
}
