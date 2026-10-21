/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// NEXUS PATCH

import { $, addDisposableListener, clearNode, EventType, isHTMLElement, isSVGElement } from '../../../../base/browser/dom.js';
import { accordionEnter, springAnimate } from '../../../../base/browser/ui/nexusMotion/nexusMotion.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { nexusMotion, nexusSprings } from '../../../../base/common/nexusMotion.js';
import { localize } from '../../../../nls.js';
import type { INexusTaskAgentCard, INexusTaskRow } from './tasksWindow.js';

// One background task, read in full beside the list.
//
// The list says what each task is doing in a line; this says how it got there: the question, every
// step the agent took with what was behind it, what it wrote back, the tests, what it cost, and the
// files it changed - each of which opens its own diff. A task asking something has the question
// pinned at the top, over the transcript, because it is the one thing here waiting on the reader.
//
// It is alive in the way the list is: a running task sends a new detail every few hundred
// milliseconds, so nothing is rebuilt that can be rewritten. Turns are found by id and steps by
// key, a step that changed has its class, label and time written again, a new one is appended
// (and arrives as an accordion's content does), and the answer's text is set only where it
// differs. The transcript stays pinned to its end while the reader is at the end, and stays where
// the reader put it otherwise, with a button to go back down.
//
// The extension composes every sentence and decides every button; the window passes the row it
// already has, so the header and the buttons are right the moment a task is selected, before its
// transcript has come back.

/** One step of one turn. Mirrored in the extension; a test there holds the two field lists together. */
export interface INexusTaskStep {
	readonly key: string;
	readonly kind: string;
	readonly label: string;
	readonly detail: string;
	readonly ms: number;
	readonly state: string;
}

export interface INexusTaskTurn {
	readonly id: string;
	readonly asked: string;
	readonly text: string;
	readonly done: boolean;
	readonly error: string;
	readonly steps: readonly INexusTaskStep[];
	readonly tests: string;
	readonly testsTone: string;
	readonly usage: string;
}

export interface INexusTaskFile {
	readonly path: string;
	readonly kind: string;
	readonly added: string;
	readonly removed: string;
}

export interface INexusTaskDetail {
	readonly id: string;
	readonly rev: number;
	readonly turns: readonly INexusTaskTurn[];
	readonly earlier: string;
	readonly files: readonly INexusTaskFile[];
	readonly filesTitle: string;
	readonly usage: string;
	readonly asking: string;
	readonly error: string;
	readonly worktree: string;
	readonly base: string;
}

/** A button the detail draws: what it does, what it says, and whether it is the one to press. */
export interface INexusTaskAction {
	readonly action: string;
	readonly label: string;
	readonly primary: boolean;
}

/** The three answers to a question, drawn on the card rather than in the bar. */
const ANSWERS = new Set(['allow', 'allowAlways', 'deny']);

/** How close to the end of the transcript still counts as being at the end. */
const AT_END_PX = 24;

interface IStepElements {
	readonly root: HTMLElement;
	readonly dot: HTMLElement;
	readonly label: HTMLElement;
	readonly ms: HTMLElement;
	readonly detail: HTMLElement;
	drawn: INexusTaskStep | undefined;
}

interface ITurnElements {
	readonly root: HTMLElement;
	readonly asked: HTMLElement;
	readonly steps: HTMLElement;
	readonly answer: HTMLElement;
	readonly error: HTMLElement;
	readonly tests: HTMLElement;
	readonly usage: HTMLElement;
	readonly stepRows: Map<string, IStepElements>;
}

export class NexusTaskDetail {

