/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// NEXUS PATCH

import { $, addDisposableListener, addStandardDisposableListener, disposableWindowInterval, EventType, isHTMLElement, isSVGElement } from '../../../../base/browser/dom.js';
import { StandardKeyboardEvent } from '../../../../base/browser/keyboardEvent.js';
import { SlidingIndicator } from '../../../../base/browser/ui/nexusMotion/slidingIndicator.js';
import { IAction, Separator, toAction } from '../../../../base/common/actions.js';
import { disposableTimeout } from '../../../../base/common/async.js';
import { toErrorMessage } from '../../../../base/common/errorMessage.js';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { IDisposable } from '../../../../base/common/lifecycle.js';
import { nexusMotion, nexusSprings } from '../../../../base/common/nexusMotion.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { ILayoutService } from '../../../../platform/layout/browser/layoutService.js';
import { NexusOverlay } from './nexusOverlay.js';
import { glyphFor, INexusTaskAction, INexusTaskDetail, NexusTaskDetail, setAttribute, setText } from './tasksDetail.js';

// The tasks that run on their own, in one window: a list of them, and one of them read in full.
//
// A background task is a conversation pinned to a git worktree. The left of this window is the list
// of them - what each is doing, how far it has got, what it changed, whether it wants something -
// and the right is the selected one (`tasksDetail.ts`): its steps, its answer, its files, its
// buttons. It is drawn in core for the reason the model library and the session window are - a
// window over the workbench is core's to draw or nobody's - and it sits on the same shell. The split
// is the shell's too: the extension composes every sentence, decides which buttons exist (the
// `can*` flags) and which task is selected, and this draws that and answers with intents.
//
// The list is alive. A card changes every few hundred milliseconds while a task runs, and the
// shell's `redraw()` only rescues the focus to the box once the element under it is gone - so a list
// cleared and rebuilt on every push would put the reader back at the top of the Tab ring each tick.
// Cards are reconciled by task id in place instead: the element is reused, a text is rewritten only
// where it differs, and the focus is put back on the same thing by name. Elapsed time ticks here
// rather than on the wire, from `startedAt` and `endedAt`, because a push a second to redraw one
// number is a push a second.
//
// The list is one stop in the Tab ring, a listbox the arrows walk, so a long list is not forty
// presses to get past; the selected card is the stop. Selection is asked of the extension, which
// remembers it, and drawn here at once; a push that set off before the click arrived would put it
// back, so a selection made here outranks the pushed one until a push agrees with it. In a window
// too narrow for two columns the detail covers the list, with a way back.
//
// Two things the shell does not do and this one must. `hide()` tells nobody, so `onHidden` is
// overridden to send `nexusAi.tasks.closed` - or the extension goes on pushing at a window that is
// not there. And a screen reader is told about a task only when its state changes, through a single
// polite region, never on a label or a count - which would read the whole list out loud every tick.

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
	readonly canAllowAlways: boolean;
	/** 0 to 1 into the turn's step budget; -1 where there is no bar. */
	readonly progress: number;
	readonly step: string;
	readonly agent: string;
	readonly agentIcon: string;
	readonly routine: string;
}

/** One routine, listed above the tasks. */
export interface INexusRoutineRow {
	readonly id: string;
	readonly title: string;
	readonly trigger: string;
	readonly icon: string;
	readonly next: string;
	readonly last: string;
	readonly enabled: boolean;
	readonly paused: boolean;
	readonly agent: string;
	readonly agentIcon: string;
	readonly model: string;
}

/** One named agent, for the picker and the welcome's cards. */
export interface INexusTaskAgentCard {
	readonly id: string;
	readonly name: string;
	readonly description: string;
	readonly icon: string;
	readonly starter: string;
	readonly readOnly: boolean;
	readonly source: string;
}

/** One model the picker offers for the next task. */
export interface INexusTaskChoice {
	readonly id: string;
	readonly label: string;
	readonly detail: string;
	readonly disabled: boolean;
	readonly because: string;
}

export interface INexusTasksState {
	readonly selected: string;
	readonly tasks: readonly INexusTaskRow[];
	readonly summary: string;
	readonly footer: string;
	readonly empty: string;
	readonly model: string;
	readonly models: readonly INexusTaskChoice[];
	readonly agent: string;
	readonly agents: readonly INexusTaskAgentCard[];
	readonly agentsNote: string;
	readonly when: string;
	readonly whens: readonly INexusTaskChoice[];
	readonly routines: readonly INexusRoutineRow[];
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

const EMPTY: INexusTasksState = { selected: '', tasks: [], summary: '', footer: '', empty: '', model: '', models: [], agent: '', agents: [], agentsNote: '', when: 'now', whens: [], routines: [], newTaskNote: '' };

/** One card's elements, kept so a push rewrites what changed rather than rebuilding the card. */
interface IRowElements {
	readonly id: string;
	readonly root: HTMLElement;
	readonly mark: HTMLElement;
	readonly title: HTMLElement;
	readonly elapsed: HTMLElement;
	readonly word: HTMLElement;
	readonly label: HTMLElement;
	readonly because: HTMLElement;
	readonly progress: HTMLElement;
	readonly progressFill: HTMLElement;
	readonly step: HTMLElement;
	readonly agent: HTMLElement;
	readonly agentIcon: HTMLElement;
	readonly agentName: HTMLElement;
	readonly routine: HTMLElement;
	readonly model: HTMLElement;
	readonly files: HTMLElement;
	readonly added: HTMLElement;
	readonly removed: HTMLElement;
	/** The card as it was last drawn; undefined before the first draw. */
	drawn: INexusTaskRow | undefined;
}

/** A button the focus was on, named rather than held: the element may be rebuilt under it. */
interface IFocusedAction {
	readonly id: string;
	readonly action: string;
}

export class NexusTasks extends NexusOverlay {