	private readonly empty: HTMLElement;
	private readonly emptyText: HTMLElement;
	private readonly starters: HTMLElement;
	private readonly startersNote: HTMLElement;
	private startersKey = '';
	private readonly page: HTMLElement;
	private readonly mark: HTMLElement;
	private readonly title: HTMLElement;
	private readonly statePill: HTMLElement;
	private readonly model: HTMLElement;
	private readonly agent: HTMLElement;
	private readonly branch: HTMLElement;
	private readonly elapsed: HTMLElement;
	private readonly where: HTMLElement;
	private readonly progress: HTMLElement;
	private readonly progressFill: HTMLElement;
	private readonly progressLabel: HTMLElement;
	private readonly ask: HTMLElement;
	private readonly askWhat: HTMLElement;
	private readonly askBecause: HTMLElement;
	private readonly askButtons: HTMLElement;
	private readonly scroller: HTMLElement;
	private readonly earlier: HTMLElement;
	private readonly turnList: HTMLElement;
	private readonly filesTitle: HTMLElement;
	private readonly fileList: HTMLElement;
	private readonly error: HTMLElement;
	private readonly usage: HTMLElement;
	private readonly jump: HTMLButtonElement;
	private readonly bar: HTMLElement;
	private readonly turns = new Map<string, ITurnElements>();
	/** The steps the reader opened, by key, so a redraw does not fold them again. */
	private readonly opened = new Set<string>();

	private row: INexusTaskRow | undefined;
	private detail: INexusTaskDetail | undefined;
	private actionKey = '';
	private filesKey = '';
	private askKey = '';
	/** Every button the detail draws, in order, for the window's Tab ring. */
	private buttons: HTMLButtonElement[] = [];
	private starterButtons: HTMLButtonElement[] = [];
	private fileButtons: HTMLButtonElement[] = [];

	constructor(
		readonly root: HTMLElement,
		private readonly whileOpen: DisposableStore,
		private readonly onStarter: (agentId: string) => void,
	) {
		root.classList.add('nexus-tasks-detail');

		// --- nothing selected, nothing started ---
		const empty = this.empty = root.appendChild($('.nexus-tasks-hero'));
		const art = empty.appendChild($('.nexus-tasks-hero-art'));
		art.setAttribute('aria-hidden', 'true');
		for (const name of ['git-branch', 'sparkle', 'check']) {
			art.appendChild($(`span.nexus-tasks-hero-glyph.codicon.codicon-${name}`));
		}
		const heading = empty.appendChild($('h3.nexus-tasks-hero-title'));
		heading.textContent = localize('nexus.tasks.hero.title', "Hand work to an agent and keep coding");
		this.emptyText = empty.appendChild($('p.nexus-tasks-hero-text'));
		const promise = empty.appendChild($('p.nexus-tasks-hero-promise'));
		promise.textContent = localize('nexus.tasks.hero.promise', "Each task works in its own copy of the repository. Your files stay as they are until you apply the changes.");
		const grid = this.starters = empty.appendChild($('.nexus-tasks-starters'));
		grid.setAttribute('role', 'group');
		grid.setAttribute('aria-label', localize('nexus.tasks.starters', "Agents to start with"));
		this.startersNote = empty.appendChild($('p.nexus-tasks-hero-note'));

		// --- one task ---
		const page = this.page = root.appendChild($('.nexus-tasks-page'));
		const head = page.appendChild($('.nexus-tasks-detail-head'));
		const back = head.appendChild($<HTMLButtonElement>('button.nexus-tasks-back.codicon.codicon-arrow-left'));
		back.setAttribute('data-nexus-back', '');
		back.setAttribute('aria-label', localize('nexus.tasks.back', "Back to the List"));
		back.title = localize('nexus.tasks.back', "Back to the List");
		this.mark = head.appendChild($('span.nexus-tasks-mark.nexus-tasks-detail-mark'));
		this.mark.setAttribute('aria-hidden', 'true');
		const titles = head.appendChild($('.nexus-tasks-detail-titles'));
		const titleLine = titles.appendChild($('.nexus-tasks-detail-title-line'));
		this.title = titleLine.appendChild($('h3.nexus-tasks-detail-title'));
		this.statePill = titleLine.appendChild($('span.nexus-tasks-pill'));
		const meta = titles.appendChild($('.nexus-tasks-detail-meta'));
		this.agent = metaItem(meta, 'hubot', 'nexus-tasks-detail-agent');
		this.model = meta.appendChild($('span.nexus-tasks-chip'));
		this.branch = metaItem(meta, 'git-branch', 'nexus-tasks-detail-branch');
		this.elapsed = metaItem(meta, 'clock', 'nexus-tasks-detail-elapsed');
		this.where = metaItem(meta, 'folder', 'nexus-tasks-detail-where');

		const progress = this.progress = page.appendChild($('.nexus-tasks-progress'));
		const track = progress.appendChild($('.nexus-tasks-progress-track'));
		track.setAttribute('role', 'progressbar');
		track.setAttribute('aria-valuemin', '0');
		track.setAttribute('aria-valuemax', '100');
		this.progressFill = track.appendChild($('.nexus-tasks-progress-fill'));
		this.progressLabel = progress.appendChild($('span.nexus-tasks-progress-label'));

		const ask = this.ask = page.appendChild($('.nexus-tasks-ask'));
		ask.setAttribute('role', 'group');
		ask.setAttribute('aria-label', localize('nexus.tasks.ask', "Waiting for your answer"));
		const askHead = ask.appendChild($('.nexus-tasks-ask-head'));
		askHead.appendChild($('span.codicon.codicon-shield')).setAttribute('aria-hidden', 'true');
		askHead.appendChild($('span')).textContent = localize('nexus.tasks.askTitle', "The agent wants to");
		this.askWhat = ask.appendChild($('code.nexus-tasks-ask-what'));
		this.askBecause = ask.appendChild($('p.nexus-tasks-ask-because'));
		this.askButtons = ask.appendChild($('.nexus-tasks-ask-buttons'));

		const scroller = this.scroller = page.appendChild($('.nexus-tasks-scroll'));
		const activity = scroller.appendChild($('section.nexus-tasks-section'));
		activity.appendChild($('h4.nexus-tasks-section-title')).textContent = localize('nexus.tasks.activity', "Activity");
		this.earlier = activity.appendChild($('.nexus-tasks-earlier'));
		this.turnList = activity.appendChild($('.nexus-tasks-turns'));
		this.error = scroller.appendChild($('.nexus-tasks-error'));
		this.error.setAttribute('role', 'alert');
		const files = scroller.appendChild($('section.nexus-tasks-section.nexus-tasks-files-section'));
		this.filesTitle = files.appendChild($('h4.nexus-tasks-section-title'));
		this.fileList = files.appendChild($('ul.nexus-tasks-file-list'));
		this.usage = scroller.appendChild($('.nexus-tasks-usage'));

		const jump = this.jump = page.appendChild($<HTMLButtonElement>('button.nexus-tasks-jump'));
		jump.appendChild($('span.codicon.codicon-arrow-down')).setAttribute('aria-hidden', 'true');
		jump.appendChild($('span')).textContent = localize('nexus.tasks.jump', "Latest Activity");
		jump.hidden = true;

		this.bar = page.appendChild($('.nexus-tasks-detail-actions'));

		this.whileOpen.add(addDisposableListener(root, EventType.CLICK, event => this.onClick(event)));
		this.whileOpen.add(addDisposableListener(scroller, EventType.SCROLL, () => {
			if (this.atEnd()) {
				jump.hidden = true;
			}
		}));
		this.draw();
	}

	/** The empty window's sentence, from the extension. */
	setEmptyText(text: string): void {
		setText(this.emptyText, text);
	}

	/**
	 * The agents, as the welcome's cards: each one a way to start, its brief chosen and the field
	 * filled with what to ask it. Rebuilt only when the list changed.
	 */
	setAgents(agents: readonly INexusTaskAgentCard[], note: string): void {
		setText(this.startersNote, note);
		const key = agents.map(one => `${one.id}|${one.name}|${one.icon}|${one.description}|${one.readOnly}`).join('\n');
		if (key === this.startersKey) {
			return;
		}
		this.startersKey = key;
		clearNode(this.starters);
		this.starterButtons = agents.map(one => {
			const card = this.starters.appendChild($<HTMLButtonElement>('button.nexus-tasks-starter'));
			card.setAttribute('data-nexus-starter', one.id);
			card.appendChild($(`span.nexus-tasks-starter-icon.codicon.codicon-${one.icon}`)).setAttribute('aria-hidden', 'true');
			const title = card.appendChild($('span.nexus-tasks-starter-title'));
			title.appendChild($('span')).textContent = one.name;
			const tag = title.appendChild($('span.nexus-tasks-starter-tag'));
			tag.textContent = one.readOnly ? localize('nexus.tasks.readOnlyTag', "read-only") : one.source;
			card.appendChild($('span.nexus-tasks-starter-text')).textContent = one.description;
			return card;
		});
	}