	private state: INexusTasksState = EMPTY;
	/** The task drawn on the right, by id; empty with none. */
	private selected = '';
	/** A selection made here that no push has agreed with yet, which a push does not overrule. */
	private chosenHere: string | undefined;
	private summary: HTMLElement | undefined;
	private list: HTMLElement | undefined;
	private detail: NexusTaskDetail | undefined;
	private selection: SlidingIndicator | undefined;
	private input: HTMLInputElement | undefined;
	private startButton: HTMLButtonElement | undefined;
	private modelButton: HTMLButtonElement | undefined;
	private modelLabel: HTMLElement | undefined;
	private whenButton: HTMLButtonElement | undefined;
	private whenLabel: HTMLElement | undefined;
	private startLabel: HTMLElement | undefined;
	private startIcon: HTMLElement | undefined;
	private routinesSection: HTMLElement | undefined;
	private routinesCount: HTMLElement | undefined;
	private routineList: HTMLElement | undefined;
	private readonly routineRows = new Map<string, IRoutineElements>();
	private agentButton: HTMLButtonElement | undefined;
	private agentIcon: HTMLElement | undefined;
	private agentLabel: HTMLElement | undefined;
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
		@IContextMenuService private readonly contextMenuService: IContextMenuService,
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
		// A pick of a task that is gone - forgotten in the moment before this push - is a pick the
		// extension refused, and is not held against every push after it.
		const stillThere = this.chosenHere !== undefined && this.state.tasks.some(one => one.id === this.chosenHere);
		if (this.chosenHere === undefined || !stillThere || this.chosenHere === this.state.selected) {
			this.chosenHere = undefined;
			this.selected = this.state.selected;
		}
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