	/**
	 * The task to show, from the list. A different task is a fresh page: the transcript of the last
	 * one is dropped, since showing it under another task's header for the moment the new one takes
	 * to arrive is showing something false.
	 */
	setRow(row: INexusTaskRow | undefined, actions: readonly INexusTaskAction[], elapsed: string): void {
		const changed = row?.id !== this.row?.id;
		this.row = row;
		if (changed) {
			this.detail = undefined;
			this.clearTranscript();
			if (row) {
				springAnimate(this.page, [
					{ opacity: 0, filter: `blur(${nexusMotion.blur}px)` },
					{ opacity: 1, filter: 'blur(0px)' },
				], nexusSprings.tabsPanel);
			}
		}
		this.draw();
		this.drawActions(actions);
		this.setElapsed(elapsed);
	}

	/** The transcript and files of the task shown. One for another task, or older than the last, is dropped. */
	setDetail(detail: INexusTaskDetail): void {
		if (!this.row || detail.id !== this.row.id || (this.detail && detail.rev <= this.detail.rev)) {
			return;
		}
		const pinned = this.atEnd();
		const grew = this.drawTurns(detail);
		this.detail = detail;
		this.drawFiles(detail);
		setText(this.earlier, detail.earlier);
		setText(this.error, detail.error);
		setText(this.usage, detail.usage);
		setAttribute(this.where, 'title', detail.base);
		setText(this.where.lastElementChild as HTMLElement, detail.worktree);
		this.drawAsk();
		if (pinned) {
			this.scroller.scrollTop = this.scroller.scrollHeight;
		} else if (grew) {
			this.jump.hidden = false;
		}
	}

	setElapsed(text: string): void {
		setText(this.elapsed.lastElementChild as HTMLElement, text);
	}

	/** The buttons, in order, for the window's Tab ring. */
	focusables(): HTMLElement[] {
		if (!this.row) {
			return [...this.starterButtons];
		}
		const steps: HTMLElement[] = [];
		for (const turn of this.turns.values()) {
			for (const step of turn.stepRows.values()) {
				steps.push(step.label.parentElement!);
			}
		}
		const files = this.fileButtons;
		const answers = this.buttons.filter(one => ANSWERS.has(one.getAttribute('data-nexus-action') ?? ''));
		const rest = this.buttons.filter(one => !answers.includes(one));
		return [...answers, ...steps, ...files, ...(this.jump.hidden ? [] : [this.jump]), ...rest];
	}

	buttonFor(action: string): HTMLButtonElement | undefined {
		return this.buttons.find(one => one.getAttribute('data-nexus-action') === action);
	}

	/** Switched back on by every push: a pressed button is disabled until the extension answers. */
	enableButtons(): void {
		for (const button of this.buttons) {
			button.removeAttribute('disabled');
		}
	}

	// --- drawing ---------------------------------------------------------------------------------

	private draw(): void {
		const row = this.row;
		this.empty.hidden = !!row;
		this.page.hidden = !row;
		if (!row) {
			return;
		}
		for (const name of [...this.mark.classList]) {
			if (name.startsWith('is-') || name.startsWith('codicon')) {
				this.mark.classList.remove(name);
			}
		}
		this.mark.classList.add(`is-${row.state}`, ...glyphFor(row.state));
		this.page.setAttribute('data-nexus-state', row.state);
		setText(this.title, row.title);
		setAttribute(this.title, 'title', row.title);
		setText(this.statePill, row.word);
		setAttribute(this.statePill, 'data-nexus-state', row.state);
		setText(this.agent.lastElementChild as HTMLElement, row.agent);
		setAttribute(this.agent.firstElementChild as HTMLElement, 'class', `codicon codicon-${row.agentIcon || 'hubot'}`);
		setText(this.model, row.model);
		setText(this.branch.lastElementChild as HTMLElement, row.branch);
		this.branch.hidden = !row.branch;

		const showing = row.progress >= 0;
		this.progress.hidden = !showing;
		if (showing) {
			const percent = Math.round(row.progress * 100);
			this.progressFill.style.transform = `scaleX(${row.progress})`;
			const track = this.progressFill.parentElement!;
			setAttribute(track, 'aria-valuenow', String(percent));
			setAttribute(track, 'aria-valuetext', row.step);
			setText(this.progressLabel, row.step);
		}
		this.drawAsk();
	}

	private drawAsk(): void {
		const row = this.row;
		const asking = !!row && row.state === 'needs-you' && row.canAnswer;
		const wasHidden = this.ask.hidden;
		this.ask.hidden = !asking;
		if (!asking) {
			this.askKey = '';
			return;
		}
		setText(this.askWhat, this.detail?.asking || row.label);
		setText(this.askBecause, row.because);
		const key = `${row.id}:${row.label}`;
		if (wasHidden || key !== this.askKey) {
			this.askKey = key;
			accordionEnter(this.ask);
		}
	}

	private drawActions(actions: readonly INexusTaskAction[]): void {
		const row = this.row;
		if (!row) {
			return;
		}
		const all = [...actions, ...(row.canOpen ? [{ action: 'open', label: localize('nexus.tasks.openInPanel', "Open in Panel"), primary: false }] : [])];
		const key = `${row.id} ${all.map(one => one.primary ? `${one.action}!` : one.action).join(' ')}`;
		if (key === this.actionKey) {
			this.enableButtons();
			return;
		}
		this.actionKey = key;
		clearNode(this.askButtons);
		clearNode(this.bar);
		this.buttons = all.map(one => {
			const host = ANSWERS.has(one.action) ? this.askButtons : this.bar;
			const button = host.appendChild($<HTMLButtonElement>('button.nexus-tasks-button'));
			button.classList.toggle('is-primary', one.primary);
			button.textContent = one.label;
			button.setAttribute('data-nexus-action', one.action);
			button.setAttribute('data-nexus-task', row.id);
			return button;
		});
		this.bar.hidden = !this.buttons.some(one => one.parentElement === this.bar);
	}

	private clearTranscript(): void {
		clearNode(this.turnList);
		clearNode(this.fileList);
		this.fileButtons = [];
		this.turns.clear();
		this.opened.clear();
		this.filesKey = '';
		this.askKey = '';
		this.jump.hidden = true;
		setText(this.earlier, '');
		setText(this.error, '');
		setText(this.usage, '');
		setText(this.filesTitle, '');
		setText(this.where.lastElementChild as HTMLElement, '');
		this.scroller.scrollTop = 0;
	}

	/** Draws what differs. True where something was added at the end, which the reader may not be looking at. */
	private drawTurns(detail: INexusTaskDetail): boolean {
		const first = !this.detail;
		let grew = false;
		const seen = new Set<string>();
		let anchor: Element | null = null;
		for (const turn of detail.turns) {
			seen.add(turn.id);
			let elements = this.turns.get(turn.id);
			if (!elements) {
				elements = this.createTurn(turn.id);
				this.turns.set(turn.id, elements);
				grew = true;
			}
			const next: Element | null = anchor ? anchor.nextElementSibling : this.turnList.firstElementChild;
			if (elements.root !== next) {
				this.turnList.insertBefore(elements.root, next);
			}
			anchor = elements.root;
			if (this.drawTurn(elements, turn, !first)) {
				grew = true;
			}
		}
		for (const [id, elements] of this.turns) {
			if (!seen.has(id)) {
				elements.root.remove();
				this.turns.delete(id);
			}
		}
		return grew;
	}

	private createTurn(id: string): ITurnElements {
		const root = $('.nexus-tasks-turn');
		root.setAttribute('data-nexus-turn', id);
		const asked = root.appendChild($('.nexus-tasks-asked'));
		const steps = root.appendChild($('ol.nexus-tasks-steps'));
		steps.setAttribute('aria-label', localize('nexus.tasks.steps', "Steps"));
		const answer = root.appendChild($('.nexus-tasks-answer'));
		const error = root.appendChild($('.nexus-tasks-turn-error'));
		const tested = root.appendChild($('.nexus-tasks-tests'));
		tested.appendChild($('span.codicon.codicon-beaker')).setAttribute('aria-hidden', 'true');
		const tests = tested.appendChild($('span'));
		const usage = root.appendChild($('.nexus-tasks-turn-usage'));
		return { root, asked, steps, answer, error, tests, usage, stepRows: new Map() };
	}