	/** The selected task in full. One about another task is a push that crossed a click, and is dropped. */
	updateDetail(detail: INexusTaskDetail): void {
		if (!this.isOpen || !this.detail || !detail || detail.id !== this.selected) {
			return;
		}
		const focus = this.focusedAction();
		this.redraw(() => this.detail?.setDetail(detail));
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

		body.classList.add('nexus-tasks-body');
		const side = body.appendChild($('.nexus-tasks-side'));
		const routines = this.routinesSection = side.appendChild($('section.nexus-tasks-routines'));
		routines.setAttribute('aria-label', localize('nexus.tasks.routines', "Routines"));
		const routinesHead = routines.appendChild($('.nexus-tasks-routines-head'));
		routinesHead.appendChild($('span.codicon.codicon-history')).setAttribute('aria-hidden', 'true');
		routinesHead.appendChild($('span.nexus-tasks-routines-title')).textContent = localize('nexus.tasks.routines', "Routines");
		this.routinesCount = routinesHead.appendChild($('span.nexus-tasks-routines-count'));
		this.routineList = routines.appendChild($('ul.nexus-tasks-routine-list'));
		const list = this.list = side.appendChild($('.nexus-tasks-list'));
		list.setAttribute('role', 'listbox');
		list.setAttribute('aria-label', localize('nexus.tasks.list', "Background tasks"));
		this.selection = this.whileOpen.add(new SlidingIndicator(list, 'nexus-tasks-selection', { spring: nexusSprings.highlight }));
		this.detail = new NexusTaskDetail(body.appendChild($('.nexus-tasks-detail')), this.whileOpen, id => this.startWith(id));

		const foot = this.foot;
		if (foot) {
			const row = foot.appendChild($('.nexus-tasks-new'));
			// Who the next task runs as: a named agent with a standing brief, or none.
			const agent = this.agentButton = row.appendChild($<HTMLButtonElement>('button.nexus-tasks-picker.nexus-tasks-agent-picker'));
			agent.setAttribute('aria-haspopup', 'menu');
			this.agentIcon = agent.appendChild($('span.codicon.codicon-person'));
			this.agentIcon.setAttribute('aria-hidden', 'true');
			this.agentLabel = agent.appendChild($('span.nexus-tasks-picker-label'));
			agent.appendChild($('span.codicon.codicon-chevron-down')).setAttribute('aria-hidden', 'true');
			this.whileOpen.add(addDisposableListener(agent, EventType.CLICK, () => this.pickAgent()));
			// When it runs: now, once, or as a routine - on the clock, or when something happens here.
			const when = this.whenButton = row.appendChild($<HTMLButtonElement>('button.nexus-tasks-picker.nexus-tasks-when-picker'));
			when.setAttribute('aria-haspopup', 'menu');
			when.appendChild($('span.codicon.codicon-calendar')).setAttribute('aria-hidden', 'true');
			this.whenLabel = when.appendChild($('span.nexus-tasks-picker-label'));
			when.appendChild($('span.codicon.codicon-chevron-down')).setAttribute('aria-hidden', 'true');
			this.whileOpen.add(addDisposableListener(when, EventType.CLICK, () => this.pickWhen()));
			// The model the next task runs on, which need not be the panel's: a task is often the
			// thing to hand a slower, better model while the panel stays on a quick one.
			const picker = this.modelButton = row.appendChild($<HTMLButtonElement>('button.nexus-tasks-picker.nexus-tasks-model-picker'));
			picker.setAttribute('aria-haspopup', 'menu');
			picker.appendChild($('span.codicon.codicon-hubot')).setAttribute('aria-hidden', 'true');
			this.modelLabel = picker.appendChild($('span.nexus-tasks-picker-label'));
			picker.appendChild($('span.codicon.codicon-chevron-down')).setAttribute('aria-hidden', 'true');
			this.whileOpen.add(addDisposableListener(picker, EventType.CLICK, () => this.pickModel()));
			const field = row.appendChild($('.nexus-tasks-new-field'));
			field.appendChild($('span.nexus-tasks-new-icon.codicon.codicon-sparkle')).setAttribute('aria-hidden', 'true');
			const input = this.input = field.appendChild($<HTMLInputElement>('input.nexus-tasks-new-input'));
			input.type = 'text';
			input.placeholder = localize('nexus.tasks.placeholder', "Describe a task to run in the background");
			input.setAttribute('aria-label', localize('nexus.tasks.newTask', "New background task"));
			input.spellcheck = false;
			const go = this.startButton = row.appendChild($<HTMLButtonElement>('button.nexus-tasks-new-go'));
			this.startIcon = go.appendChild($('span.codicon.codicon-play'));
			this.startIcon.setAttribute('aria-hidden', 'true');
			this.startLabel = go.appendChild($('span'));
			this.startLabel.textContent = localize('nexus.tasks.startTask', "Start");

			const line = foot.appendChild($('.nexus-tasks-foot-line'));
			this.newNote = line.appendChild($('span.nexus-tasks-new-note'));
			this.footerText = line.appendChild($('span.nexus-tasks-footer'));
			const refusal = this.refusal = foot.appendChild($('span.nexus-tasks-note'));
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
		this.whileOpen.add(addStandardDisposableListener(list, EventType.KEY_DOWN, event => this.onListKey(event)));
		if (this.box) {
			this.whileOpen.add(addDisposableListener(this.box, EventType.KEY_DOWN, event => this.onBoxKey(new StandardKeyboardEvent(event))));
		}
		this.whileOpen.add(disposableWindowInterval(this.ownWindow(), () => this.tick(), 1000));
		this.reconcile();
	}

	/** The agents a task can run as, and none, as a menu under the button. */
	private pickAgent(): void {
		const anchor = this.agentButton;
		if (!anchor) {
			return;
		}
		const none = toAction({
			id: '',
			label: localize('nexus.tasks.noAgentItem', "No Agent"),
			checked: this.state.agent === '',
			run: () => this.commandService.executeCommand('nexusAi.tasks.chooseAgent', ''),
		});
		const agents: IAction[] = this.state.agents.map(one => toAction({
			id: one.id,
			label: `${one.name}${one.readOnly ? ` (${localize('nexus.tasks.readOnly', "read-only")})` : ''}  ·  ${one.source}`,
			tooltip: one.description,
			checked: one.id === this.state.agent,
			run: () => this.commandService.executeCommand('nexusAi.tasks.chooseAgent', one.id),
		}));
		const create = toAction({
			id: 'new',
			label: localize('nexus.tasks.newAgent', "New Agent…"),
			run: () => this.commandService.executeCommand('nexusAi.tasks.newAgent'),
		});
		this.contextMenuService.showContextMenu({
			getAnchor: () => anchor,
			getActions: () => [none, new Separator(), ...agents, new Separator(), create],
			layer: 1,
			onHide: () => anchor.focus(),
		});
	}

	/** When the next start runs, as a menu: now, or one of the routines' triggers. */
	private pickWhen(): void {
		const anchor = this.whenButton;
		if (!anchor || this.state.whens.length === 0) {
			return;
		}
		const [now, ...triggers] = this.state.whens.map(one => toAction({
			id: one.id,
			label: one.label,
			checked: one.id === this.state.when,
			run: () => this.commandService.executeCommand('nexusAi.tasks.chooseWhen', one.id),
		}));
		this.contextMenuService.showContextMenu({
			getAnchor: () => anchor,
			getActions: () => [now, new Separator(), ...triggers],
			layer: 1,
			onHide: () => anchor.focus(),
		});
	}

	/** The routines above the tasks, reconciled by id so a switch keeps its focus across a push. */
	private drawRoutines(): void {
		const section = this.routinesSection;
		const list = this.routineList;
		if (!section || !list) {
			return;
		}
		const routines = this.state.routines;
		section.hidden = routines.length === 0;
		if (this.routinesCount) {
			setText(this.routinesCount, String(routines.length));
		}
		const seen = new Set<string>();
		let anchor: Element | null = null;
		for (const routine of routines) {
			seen.add(routine.id);
			let row = this.routineRows.get(routine.id);
			if (!row) {
				row = createRoutineRow(routine.id);
				this.routineRows.set(routine.id, row);
			}
			drawRoutineRow(row, routine);
			const next: Element | null = anchor ? anchor.nextElementSibling : list.firstElementChild;
			if (row.root !== next) {
				list.insertBefore(row.root, next);
			}
			anchor = row.root;
		}
		for (const [id, row] of this.routineRows) {
			if (!seen.has(id)) {
				row.root.remove();
				this.routineRows.delete(id);
			}
		}
	}

	/** An agent's card on the welcome: that agent for the next task, and the field filled with what to ask it. */
	private startWith(id: string): void {
		const agent = this.state.agents.find(one => one.id === id);
		if (!agent) {
			return;
		}
		void this.commandService.executeCommand('nexusAi.tasks.chooseAgent', id);
		this.fillInput(agent.starter || agent.description);
	}

	/** The models a task can run on, as a menu under the button, the chosen one checked. */
	private pickModel(): void {
		const anchor = this.modelButton;
		if (!anchor || this.state.models.length === 0) {
			return;
		}
		const actions: IAction[] = this.state.models.map(one => toAction({
			id: one.id,
			label: one.detail ? `${one.label}  ·  ${one.detail}` : one.label,
			tooltip: one.because,
			enabled: !one.disabled,
			checked: one.id === this.state.model,
			run: () => this.commandService.executeCommand('nexusAi.tasks.chooseModel', one.id),
		}));
		this.contextMenuService.showContextMenu({
			getAnchor: () => anchor,
			getActions: () => actions,
			// Over the window: a menu is drawn at the same height as the windows Nexus lays over the
			// workbench, and the later of two equals is the one on top.
			layer: 1,
			onHide: () => anchor.focus(),
		});
	}

	protected override focusOrder(): HTMLElement[] {
		// The list is one stop, its selected card; then what there is to press about that task;
		// then the field.
		const order: HTMLElement[] = [];
		const rows = this.rowsInOrder();
		const stop = this.rows.get(this.selected) ?? rows[0];
		for (const row of this.routineRows.values()) {
			order.push(row.toggle, row.run, row.remove);
		}
		if (stop) {
			order.push(stop.root);
		}
		order.push(...(this.detail?.focusables() ?? []));
		if (this.whenButton) {
			order.push(this.whenButton);
		}
		if (this.agentButton) {
			order.push(this.agentButton);
		}
		if (this.modelButton && !this.modelButton.disabled) {
			order.push(this.modelButton);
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
		// A question first: a task waiting on an answer is the one thing here waiting on the
		// reader. Then the selected card, then the field.
		const selected = this.rows.get(this.selected);
		if (selected?.drawn?.state === 'needs-you') {
			const allow = this.detail?.buttonFor('allow');
			if (allow) {
				return allow;
			}
		}
		return selected?.root ?? this.rowsInOrder()[0]?.root ?? this.input;
	}

	protected override onHidden(): void {
		this.summary = undefined;
		this.list = undefined;
		this.detail = undefined;
		this.selection = undefined;
		this.input = undefined;
		this.startButton = undefined;
		this.modelButton = undefined;
		this.modelLabel = undefined;
		this.agentButton = undefined;
		this.agentIcon = undefined;
		this.agentLabel = undefined;
		this.whenButton = undefined;
		this.whenLabel = undefined;
		this.startLabel = undefined;
		this.startIcon = undefined;
		this.routinesSection = undefined;
		this.routinesCount = undefined;
		this.routineList = undefined;
		this.routineRows.clear();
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
		this.selected = '';
		this.chosenHere = undefined;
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
		if (this.agentButton && this.agentLabel && this.agentIcon) {
			const chosen = this.state.agents.find(one => one.id === this.state.agent);
			setText(this.agentLabel, chosen?.name ?? localize('nexus.tasks.noAgent', "No Agent"));
			this.agentIcon.className = `codicon codicon-${chosen?.icon ?? 'person'}`;
			const label = localize('nexus.tasks.agentLabel', "Agent for the next task: {0}", chosen?.name ?? localize('nexus.tasks.noAgent', "No Agent"));
			setAttribute(this.agentButton, 'aria-label', label);
			setAttribute(this.agentButton, 'title', chosen ? `${label}\n${chosen.description}` : label);
			this.agentButton.classList.toggle('is-chosen', !!chosen);
		}
		this.detail?.setAgents(this.state.agents, this.state.agentsNote);
		const routine = this.state.when !== 'now';
		if (this.whenButton && this.whenLabel) {
			const chosen = this.state.whens.find(one => one.id === this.state.when);
			setText(this.whenLabel, routine ? chosen?.label ?? '' : localize('nexus.tasks.now', "Now"));
			const label = localize('nexus.tasks.whenLabel', "When the next task runs: {0}", chosen?.label ?? localize('nexus.tasks.now', "Now"));
			setAttribute(this.whenButton, 'aria-label', label);
			setAttribute(this.whenButton, 'title', label);
			this.whenButton.classList.toggle('is-chosen', routine);
		}
		if (this.startLabel && this.startIcon) {
			setText(this.startLabel, routine ? localize('nexus.tasks.saveRoutine', "Save Routine") : localize('nexus.tasks.startTask', "Start"));
			this.startIcon.className = `codicon codicon-${routine ? 'history' : 'play'}`;
		}
		this.drawRoutines();
		if (this.modelButton && this.modelLabel) {
			setText(this.modelLabel, this.state.model || localize('nexus.tasks.noModel', "No Model"));
			const label = localize('nexus.tasks.modelLabel', "Model for the next task: {0}", this.state.model || localize('nexus.tasks.noModel', "No Model"));
			setAttribute(this.modelButton, 'aria-label', label);
			setAttribute(this.modelButton, 'title', label);
			this.modelButton.disabled = this.state.models.length === 0;
		}

		// Newest first: the task somebody came here about is nearly always the last one started.
		const tasks = [...this.state.tasks].sort((a, b) => b.startedAt - a.startedAt);
		if (this.selected && !tasks.some(one => one.id === this.selected)) {
			this.selected = tasks[0]?.id ?? '';
		}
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
		this.box?.classList.toggle('is-empty', tasks.length === 0 && this.state.routines.length === 0);
		this.box?.classList.toggle('has-no-tasks', tasks.length === 0);
		this.detail?.setEmptyText(this.state.empty);
		this.drawSelection();
		if (said.length > 0) {
			this.announce(said.join(' '));
		}
	}

	private createRow(id: string): IRowElements {
		// The card is an option of the listbox: Enter reads it, the arrows walk past it, and a
		// screen reader is given the whole sentence rather than the punctuation of the pieces.
		const root = $('.nexus-tasks-row');
		root.setAttribute('role', 'option');
		root.setAttribute('data-nexus-task', id);
		root.setAttribute('data-nexus-action', 'select');
		root.tabIndex = -1;

		const top = root.appendChild($('.nexus-tasks-row-top'));
		const mark = top.appendChild($('span.nexus-tasks-mark'));
		mark.setAttribute('aria-hidden', 'true');
		const title = top.appendChild($('span.nexus-tasks-title'));
		// Not read out: the elapsed time is already in the spoken sentence, and a number that
		// changes every second would otherwise be a sentence that changes every second.
		const elapsed = top.appendChild($('span.nexus-tasks-elapsed'));
		elapsed.setAttribute('aria-hidden', 'true');

		const line = root.appendChild($('.nexus-tasks-line'));
		const word = line.appendChild($('span.nexus-tasks-word'));
		const label = line.appendChild($('span.nexus-tasks-label'));
		const because = root.appendChild($('.nexus-tasks-because'));

		const progress = root.appendChild($('.nexus-tasks-row-progress'));
		progress.setAttribute('aria-hidden', 'true');
		const track = progress.appendChild($('.nexus-tasks-progress-track'));
		const progressFill = track.appendChild($('.nexus-tasks-progress-fill'));
		const step = progress.appendChild($('span.nexus-tasks-row-step'));

		const bottom = root.appendChild($('.nexus-tasks-row-bottom'));
		const agent = bottom.appendChild($('span.nexus-tasks-agent'));
		const agentIcon = agent.appendChild($('span.codicon'));
		agentIcon.setAttribute('aria-hidden', 'true');
		const agentName = agent.appendChild($('span'));
		const routine = bottom.appendChild($('span.nexus-tasks-routine-badge'));
		routine.appendChild($('span.codicon.codicon-history')).setAttribute('aria-hidden', 'true');
		routine.appendChild($('span')).textContent = localize('nexus.tasks.routineBadge', "Routine");
		const model = bottom.appendChild($('span.nexus-tasks-chip.nexus-tasks-model'));
		const counts = bottom.appendChild($('span.nexus-tasks-counts'));
		const files = counts.appendChild($('span.nexus-tasks-files'));
		const added = counts.appendChild($('span.nexus-tasks-added'));
		const removed = counts.appendChild($('span.nexus-tasks-removed'));

		return { id, root, mark, title, elapsed, word, label, because, progress, progressFill, step, agent, agentIcon, agentName, routine, model, files, added, removed, drawn: undefined };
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

		setAttribute(row.root, 'aria-label', task.spoken);
		setAttribute(row.root, 'title', task.label);
		setText(row.title, task.title);
		setText(row.word, task.word);
		setText(row.label, task.label);
		setText(row.because, task.state === 'needs-you' ? task.because : '');
		const bar = task.progress >= 0;
		row.root.classList.toggle('has-progress', bar);
		if (bar) {
			row.progressFill.style.transform = `scaleX(${task.progress})`;
		}
		setText(row.step, bar ? task.step : '');
		setText(row.agentName, task.agent);
		row.agent.hidden = !task.agent;
		setAttribute(row.agentIcon, 'class', `codicon codicon-${task.agentIcon || 'hubot'}`);
		row.routine.hidden = !task.routine;
		setAttribute(row.routine, 'title', task.routine ? localize('nexus.tasks.startedByRoutine', "Started by the routine \"{0}\"", task.routine) : '');
		setText(row.model, task.model);
		setText(row.files, task.files);
		setText(row.added, task.added);
		setText(row.removed, task.removed);
		setAttribute(row.elapsed, 'data-nexus-started', String(task.startedAt));
		setAttribute(row.elapsed, 'data-nexus-ended', String(task.endedAt));
		setText(row.elapsed, elapsedOf(task.startedAt, task.endedAt, Date.now()));
		return transition;
	}

	/** The selected card marked, the rest not, and the right half told which task it is about. */
	private drawSelection(): void {
		const selected = this.rows.get(this.selected);
		for (const row of this.rows.values()) {
			const on = row === selected;
			setAttribute(row.root, 'aria-selected', String(on));
			row.root.tabIndex = on ? 0 : -1;
			row.root.classList.toggle('is-selected', on);
		}
		// With nothing selected the first card is still the list's stop in the Tab ring.
		if (!selected) {
			const first = this.rowsInOrder()[0];
			if (first) {
				first.root.tabIndex = 0;
			}
		}
		this.selection?.moveTo(selected?.root);
		const task = selected?.drawn;
		if (!task) {
			this.body?.classList.remove('is-reading');
		}
		this.detail?.setRow(task, task ? actionsFor(task) : [], task ? elapsedOf(task.startedAt, task.endedAt, Date.now()) : '');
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
			// The card moved while it rose; the selection mark is put back under it.
			if (this.rows.get(this.selected)?.root === root) {
				this.selection?.layout(root);
			}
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
		root.removeAttribute('role');
		// Removed by a timer whatever the animation does: with motion off it never ends, and a row
		// that only looks gone is a row a push can still find.
		const timer = disposableTimeout(() => {
			root.remove();
			this.leaving.delete(id);
			this.selection?.layout(this.rows.get(this.selected)?.root);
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
		const selected = this.rows.get(this.selected)?.drawn;
		if (selected) {
			this.detail?.setElapsed(elapsedOf(selected.startedAt, selected.endedAt, now));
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

	// --- selection -------------------------------------------------------------------------------

	/**
	 * Draws the task as selected at once and tells the extension, which sends its detail. `read`
	 * is a click or Enter, which in a narrow window is the reader asking to read it: the detail
	 * covers the list. The arrows only move the selection.
	 */
	private select(id: string, read: boolean): void {
		const changed = id !== this.selected;
		this.selected = id;
		this.chosenHere = id;
		if (read) {
			this.body?.classList.add('is-reading');
		}
		if (changed) {
			this.drawSelection();
			void this.commandService.executeCommand('nexusAi.tasks.select', id);
		}
	}

	private onListKey(event: { readonly keyCode: KeyCode; preventDefault(): void; stopPropagation(): void }): void {
		const rows = this.rowsInOrder();
		if (rows.length === 0) {
			return;
		}
		const at = Math.max(0, rows.findIndex(row => row.id === this.selected));
		let next: IRowElements | undefined;
		switch (event.keyCode) {
			case KeyCode.DownArrow: next = rows[Math.min(rows.length - 1, at + 1)]; break;
			case KeyCode.UpArrow: next = rows[Math.max(0, at - 1)]; break;
			case KeyCode.Home: next = rows[0]; break;
			case KeyCode.End: next = rows[rows.length - 1]; break;
			case KeyCode.Enter:
			case KeyCode.Space:
			case KeyCode.RightArrow: {
				event.preventDefault();
				event.stopPropagation();
				this.select(rows[at].id, true);
				this.detail?.focusables()[0]?.focus();
				return;
			}
			default: return;
		}
		event.preventDefault();
		event.stopPropagation();
		if (next) {
			this.select(next.id, false);
			next.root.focus();
		}
	}

	/** F6 moves between the list, the task and the field; Ctrl+Enter presses the task's primary button, Ctrl+. stops it. */
	private onBoxKey(event: StandardKeyboardEvent): void {
		if (event.equals(KeyCode.F6) || event.equals(KeyMod.Shift | KeyCode.F6)) {
			const active = this.box?.ownerDocument.activeElement;
			const regions: { readonly holds: HTMLElement | undefined; readonly entry: HTMLElement | undefined }[] = [
				{ holds: this.list, entry: this.rows.get(this.selected)?.root ?? this.rowsInOrder()[0]?.root },
				{ holds: this.detail?.root, entry: this.detail?.focusables()[0] },
				{ holds: this.foot, entry: this.input },
			].filter(one => !!one.entry);
			const at = regions.findIndex(one => isHTMLElement(active) && !!one.holds?.contains(active));
			const step = event.shiftKey ? -1 : 1;
			regions[(Math.max(0, at) + step + regions.length) % regions.length]?.entry?.focus();
			event.preventDefault();
			event.stopPropagation();
			return;
		}
		if (event.target === this.input) {
			return;
		}
		if (event.equals(KeyMod.CtrlCmd | KeyCode.Enter)) {
			const task = this.rows.get(this.selected)?.drawn;
			const primary = task ? actionsFor(task).find(one => one.primary) : undefined;
			if (primary) {
				this.detail?.buttonFor(primary.action)?.click();
				event.preventDefault();
				event.stopPropagation();
			}
		} else if (event.equals(KeyMod.CtrlCmd | KeyCode.Period)) {
			const stop = this.detail?.buttonFor('stop');
			if (stop) {
				stop.click();
				event.preventDefault();
				event.stopPropagation();
			}
		}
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
	 * Puts the focus back where it was, by name. The same action on the same task first, since a
	 * rebuilt strip has a new button under the old name; then the task's card; then the top card,
	 * for a reader whose task has gone; then the field.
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
		const same = row ? (wanted.action === 'select' ? row.root : wanted.id === this.selected ? this.detail?.buttonFor(wanted.action) : undefined) : undefined;
		(same ?? row?.root ?? this.rowsInOrder()[0]?.root ?? this.input ?? box).focus();
	}

	// --- intents ---------------------------------------------------------------------------------

	private onClick(event: MouseEvent): void {
		const target = event.target;
		// From an Element, not only an HTMLElement: a click on a codicon or an SVG glyph reports
		// the glyph as its target, and a handler that narrows to HTMLElement first throws away
		// every click a mouse makes on one.
		const source = isHTMLElement(target) || isSVGElement(target) ? target : undefined;
		const routine = source?.closest<HTMLElement>('[data-nexus-routine-action]');
		if (routine) {
			const id = routine.getAttribute('data-nexus-routine') ?? '';
			switch (routine.getAttribute('data-nexus-routine-action')) {
				case 'toggle':
					void this.commandService.executeCommand('nexusAi.tasks.routineToggle', id);
					return;
				case 'run':
					void this.commandService.executeCommand('nexusAi.tasks.routineRun', id);
					return;
				case 'delete':
					void this.commandService.executeCommand('nexusAi.tasks.routineDelete', id);
					return;
				default:
					return;
			}
		}
		if (source?.closest('[data-nexus-back]')) {
			this.body?.classList.remove('is-reading');
			this.rows.get(this.selected)?.root.focus();
			return;
		}
		const button = source?.closest<HTMLElement>('[data-nexus-action]');
		const action = button?.getAttribute('data-nexus-action') ?? '';
		const id = button?.getAttribute('data-nexus-task') ?? '';
		if (!button || !action || !id || button.hasAttribute('disabled')) {
			return;
		}
		if (action === 'select') {
			this.select(id, true);
			return;
		}
		// Disabled the moment it is pressed, and switched back on by the next push: two clicks in
		// the time one round trip takes would apply a change twice. Opening something twice opens
		// it once, so those are left alone.
		if (action !== 'open' && action !== 'openFile') {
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
			case 'openFile':
				void this.commandService.executeCommand('nexusAi.tasks.openFile', id, button.getAttribute('data-nexus-path') ?? '', button.getAttribute('data-nexus-kind') ?? 'M');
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

	/** A starting point from the empty window: the field filled with it, and the caret at its end. */
	private fillInput(text: string): void {
		const input = this.input;
		if (!input || !text) {
			return;
		}
		input.value = text;
		this.sayRefusal('');
		input.focus();
		input.setSelectionRange(text.length, text.length);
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
 * no anchor. Rows on their way out, the selection mark and anything else that is not a task are
 * stepped over: they are in the list but not in the order.
 */
function keptAfter(anchor: Element | null, list: HTMLElement): Element | null {
	let next = anchor ? anchor.nextElementSibling : list.firstElementChild;
	while (next && (next.classList.contains('is-leaving') || !next.hasAttribute('data-nexus-task'))) {
		next = next.nextElementSibling;
	}
	return next;
}

/** One routine's elements, kept so a push rewrites what changed. */
interface IRoutineElements {
	readonly root: HTMLElement;
	readonly icon: HTMLElement;
	readonly title: HTMLElement;
	readonly trigger: HTMLElement;
	readonly next: HTMLElement;
	readonly agent: HTMLElement;
	readonly toggle: HTMLButtonElement;
	readonly run: HTMLButtonElement;
	readonly remove: HTMLButtonElement;
}

function routineButton(parent: HTMLElement, id: string, action: string, icon: string, label: string): HTMLButtonElement {
	const button = parent.appendChild($<HTMLButtonElement>(`button.nexus-tasks-routine-button.codicon.codicon-${icon}`));
	button.setAttribute('data-nexus-routine', id);
	button.setAttribute('data-nexus-routine-action', action);
	button.setAttribute('aria-label', label);
	button.title = label;
	return button;
}

function createRoutineRow(id: string): IRoutineElements {
	const root = $('li.nexus-tasks-routine');
	root.setAttribute('data-nexus-routine-row', id);
	const icon = root.appendChild($('span.nexus-tasks-routine-icon.codicon'));
	icon.setAttribute('aria-hidden', 'true');
	const text = root.appendChild($('.nexus-tasks-routine-text'));
	const title = text.appendChild($('span.nexus-tasks-routine-title'));
	const trigger = text.appendChild($('span.nexus-tasks-routine-trigger'));
	const next = text.appendChild($('span.nexus-tasks-routine-next'));
	const agent = text.appendChild($('span.nexus-tasks-agent'));
	agent.appendChild($('span.codicon')).setAttribute('aria-hidden', 'true');
	agent.appendChild($('span'));
	const tools = root.appendChild($('.nexus-tasks-routine-tools'));
	const run = routineButton(tools, id, 'run', 'play', localize('nexus.tasks.routineRun', "Run Now"));
	const remove = routineButton(tools, id, 'delete', 'trash', localize('nexus.tasks.routineDelete', "Delete Routine"));
	// A switch, as a setting is: on is the thumb to the right, in the accent, and it slides there.
	const toggle = tools.appendChild($<HTMLButtonElement>('button.nexus-tasks-switch'));
	toggle.setAttribute('role', 'switch');
	toggle.setAttribute('data-nexus-routine', id);
	toggle.setAttribute('data-nexus-routine-action', 'toggle');
	toggle.appendChild($('span.nexus-tasks-switch-thumb')).setAttribute('aria-hidden', 'true');
	return { root, icon, title, trigger, next, agent, toggle, run, remove };
}

function drawRoutineRow(row: IRoutineElements, routine: INexusRoutineRow): void {
	setAttribute(row.icon, 'class', `nexus-tasks-routine-icon codicon codicon-${routine.icon}`);
	setText(row.title, routine.title);
	setText(row.trigger, routine.trigger);
	setText(row.next, routine.next);
	setAttribute(row.next, 'title', routine.last);
	row.root.classList.toggle('is-off', !routine.enabled);
	row.root.classList.toggle('is-paused', routine.paused);
	row.agent.hidden = !routine.agent;
	setAttribute(row.agent.firstElementChild as HTMLElement, 'class', `codicon codicon-${routine.agentIcon || 'hubot'}`);
	setText(row.agent.lastElementChild as HTMLElement, routine.agent);
	setAttribute(row.toggle, 'aria-checked', String(routine.enabled));
	const label = routine.enabled
		? localize('nexus.tasks.routineOn', "Routine \"{0}\" is on", routine.title)
		: localize('nexus.tasks.routineOff', "Routine \"{0}\" is off", routine.title);
	setAttribute(row.toggle, 'aria-label', label);
	setAttribute(row.toggle, 'title', label);
	setAttribute(row.root, 'title', `${routine.trigger} · ${routine.model}\n${routine.last}`);
}

function action(name: string, label: string, primary = false): INexusTaskAction {
	return { action: name, label, primary };
}

/** What a finished task offers, in the order the buttons sit. Each only where the extension says it may. */
function finishedActions(row: INexusTaskRow, applyIsPrimary: boolean): INexusTaskAction[] {
	return [
		...(row.canApply ? [action('apply', localize('nexus.tasks.apply', "Apply to Workspace"), applyIsPrimary)] : []),
		...(row.canReview ? [action('review', localize('nexus.tasks.review', "Review"))] : []),
		...(row.canKeep ? [action('keep', localize('nexus.tasks.keep', "Keep the Branch"))] : []),
		...(row.canOpenWindow ? [action('openWindow', localize('nexus.tasks.openWindow', "Open in a New Window"))] : []),
		...(row.canDiscard ? [action('discard', localize('nexus.tasks.discard', "Discard"))] : []),
	];
}

/**
 * The buttons a task gets for its state. The extension decides whether each may be pressed (the
 * `can*` flags); this decides only which ones a state is about and which is the primary - the
 * one thing to press. Apply is primary until it has been applied; Continue outranks it on a task
 * the editor closed under, since finishing is what that task is for. "Always" only where the
 * question takes it.
 */
export function actionsFor(row: INexusTaskRow): INexusTaskAction[] {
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
					...(row.canAllowAlways ? [action('allowAlways', localize('nexus.tasks.allowAlways', "Always Allow"))] : []),
					action('deny', localize('nexus.tasks.deny', "Deny")),
					...stop,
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