	private drawTurn(elements: ITurnElements, turn: INexusTaskTurn, animate: boolean): boolean {
		let grew = false;
		setText(elements.asked, turn.asked);
		elements.root.classList.toggle('is-live', !turn.done);

		const seen = new Set<string>();
		for (const step of turn.steps) {
			seen.add(step.key);
			let row = elements.stepRows.get(step.key);
			if (!row) {
				row = this.createStep(step.key);
				elements.stepRows.set(step.key, row);
				elements.steps.appendChild(row.root);
				grew = true;
				if (animate) {
					accordionEnter(row.root);
				}
			}
			this.drawStep(row, step);
		}
		for (const [key, row] of elements.stepRows) {
			if (!seen.has(key)) {
				row.root.remove();
				elements.stepRows.delete(key);
			}
		}

		if (elements.answer.textContent !== turn.text) {
			grew = grew || turn.text.length > (elements.answer.textContent ?? '').length;
			elements.answer.textContent = turn.text;
		}
		setText(elements.error, turn.error);
		setText(elements.tests, turn.tests);
		setAttribute(elements.tests.parentElement!, 'data-nexus-tone', turn.testsTone);
		setText(elements.usage, turn.usage);
		return grew;
	}

	private createStep(key: string): IStepElements {
		const root = $('li.nexus-tasks-step');
		root.setAttribute('data-nexus-step', key);
		const dot = root.appendChild($('span.nexus-tasks-step-dot'));
		dot.setAttribute('aria-hidden', 'true');
		const toggle = root.appendChild($<HTMLButtonElement>('button.nexus-tasks-step-toggle'));
		toggle.setAttribute('data-nexus-toggle', key);
		const label = toggle.appendChild($('span.nexus-tasks-step-label'));
		const ms = toggle.appendChild($('span.nexus-tasks-step-ms'));
		toggle.appendChild($('span.nexus-tasks-step-chevron.codicon.codicon-chevron-right')).setAttribute('aria-hidden', 'true');
		const detail = root.appendChild($('pre.nexus-tasks-step-detail'));
		return { root, dot, label, ms, detail, drawn: undefined };
	}

	private drawStep(row: IStepElements, step: INexusTaskStep): void {
		const before = row.drawn;
		row.drawn = step;
		if (before?.state !== step.state) {
			if (before) {
				row.root.classList.remove(`is-${before.state}`);
			}
			row.root.classList.add(`is-${step.state}`);
		}
		setAttribute(row.root, 'data-nexus-kind', step.kind);
		setText(row.label, step.label);
		setText(row.ms, step.ms > 0 ? msLabel(step.ms) : '');
		const has = step.detail.length > 0;
		row.root.classList.toggle('has-detail', has);
		const toggle = row.label.parentElement!;
		if (has) {
			setAttribute(toggle, 'aria-expanded', String(this.opened.has(step.key)));
		} else {
			toggle.removeAttribute('aria-expanded');
		}
		row.root.classList.toggle('is-open', has && this.opened.has(step.key));
		setText(row.detail, has && this.opened.has(step.key) ? step.detail : '');
	}

	private drawFiles(detail: INexusTaskDetail): void {
		setText(this.filesTitle, detail.filesTitle);
		const key = detail.files.map(one => `${one.kind}${one.path}${one.added}${one.removed}`).join('|');
		if (key === this.filesKey) {
			return;
		}
		this.filesKey = key;
		clearNode(this.fileList);
		this.fileButtons = [];
		const id = detail.id;
		for (const file of detail.files) {
			const item = this.fileList.appendChild($('li'));
			const button = item.appendChild($<HTMLButtonElement>('button.nexus-tasks-file'));
			this.fileButtons.push(button);
			button.setAttribute('data-nexus-action', 'openFile');
			button.setAttribute('data-nexus-task', id);
			button.setAttribute('data-nexus-path', file.path);
			button.setAttribute('data-nexus-kind', file.kind);
			const kind = button.appendChild($('span.nexus-tasks-file-kind'));
			kind.textContent = file.kind;
			kind.setAttribute('data-nexus-kind', file.kind);
			kind.title = kindWord(file.kind);
			const slash = file.path.lastIndexOf('/');
			const name = button.appendChild($('span.nexus-tasks-file-name'));
			name.textContent = slash >= 0 ? file.path.slice(slash + 1) : file.path;
			const folder = button.appendChild($('span.nexus-tasks-file-folder'));
			folder.textContent = slash >= 0 ? file.path.slice(0, slash) : '';
			const counts = button.appendChild($('span.nexus-tasks-file-counts'));
			counts.appendChild($('span.nexus-tasks-added')).textContent = file.added;
			counts.appendChild($('span.nexus-tasks-removed')).textContent = file.removed;
			counts.appendChild(diffBar(file.added, file.removed));
			button.setAttribute('aria-label', localize('nexus.tasks.fileLabel', "{0}, {1}, {2} {3}", file.path, kindWord(file.kind), file.added, file.removed).trim());
		}
	}

	// --- reading ---------------------------------------------------------------------------------

	private atEnd(): boolean {
		const scroller = this.scroller;
		return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= AT_END_PX;
	}

	private onClick(event: MouseEvent): void {
		const target = event.target;
		const source = isHTMLElement(target) || isSVGElement(target) ? target : undefined;
		if (!source) {
			return;
		}
		const starter = source.closest<HTMLElement>('[data-nexus-starter]');
		if (starter) {
			this.onStarter(starter.getAttribute('data-nexus-starter') ?? '');
			return;
		}
		if (source.closest('.nexus-tasks-jump')) {
			this.scroller.scrollTop = this.scroller.scrollHeight;
			this.jump.hidden = true;
			return;
		}
		const toggle = source.closest<HTMLElement>('[data-nexus-toggle]');
		const key = toggle?.getAttribute('data-nexus-toggle');
		if (!toggle || !key || !toggle.parentElement?.classList.contains('has-detail')) {
			return;
		}
		if (this.opened.has(key)) {
			this.opened.delete(key);
		} else {
			this.opened.add(key);
		}
		for (const turn of this.turns.values()) {
			const row = turn.stepRows.get(key);
			if (row?.drawn) {
				this.drawStep(row, row.drawn);
				if (this.opened.has(key)) {
					accordionEnter(row.detail);
				}
			}
		}
	}
}

function metaItem(parent: HTMLElement, icon: string, className: string): HTMLElement {
	const item = parent.appendChild($(`span.nexus-tasks-meta.${className}`));
	item.appendChild($(`span.codicon.codicon-${icon}`)).setAttribute('aria-hidden', 'true');
	item.appendChild($('span'));
	return item;
}

/**
 * Five squares split between added and removed, the way a pull request draws the size of a change
 * at a glance: proportions, not counts, so a one-line fix and a rewrite look different.
 */
function diffBar(added: string, removed: string): HTMLElement {
	const bar = $('span.nexus-tasks-diffbar');
	bar.setAttribute('aria-hidden', 'true');
	const plus = Number(added.replace(/\D/g, '')) || 0;
	const minus = Number(removed.replace(/\D/g, '')) || 0;
	const total = plus + minus;
	const green = total === 0 ? 0 : Math.round((plus / total) * 5);
	const red = total === 0 ? 0 : 5 - green;
	for (let i = 0; i < 5; i++) {
		const square = bar.appendChild($('span.nexus-tasks-diffbar-cell'));
		square.classList.add(i < green ? 'is-added' : i < green + red ? 'is-removed' : 'is-none');
	}
	return bar;
}

function kindWord(kind: string): string {
	switch (kind) {
		case 'A': return localize('nexus.tasks.kind.added', "added");
		case 'D': return localize('nexus.tasks.kind.deleted', "deleted");
		default: return localize('nexus.tasks.kind.modified', "modified");
	}
}

function msLabel(ms: number): string {
	return ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 60_000)} min`;
}

/** The codicon a mark wears, where a shape drawn with a border would not say it. */
export function glyphFor(state: string): string[] {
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

export function setText(element: HTMLElement, text: string): void {
	if (element.textContent !== text) {
		element.textContent = text;
	}
}

export function setAttribute(element: HTMLElement, name: string, value: string): void {
	if (element.getAttribute(name) !== value) {
		element.setAttribute(name, value);
	}
}
