/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// NEXUS PATCH

import { $, addDisposableListener, addStandardDisposableListener, clearNode, EventType, getWindow, isHTMLElement } from '../../../../base/browser/dom.js';
import { IKeyboardEvent } from '../../../../base/browser/keyboardEvent.js';
import { springAnimate } from '../../../../base/browser/ui/nexusMotion/nexusMotion.js';
import { SlidingIndicator } from '../../../../base/browser/ui/nexusMotion/slidingIndicator.js';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { nexusMotion, nexusSprings } from '../../../../base/common/nexusMotion.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { ILayoutService } from '../../../../platform/layout/browser/layoutService.js';
import { MAKER_MARKS } from './makerMarks.js';
import { removeOverlay } from './nexusOverlay.js';

export interface INexusLibraryVariant {
	readonly tag: string;
	readonly size?: string;
	readonly context?: string;
}

export interface INexusLibraryEntry {
	readonly name: string;
	readonly description: string;
	readonly family: string;
	readonly purpose: string;
	readonly capabilities: readonly string[];
	readonly sizes: readonly string[];
	readonly pulls?: number;
	readonly updated?: string;
	readonly chats: boolean;
	readonly recommended: string;
	readonly suggested: boolean;
	readonly installed: readonly string[];
	readonly variants?: readonly INexusLibraryVariant[];
}

export interface INexusLibraryProgress {
	readonly model: string;
	readonly status: string;
	readonly completed?: number;
	readonly total?: number;
}

export interface INexusLibrarySettled {
	readonly model: string;
	readonly error?: string;
	readonly cancelled?: boolean;
}

export interface INexusLibraryCloudModel {
	readonly name: string;
	readonly title: string;
	readonly blurb: string;
	readonly context: string;
	readonly chosen: boolean;
}

export interface INexusLibraryService {
	readonly id: string;
	readonly title: string;
	readonly family: string;
	readonly kind: string;
	readonly blurb: string;
	readonly hint: string;
	readonly where: string;
	readonly baseUrl: string;
	readonly openBaseUrl: boolean;
	readonly connected: boolean;
	readonly busy: boolean;
	readonly detail: string;
	readonly error: string;
	readonly models: readonly INexusLibraryCloudModel[];
}

export interface INexusLibraryState {
	readonly loading: boolean;
	readonly note: string;
	readonly query: string;
	readonly filter: string;
	readonly tab: string;
	readonly total: number;
	readonly entries: readonly INexusLibraryEntry[];
	readonly services: readonly INexusLibraryService[];
	readonly chosen: string;
	readonly pulling?: INexusLibraryProgress;
	readonly settled?: INexusLibrarySettled;
	readonly nextEdit?: INexusLibraryNextEdit;
}

/** The card at the top of On This Machine: the model Tab's next-edit predictions run on. */
export interface INexusLibraryNextEdit {
	readonly model: string;
	readonly size: string;
	readonly installed: boolean;
	readonly on: boolean;
}

/**
 * The two halves of the library. NEXUS PATCH: a model used to mean a model on this machine, and
 * the local-first default has not moved - this tab is first, it is what the window opens on unless
 * the panel's cloud half asked for the other one, and nothing on the other one is reachable until
 * somebody connects it by hand.
 */
const TABS: readonly { readonly id: string; readonly label: string }[] = [
	{ id: 'local', label: localize('nexus.library.tab.local', "On This Machine") },
	{ id: 'cloud', label: localize('nexus.library.tab.cloud', "Cloud") },
];

const FILTERS: readonly { readonly id: string; readonly label: string }[] = [
	{ id: 'all', label: localize('nexus.library.filter.all', "All") },
	{ id: 'code', label: localize('nexus.library.filter.code', "Code") },
	{ id: 'reasoning', label: localize('nexus.library.filter.reasoning', "Reasoning") },
	{ id: 'vision', label: localize('nexus.library.filter.vision', "Vision") },
	{ id: 'tools', label: localize('nexus.library.filter.tools', "Tools") },
	{ id: 'embedding', label: localize('nexus.library.filter.embedding', "Embeddings") },
];

const SEARCH_DEBOUNCE_MS = 160;
export const VARIANTS_HOVER_MS = 220;

/** Past this many, a connected service lists what is worth reading and offers the rest on request. */
export const MODELS_BEFORE_MORE = 8;

/** Whether a service's card matches what was typed in the search box. */
export function serviceMatches(service: INexusLibraryService, query: string): boolean {
	const wanted = query.trim().toLowerCase();
	if (wanted === '') {
		return true;
	}
	return service.title.toLowerCase().includes(wanted)
		|| service.id.toLowerCase().includes(wanted)
		|| service.models.some(model => model.name.toLowerCase().includes(wanted) || model.title.toLowerCase().includes(wanted));
}

export function pullsLabel(pulls: number): string {
	const shortened = (scale: number, suffix: string) => `${(pulls / scale).toFixed(1).replace(/\.0$/, '')}${suffix}`;
	if (pulls >= 1e9) {
		return shortened(1e9, 'B');
	}
	if (pulls >= 1e6) {
		return shortened(1e6, 'M');
	}
	return pulls >= 1e3 ? `${Math.round(pulls / 1e3)}K` : String(pulls);
}

export function modelNameOf(model: string): string {
	const colon = model.lastIndexOf(':');
	return colon > 0 ? model.slice(0, colon) : model;
}

export function percentOf(progress: INexusLibraryProgress): number | undefined {
	if (progress.total === undefined || progress.total <= 0 || progress.completed === undefined) {
		return undefined;
	}
	return Math.max(0, Math.min(100, Math.round((progress.completed / progress.total) * 100)));
}

/** What `focusedAction` calls the next-edit card's own button, which has no model name on it. */
const NEXT_EDIT_FOCUS = '\0next-edit';

/** The Tab key's own glyph, an arrow to a bar: what the next-edit card is about, drawn as the marks are. */
function nextEditMark(owner: Document): SVGElement {
	const svg = owner.createElementNS('http://www.w3.org/2000/svg', 'svg');
	svg.setAttribute('class', 'nexus-library-mark');
	svg.setAttribute('viewBox', '0 0 24 24');
	svg.setAttribute('aria-hidden', 'true');
	const path = owner.createElementNS('http://www.w3.org/2000/svg', 'path');
	path.setAttribute('d', 'M3.5 12h13M12.5 7.5l4.5 4.5-4.5 4.5M20.5 6v12');
	// Line work in the text colour, as the shape a model with no maker's mark gets.
	path.setAttribute('fill', 'none');
	path.setAttribute('stroke', 'currentColor');
	path.setAttribute('stroke-width', '1.6');
	path.setAttribute('stroke-linecap', 'round');
	path.setAttribute('stroke-linejoin', 'round');
	svg.appendChild(path);
	return svg;
}

function markFor(family: string, owner: Document): SVGElement {
	const svg = owner.createElementNS('http://www.w3.org/2000/svg', 'svg');
	svg.setAttribute('class', 'nexus-library-mark');
	svg.setAttribute('viewBox', '0 0 24 24');
	svg.setAttribute('aria-hidden', 'true');
	const drawn = Object.prototype.hasOwnProperty.call(MAKER_MARKS, family) ? MAKER_MARKS[family] : undefined;
	for (const data of drawn ?? ['M12 3.3l7.5 4.35v8.7L12 20.7l-7.5-4.35v-8.7L12 3.3z']) {
		const path = owner.createElementNS('http://www.w3.org/2000/svg', 'path');
		path.setAttribute('d', data);
		if (drawn) {
			path.setAttribute('fill', 'currentColor');
			path.setAttribute('fill-rule', 'evenodd');
			path.setAttribute('clip-rule', 'evenodd');
		} else {
			path.setAttribute('fill', 'none');
			path.setAttribute('stroke', 'currentColor');
			path.setAttribute('stroke-width', '1.6');
			path.setAttribute('stroke-linejoin', 'round');
		}
		svg.appendChild(path);
	}
	return svg;
}

export class NexusModelLibrary extends Disposable {

	private block: HTMLElement | undefined;
	private box: HTMLElement | undefined;
	private list: HTMLElement | undefined;
	private noteText: HTMLElement | undefined;
	private search: HTMLInputElement | undefined;
	private tabBar: HTMLElement | undefined;
	private tabButtons: HTMLElement[] = [];
	/** The pill under the current tab, which slides to the next one: `primitives-animate-tabs`. */
	private tabIndicator: SlidingIndicator | undefined;
	/** Set by a switch of tab, so the list the new tab draws arrives the way a tab panel does. */
	private tabChanged = false;
	private filterBar: HTMLElement | undefined;
	private filterChips: HTMLElement[] = [];
	private filterIndicator: SlidingIndicator | undefined;
	private busy: HTMLElement | undefined;
	private readonly whileOpen = this._register(new DisposableStore());
	/** Torn down and rebuilt with the list on every draw, unlike the listeners on the chrome. */
	private readonly whileDrawn = this._register(new DisposableStore());
	private readonly sides = new Map<string, HTMLElement>();
	private readonly sizeRows = new Map<string, HTMLElement>();
	private readonly asking = new Set<string>();
	private chrome: HTMLElement[] = [];
	private inList: HTMLElement[] = [];
	private state: INexusLibraryState | undefined;
	private filter = 'all';
	private tab = 'local';
	/**
	 * What has been typed into a card but not yet submitted, by service.
	 *
	 * The list is rebuilt from scratch whenever the extension pushes a new state, and a state is
	 * pushed whenever any connection changes - so without this, connecting one service empties the
	 * key somebody was halfway through pasting into another, with nothing on screen to say why.
	 */
	private readonly typed = new Map<string, { key: string; baseUrl: string }>();
	/** The fields of the drawing on screen, so the caret can be put back into the one it was in. */
	private readonly fields = new Map<string, HTMLInputElement>();
	/** Services whose full model list the reader has asked to see. */
	private readonly expanded = new Set<string>();
	private searchTimer: number | undefined;
	private hoverTimer: number | undefined;
	private hoverWanted: string | undefined;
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
			this.search?.focus();
			return;
		}
		const container = this.layoutService.activeContainer;
		const active = container.ownerDocument.activeElement;
		this.returnFocusTo = isHTMLElement(active) ? active : undefined;
		this.filter = 'all';
		this.tab = 'local';
		this.typed.clear();
		this.expanded.clear();
		this.build(container);
		const state = await this.commandService.executeCommand<INexusLibraryState>('nexusAi.library.opened');
		if (state && this.block) {
			// NEXUS PATCH: which half the window opens on is the extension's to say - the panel's
			// cloud tab asks for the cloud one, because the only thing worth doing there is
			// connecting a service - so it is read off the state rather than assumed to be local.
			// Opening on a tab is not a change of tab: the window is still arriving, so the line under
			// the tabs appears where it belongs instead of sliding across, and the list arrives with the
			// window instead of out of a blur of its own on top of that entrance.
			if (state.tab !== this.tab) {
				this.tabIndicator?.moveTo(undefined);
			}
			this.applyTab(state.tab);
			this.tabChanged = false;
			this.draw(state);
		}
	}

	update(state: INexusLibraryState): void {
		if (this.block) {
			this.draw(state);
		}
	}

	progress(progress: INexusLibraryProgress): void {
		if (!this.state) {
			return;
		}
		this.state = { ...this.state, pulling: progress };
		const nextEdit = this.state.nextEdit;
		if (nextEdit && progress.model === nextEdit.model) {
			const side = this.sides.get(nextEdit.model);
			if (side) {
				this.drawNextEditAction(side, nextEdit, progress);
			}
			return;
		}
		const name = modelNameOf(progress.model);
		const entry = this.state.entries.find(one => one.name === name);
		const side = this.sides.get(name);
		if (entry && side) {
			this.drawAction(side, entry, progress);
		}
	}

	private build(container: HTMLElement): void {
		const block = this.block = container.appendChild($('.nexus-library-block'));
		const box = this.box = block.appendChild($('.nexus-library'));
		box.setAttribute('role', 'dialog');
		box.setAttribute('aria-modal', 'true');
		box.setAttribute('aria-label', localize('nexus.library.label', "Models"));
		box.tabIndex = -1;

		const head = box.appendChild($('.nexus-library-head'));
		const title = head.appendChild($('h2.nexus-library-title'));
		title.textContent = localize('nexus.library.title', "Models");

		const search = this.search = head.appendChild($('input.nexus-library-search')) as HTMLInputElement;
		search.type = 'text';
		search.spellcheck = false;
		search.placeholder = localize('nexus.library.search', "Search models");
		search.setAttribute('aria-label', localize('nexus.library.search', "Search models"));

		const close = head.appendChild($('button.nexus-library-close.codicon.codicon-close'));
		close.title = localize('nexus.library.close', "Close");
		close.setAttribute('aria-label', localize('nexus.library.close', "Close"));

		this.tabBar = box.appendChild($('.nexus-library-tabs'));
		this.tabBar.setAttribute('role', 'tablist');
		this.tabIndicator = this.whileOpen.add(new SlidingIndicator(this.tabBar, 'nexus-library-tab-indicator'));
		this.filterBar = box.appendChild($('.nexus-library-filters'));
		// One of the chips is chosen at a time, so they are a segmented control: the chosen one's
		// ground is one mark that slides to the next, wearing the colours the chip would have.
		this.filterIndicator = this.whileOpen.add(new SlidingIndicator(this.filterBar, 'nexus-library-filter-indicator', { wearsItsColours: true }));
		this.list = box.appendChild($('.nexus-library-list'));

		const foot = box.appendChild($('.nexus-library-foot'));
		const said = foot.appendChild($('.nexus-library-said'));
		this.busy = said.appendChild($('span.nexus-library-busy.codicon.codicon-loading.codicon-modifier-spin.is-idle'));
		this.busy.setAttribute('aria-hidden', 'true');
		this.noteText = said.appendChild($('span.nexus-library-note'));
		const reload = foot.appendChild($('button.nexus-library-reload'));
		reload.textContent = localize('nexus.library.reload', "Refresh");

		this.drawTabs();
		this.drawFilters();

		this.whileOpen.add(addDisposableListener(close, EventType.CLICK, () => this.hide()));
		this.whileOpen.add(addDisposableListener(reload, EventType.CLICK, () => void this.commandService.executeCommand('nexusAi.library.reload')));
		this.whileOpen.add(addDisposableListener(block, EventType.MOUSE_DOWN, event => {
			if (event.target === block) {
				this.hide();
			}
		}));
		this.whileOpen.add(addDisposableListener(search, EventType.INPUT, () => this.searchSoon()));
		this.whileOpen.add(addStandardDisposableListener(box, EventType.KEY_DOWN, event => this.onKeyDown(event)));
		this.whileOpen.add(addDisposableListener(this.list, EventType.CLICK, event => this.onListClick(event)));
		this.whileOpen.add(addDisposableListener(this.list, EventType.MOUSE_OVER, event => this.onListHover(event)));

		this.chrome = [search, close, reload];
		search.focus();
	}

	private drawTabs(): void {
		const host = this.tabBar;
		if (!host) {
			return;
		}
		// Built once and then only told which one is current: a tab replaced on every change is born
		// with its new colour and never takes it over the 500ms the tabs do, and the one that was
		// clicked would take the focus with it out of the window.
		if (this.tabButtons.length === 0) {
			this.tabButtons = TABS.map(one => {
				const button = host.appendChild($('button.nexus-library-tab'));
				button.textContent = one.label;
				button.setAttribute('role', 'tab');
				this.whileOpen.add(addDisposableListener(button, EventType.CLICK, () => this.chooseTab(one.id)));
				return button;
			});
		}
		TABS.forEach((one, index) => {
			const button = this.tabButtons[index];
			button.classList.toggle('checked', one.id === this.tab);
			button.setAttribute('aria-selected', String(one.id === this.tab));
		});
		this.tabIndicator?.moveTo(this.tabButtons[TABS.findIndex(one => one.id === this.tab)]);
	}

	/**
	 * Moves between the two halves. The search box is shared and its text is not: what was typed to
	 * narrow two hundred downloadable models means nothing against a dozen services, and leaving it
	 * in place would open the other tab already filtered down to nothing by a word nobody can see a
	 * reason for.
	 */
	private chooseTab(tab: string): void {
		if (tab === this.tab) {
			return;
		}
		this.applyTab(tab);
		void this.commandService.executeCommand('nexusAi.library.tab', tab);
		this.searchNow();
	}

	/**
	 * Everything a tab change does to this window, without telling the extension. Opening on a tab
	 * the extension chose has already been decided there, and echoing it back would be this window
	 * asking for what it was just handed.
	 */
	private applyTab(tab: string): void {
		if (tab !== 'local' && tab !== 'cloud') {
			return;
		}
		this.tab = tab;
		this.tabChanged = true;
		if (this.search) {
			this.search.value = '';
			this.search.placeholder = tab === 'cloud'
				? localize('nexus.library.searchServices', "Search services and models")
				: localize('nexus.library.search', "Search models");
		}
		this.drawTabs();
		this.drawFilters();
		// The filter chips belong to the catalogue, so leaving the local tab drops whatever was
		// narrowed there; coming back starts from All, which is what the tab itself opens on.
		this.filter = 'all';
	}

	private drawFilters(): void {
		const host = this.filterBar;
		if (!host) {
			return;
		}
		host.classList.toggle('is-hidden', this.tab !== 'local');
		if (this.tab !== 'local') {
			for (const chip of this.filterChips) {
				chip.remove();
			}
			this.filterChips = [];
			this.filterIndicator?.moveTo(undefined);
			return;
		}
		// Built once per visit to the local tab and then only told which one is chosen, for the same
		// two reasons as the tabs: the colour can only move on an element that stays, and so can the
		// focus of the chip that was just clicked.
		if (this.filterChips.length === 0) {
			this.filterChips = FILTERS.map(one => {
				const button = host.appendChild($('button.nexus-library-filter'));
				button.textContent = one.label;
				this.whileOpen.add(addDisposableListener(button, EventType.CLICK, () => {
					this.filter = one.id;
					this.drawFilters();
					this.searchNow();
				}));
				return button;
			});
		}
		FILTERS.forEach((one, index) => {
			const chip = this.filterChips[index];
			chip.classList.toggle('checked', one.id === this.filter);
			chip.setAttribute('aria-pressed', String(one.id === this.filter));
		});
		this.filterIndicator?.moveTo(this.filterChips[FILTERS.findIndex(one => one.id === this.filter)]);
	}

	private searchSoon(): void {
		const window = getWindow(this.box);
		if (this.searchTimer !== undefined) {
			window.clearTimeout(this.searchTimer);
		}
		this.searchTimer = window.setTimeout(() => this.searchNow(), SEARCH_DEBOUNCE_MS);
	}

	/**
	 * The local tab asks the extension, because narrowing there can reach past what has been fetched
	 * and go on to ask the site itself. The cloud tab narrows here: it is a dozen cards that are
	 * already on screen, and a round trip to redraw them would be a round trip for nothing.
	 */
	private searchNow(): void {
		if (this.tab === 'cloud') {
			if (this.state) {
				this.draw(this.state);
			}
			return;
		}
		void this.commandService.executeCommand('nexusAi.library.search', this.search?.value ?? '', this.filter);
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
		const focusable = [...this.chrome.slice(0, 2), ...this.tabButtons, ...this.filterButtons(), ...this.inList, ...this.chrome.slice(2)]
			.filter(one => one.isConnected && !one.hasAttribute('disabled'));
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

	private filterButtons(): HTMLElement[] {
		return this.filterChips;
	}

	private onListClick(event: MouseEvent): void {
		const target = event.target;
		if (!isHTMLElement(target)) {
			return;
		}
		const acting = target.closest<HTMLElement>('[data-nexus-install], [data-nexus-use], [data-nexus-cancel], [data-nexus-next-edit]');
		if (!acting) {
			return;
		}
		const install = acting.getAttribute('data-nexus-install');
		const use = acting.getAttribute('data-nexus-use');
		const nextEdit = acting.getAttribute('data-nexus-next-edit');
		if (nextEdit === 'on' || nextEdit === 'off') {
			void this.commandService.executeCommand(nextEdit === 'on' ? 'nexusAi.nextEdit.turnOn' : 'nexusAi.nextEdit.turnOff');
		} else if (install) {
			void this.commandService.executeCommand('nexusAi.library.install', install);
		} else if (use) {
			void this.commandService.executeCommand('nexusAi.library.use', use);
		} else {
			void this.commandService.executeCommand('nexusAi.library.cancel');
		}
	}

	private onListHover(event: MouseEvent): void {
		const target = event.target;
		const card = isHTMLElement(target) ? target.closest<HTMLElement>('.nexus-library-card') : null;
		const name = card?.getAttribute('data-nexus-model') ?? undefined;
		if (!name || name === this.hoverWanted) {
			return;
		}
		const entry = this.state?.entries.find(one => one.name === name);
		if (!entry || entry.variants || entry.sizes.length === 0) {
			return;
		}
		this.hoverWanted = name;
		const window = getWindow(this.box);
		if (this.hoverTimer !== undefined) {
			window.clearTimeout(this.hoverTimer);
		}
		this.hoverTimer = window.setTimeout(() => this.askForSizes(name), VARIANTS_HOVER_MS);
	}

	private askForSizes(name: string): void {
		this.asking.add(name);
		this.drawAsking(name);
		this.commandService.executeCommand('nexusAi.library.variants', name).then(undefined, () => {
			this.asking.delete(name);
			this.drawAsking(name);
		});
	}

	private drawAsking(name: string): void {
		const row = this.sizeRows.get(name);
		if (!row) {
			return;
		}
		const asking = this.asking.has(name);
		row.classList.toggle('is-asking', asking);
		row.setAttribute('aria-busy', String(asking));
		const spinner = row.lastElementChild;
		const marked = isHTMLElement(spinner) && spinner.classList.contains('nexus-library-asking');
		if (asking && !marked) {
			const mark = row.appendChild($('span.nexus-library-asking.codicon.codicon-loading.codicon-modifier-spin'));
			mark.setAttribute('aria-hidden', 'true');
			mark.title = localize('nexus.library.reading', "Reading the download sizes");
		} else if (!asking && marked) {
			spinner.remove();
		}
	}

	private draw(state: INexusLibraryState): void {
		this.state = state;
		const list = this.list;
		if (!list || !this.noteText || !this.box) {
			return;
		}
		const owner = this.box.ownerDocument;
		// Only on the local tab: `state.query` is what the catalogue was narrowed by, and the cloud
		// tab's box holds something else entirely, typed here and never sent anywhere.
		if (this.tab === 'local' && this.search && this.search.value !== state.query && owner.activeElement !== this.search) {
			this.search.value = state.query;
		}
		this.noteText.textContent = state.settled?.error
			? localize('nexus.library.failed', "{0} could not be installed — {1}", state.settled.model, state.settled.error)
			: state.note;
		this.noteText.classList.toggle('failed', !!state.settled?.error);
		this.busy?.classList.toggle('is-idle', !state.loading);

		for (const entry of state.entries) {
			if (entry.variants !== undefined) {
				this.asking.delete(entry.name);
			}
		}

		// Where the caret was, before the drawing it was in is thrown away. Any connection changing
		// redraws every card, so without this, one service finishing connecting takes the focus out
		// of the field somebody is still typing a key into - and they carry on typing into nothing.
		const wasFocused = this.focusedField(owner);
		// The same for a model's button: choosing one redraws the list, and a button thrown away
		// while focused leaves the focus on the body, outside the window's Escape and Tab trap.
		const wasAction = this.focusedAction(owner);

		// Everything hung off the previous drawing goes with it. A card carries listeners of its own
		// - a key field is not a button and cannot be read off a data attribute - and a redraw that
		// left them behind would leak one set per connection change for as long as the window is up.
		this.whileDrawn.clear();
		clearNode(list);
		this.sides.clear();
		this.sizeRows.clear();
		this.fields.clear();
		this.inList = [];
		list.classList.toggle('is-cloud', this.tab === 'cloud');
		if (this.tabChanged) {
			this.tabChanged = false;
			springAnimate(list, [{ filter: `blur(${nexusMotion.blur}px)` }, { filter: 'blur(0px)' }], nexusSprings.tabsPanel);
		}

		if (this.tab === 'cloud') {
			this.drawServices(state, owner);
			this.restoreField(wasFocused);
			this.restoreAction(wasAction);
			return;
		}

		// NEXUS PATCH: the one model here that is not for chat, first, and only on the unfiltered list:
		// it is what Tab's next-edit predictions run on, and somebody looking for it should not have
		// to know its name - nobody types `hf.co/sweepai/sweep-next-edit-1.5B` into a search box.
		if (state.nextEdit && !state.query && state.filter === 'all') {
			list.appendChild(this.nextEditCard(state.nextEdit, state, owner));
		}

		if (state.entries.length === 0) {
			const empty = list.appendChild($('.nexus-library-empty'));
			empty.textContent = state.loading
				? localize('nexus.library.loading', "Looking…")
				: state.query
					? localize('nexus.library.nothing', "Nothing here matches \"{0}\".", state.query)
					: localize('nexus.library.none', "No models to show.");
			this.restoreAction(wasAction);
			return;
		}

		for (const entry of state.entries) {
			list.appendChild(this.card(entry, state, owner));
		}
		this.restoreAction(wasAction);
	}

	private drawServices(state: INexusLibraryState, owner: Document): void {
		const list = this.list;
		if (!list) {
			return;
		}
		const query = this.search?.value ?? '';
		const shown = state.services.filter(service => serviceMatches(service, query));

		const preamble = list.appendChild($('.nexus-library-preamble'));
		preamble.textContent = localize('nexus.library.cloudPreamble',
			"Nothing here is on until you connect it, and a question only ever leaves this machine for a service you have connected. A key is kept in the system keychain, never in a settings file. A subscription is not kept here at all — the vendor's own signed-in command answers, and Nexus never sees the credential. The web is searched the same way: only through a search engine connected here, and never otherwise.");

		if (shown.length === 0) {
			const empty = list.appendChild($('.nexus-library-empty'));
			empty.textContent = localize('nexus.library.nothing', "Nothing here matches \"{0}\".", query);
			return;
		}
		for (const service of shown) {
			list.appendChild(this.serviceCard(service, owner));
		}
	}

	private serviceCard(service: INexusLibraryService, owner: Document): HTMLElement {
		const card = $('.nexus-library-card.nexus-library-service');
		card.setAttribute('data-nexus-service', service.id);

		const markBox = card.appendChild($('.nexus-library-mark-box'));
		markBox.appendChild(markFor(service.family, owner));

		const main = card.appendChild($('.nexus-library-main'));
		const heading = main.appendChild($('.nexus-library-name-row'));
		const name = heading.appendChild($('span.nexus-library-name'));
		name.textContent = service.title;
		const kind = heading.appendChild($('span.nexus-library-badge'));
		kind.textContent = service.kind === 'cli'
			? localize('nexus.library.kindSubscription', "SUBSCRIPTION")
			: service.kind === 'search'
				? localize('nexus.library.kindSearch', "WEB SEARCH")
				: localize('nexus.library.kindKey', "API KEY");
		if (service.connected) {
			const held = heading.appendChild($('span.nexus-library-held'));
			held.textContent = localize('nexus.library.connected', "Connected");
		}

		const description = main.appendChild($('p.nexus-library-description'));
		description.textContent = service.blurb;

		if (service.connected) {
			this.drawConnected(main, service);
		} else {
			this.drawConnectForm(main, service);
		}

		if (service.error) {
			const failed = main.appendChild($('p.nexus-library-service-error'));
			failed.textContent = service.error;
		}

		const side = card.appendChild($('.nexus-library-side'));
		this.drawServiceAction(side, service);
		return card;
	}

	/** What a connected service offers. Clicking a model is the same `use` the local cards send. */
	private drawConnected(main: HTMLElement, service: INexusLibraryService): void {
		if (service.detail) {
			const detail = main.appendChild($('p.nexus-library-service-detail'));
			detail.textContent = service.detail;
		}
		// A search engine answers no question, so it has no models to choose: what it is for is said
		// instead, since that is the thing somebody who connected one goes on to look for.
		if (service.kind === 'search') {
			const used = main.appendChild($('p.nexus-library-service-detail'));
			used.textContent = localize('nexus.library.searchUsedBy', "Searched when a question has @web in it, and by the agent's web_search.");
			return;
		}
		if (service.models.length === 0) {
			const none = main.appendChild($('p.nexus-library-service-detail'));
			none.textContent = localize('nexus.library.noCloudModels', "It answered, but named no models it can answer with.");
			return;
		}

		const open = this.expanded.has(service.id);
		const shown = open ? service.models : service.models.slice(0, MODELS_BEFORE_MORE);
		const chips = main.appendChild($('.nexus-library-sizes'));
		for (const model of shown) {
			const chip = chips.appendChild($('button.nexus-library-size'));
			chip.classList.toggle('held', model.chosen);
			chip.textContent = model.context ? `${model.title} · ${model.context}` : model.title;
			chip.setAttribute('data-nexus-use', model.name);
			chip.title = model.blurb
				? localize('nexus.library.useCloudModel', "Answer with {0} — {1}", model.name, model.blurb)
				: localize('nexus.library.useSize', "Use {0}", model.name);
			this.inList.push(chip);
		}
		if (service.models.length > shown.length || open) {
			const more = chips.appendChild($<HTMLButtonElement>('button.nexus-library-more'));
			more.textContent = open
				? localize('nexus.library.showFewer', "Show fewer")
				: localize('nexus.library.showAll', "Show all {0}", service.models.length);
			this.whileDrawn.add(addDisposableListener(more, EventType.CLICK, () => {
				if (open) {
					this.expanded.delete(service.id);
				} else {
					this.expanded.add(service.id);
				}
				if (this.state) {
					this.draw(this.state);
				}
			}));
			this.inList.push(more);
		}
	}

	/**
	 * How a service is turned on: the fields it wants, in the card itself.
	 *
	 * Deliberately not a quick input. This window is a focus trap of its own drawn over a dimmed
	 * workbench, and a quick pick opening on top of it takes the focus out of the trap and leaves
	 * the card underneath looking live while it is not. The field belongs where the thing it
	 * connects is.
	 */
	private drawConnectForm(main: HTMLElement, service: INexusLibraryService): void {
		if (service.kind === 'cli') {
			const looks = main.appendChild($('p.nexus-library-service-detail'));
			looks.textContent = localize('nexus.library.looksFor', "Looks for {0} on your PATH and answers through it, using the sign-in it already has.", service.hint);
			return;
		}

		const held = this.remembered(service);
		const form = main.appendChild($('.nexus-library-form'));

		if (service.openBaseUrl) {
			const address = form.appendChild($('input.nexus-library-field')) as HTMLInputElement;
			address.type = 'text';
			address.spellcheck = false;
			address.value = held.baseUrl || service.baseUrl;
			address.placeholder = localize('nexus.library.address', "Address");
			address.setAttribute('aria-label', localize('nexus.library.addressFor', "Address for {0}", service.title));
			address.setAttribute('data-nexus-field', 'address');
			this.fields.set(`${service.id}:address`, address);
			this.whileDrawn.add(addDisposableListener(address, EventType.INPUT, () => {
				this.remembered(service).baseUrl = address.value;
			}));
			this.inList.push(address);
		}

		// A search engine has no key: the address is the whole of it, so Enter there connects.
		if (service.kind === 'search') {
			const address = this.fields.get(`${service.id}:address`);
			if (address) {
				address.placeholder = localize('nexus.library.searchAddress', "Address, such as http://localhost:8888");
				this.whileDrawn.add(addStandardDisposableListener(address, EventType.KEY_DOWN, event => {
					if (event.equals(KeyCode.Enter)) {
						event.preventDefault();
						this.connect(service);
					}
				}));
			}
			return;
		}

		const key = form.appendChild($('input.nexus-library-field')) as HTMLInputElement;
		// A key is a password and is treated as one: never echoed, and never put in the DOM as a
		// value anything else can read back off the element after the card is redrawn.
		key.type = 'password';
		key.spellcheck = false;
		key.value = held.key;
		key.placeholder = service.hint || localize('nexus.library.key', "Key");
		key.setAttribute('aria-label', localize('nexus.library.keyFor', "Key for {0}", service.title));
		key.setAttribute('data-nexus-field', 'key');
		this.fields.set(`${service.id}:key`, key);
		this.whileDrawn.add(addDisposableListener(key, EventType.INPUT, () => {
			this.remembered(service).key = key.value;
		}));
		this.whileDrawn.add(addStandardDisposableListener(key, EventType.KEY_DOWN, event => {
			if (event.equals(KeyCode.Enter)) {
				event.preventDefault();
				this.connect(service);
			}
		}));
		this.inList.push(key);

		if (service.where) {
			const where = main.appendChild($('p.nexus-library-service-detail'));
			where.textContent = localize('nexus.library.getKey', "Keys are at {0}", service.where);
		}
	}

	private drawServiceAction(side: HTMLElement, service: INexusLibraryService): void {
		clearNode(side);
		if (service.busy) {
			const bar = side.appendChild($('.nexus-library-bar.indeterminate'));
			bar.appendChild($('.nexus-library-bar-fill'));
			const status = side.appendChild($('span.nexus-library-status'));
			status.textContent = localize('nexus.library.connecting', "Connecting…");
			return;
		}

		const action = side.appendChild($<HTMLButtonElement>(service.connected ? 'button.nexus-library-secondary' : 'button.nexus-library-primary'));
		action.textContent = service.connected
			? localize('nexus.library.disconnect', "Disconnect")
			: localize('nexus.library.connect', "Connect");
		action.title = service.connected
			? service.kind === 'search'
				? localize('nexus.library.disconnectSearch', "Stop searching the web with {0}", service.title)
				: localize('nexus.library.disconnectFrom', "Stop answering with {0}", service.title)
			: localize('nexus.library.connectTo', "Connect {0}", service.title);
		this.whileDrawn.add(addDisposableListener(action, EventType.CLICK, () => {
			if (service.connected) {
				this.typed.delete(service.id);
				this.expanded.delete(service.id);
				void this.commandService.executeCommand('nexusAi.library.disconnect', service.id);
			} else {
				this.connect(service);
			}
		}));
		this.inList.push(action);
	}

	private connect(service: INexusLibraryService): void {
		const held = this.remembered(service);
		void this.commandService.executeCommand('nexusAi.library.connect', service.id, held.key, held.baseUrl || service.baseUrl);
	}

	/**
	 * Which card's field has the caret, and where in it, or nothing where the caret is elsewhere.
	 *
	 * Found by identity against the fields this drawing made, rather than by searching the tree for
	 * them: the elements are already in hand at the moment they are built, and a selector written
	 * out here is a second description of the markup that can quietly stop matching it.
	 */
	private focusedField(owner: Document): { which: string; caret: number } | undefined {
		const active = owner.activeElement;
		for (const [which, field] of this.fields) {
			if (field === active) {
				return { which, caret: field.selectionStart ?? 0 };
			}
		}
		return undefined;
	}

	/** The model a focused button in the list acts on, whether it installs that model or uses it. */
	private focusedAction(owner: Document): string | undefined {
		const active = owner.activeElement;
		if (!isHTMLElement(active) || !this.list?.contains(active)) {
			return undefined;
		}
		// The next-edit card's Turn On and Turn Off swap for each other on a click, so the focus follows
		// the card's button rather than the value it carried.
		if (active.hasAttribute('data-nexus-next-edit')) {
			return NEXT_EDIT_FOCUS;
		}
		return active.getAttribute('data-nexus-use') ?? active.getAttribute('data-nexus-install') ?? undefined;
	}

	/**
	 * Focuses the button for the same model in the new drawing. An install that finished turns its
	 * button into a use, so either is looked for; with neither drawn, the search box keeps the
	 * focus inside the window.
	 */
	private restoreAction(model: string | undefined): void {
		if (model === undefined) {
			return;
		}
		const found = model === NEXT_EDIT_FOCUS
			? this.inList.find(element => element.hasAttribute('data-nexus-next-edit'))
			: this.inList.find(element => element.getAttribute('data-nexus-use') === model || element.getAttribute('data-nexus-install') === model);
		(found ?? this.search)?.focus();
	}

	private restoreField(was: { which: string; caret: number } | undefined): void {
		const found = was && this.fields.get(was.which);
		if (!found) {
			return;
		}
		found.focus();
		found.setSelectionRange(was.caret, was.caret);
	}

	private remembered(service: INexusLibraryService): { key: string; baseUrl: string } {
		let held = this.typed.get(service.id);
		if (!held) {
			held = { key: '', baseUrl: '' };
			this.typed.set(service.id, held);
		}
		return held;
	}

	private card(entry: INexusLibraryEntry, state: INexusLibraryState, owner: Document): HTMLElement {
		const card = $('.nexus-library-card');
		card.setAttribute('data-nexus-model', entry.name);
		// NEXUS PATCH: the few models a newcomer is pointed at are framed and labelled on the frame,
		// so somebody who has never picked a local model sees where to start before reading a card.
		// First in the card, so a screen reader says it before the name.
		if (entry.suggested) {
			card.classList.add('is-suggested');
			const label = card.appendChild($('span.nexus-library-suggested'));
			label.textContent = localize('nexus.library.suggested', "Recommended");
			label.title = localize('nexus.library.suggestedWhy', "A good first model. The {0} size runs on most laptops.", entry.recommended);
		}

		const markBox = card.appendChild($('.nexus-library-mark-box'));
		markBox.appendChild(markFor(entry.family, owner));

		const main = card.appendChild($('.nexus-library-main'));
		const heading = main.appendChild($('.nexus-library-name-row'));
		const name = heading.appendChild($('span.nexus-library-name'));
		name.textContent = entry.name;
		if (entry.installed.length > 0) {
			const held = heading.appendChild($('span.nexus-library-held'));
			held.textContent = localize('nexus.library.installed', "Installed");
		}
		for (const capability of entry.capabilities) {
			const badge = heading.appendChild($('span.nexus-library-badge'));
			badge.textContent = capability;
		}

		const description = main.appendChild($('p.nexus-library-description'));
		description.textContent = entry.description;

		if (entry.sizes.length > 0) {
			const sizes = main.appendChild($('.nexus-library-sizes'));
			this.sizeRows.set(entry.name, sizes);
			for (const size of entry.sizes) {
				const model = `${entry.name}:${size}`;
				const measured = entry.variants?.find(one => one.tag === size);
				const held = entry.installed.includes(model);
				const chip = sizes.appendChild($('button.nexus-library-size'));
				chip.classList.toggle('held', held);
				chip.textContent = measured?.size ? `${size} · ${measured.size}` : size;
				chip.setAttribute(held ? 'data-nexus-use' : 'data-nexus-install', model);
				chip.title = held
					? localize('nexus.library.useSize', "Use {0}", model)
					: localize('nexus.library.installSize', "Install {0}", model);
				this.inList.push(chip);
			}
			this.drawAsking(entry.name);
		}

		const meta = main.appendChild($('.nexus-library-meta'));
		meta.textContent = [
			entry.pulls !== undefined ? localize('nexus.library.pulls', "{0} pulls", pullsLabel(entry.pulls)) : undefined,
			entry.updated ? localize('nexus.library.updated', "updated {0}", entry.updated) : undefined,
			entry.variants?.find(one => one.tag === entry.recommended)?.context,
		].filter(Boolean).join(' · ');

		const side = card.appendChild($('.nexus-library-side'));
		this.sides.set(entry.name, side);
		const pulling = state.pulling && modelNameOf(state.pulling.model) === entry.name ? state.pulling : undefined;
		this.drawAction(side, entry, pulling);
		return card;
	}

	/**
	 * The next-edit model: what it does in a sentence, what it costs to download, and one button.
	 * Built from the same parts as a model's card, so it moves and reads like one; framed like the
	 * recommended ones, because it is the one a newcomer would not find on their own.
	 */
	private nextEditCard(nextEdit: INexusLibraryNextEdit, state: INexusLibraryState, owner: Document): HTMLElement {
		const card = $('.nexus-library-card.is-suggested.nexus-library-next-edit');
		card.setAttribute('data-nexus-model', nextEdit.model);
		const label = card.appendChild($('span.nexus-library-suggested'));
		label.textContent = localize('nexus.library.nextEditLabel', "For Tab");

		const markBox = card.appendChild($('.nexus-library-mark-box'));
		markBox.appendChild(nextEditMark(owner));

		const main = card.appendChild($('.nexus-library-main'));
		const heading = main.appendChild($('.nexus-library-name-row'));
		const name = heading.appendChild($('span.nexus-library-name'));
		name.textContent = localize('nexus.library.nextEditTitle', "Next Edit Predictions");
		if (nextEdit.installed) {
			const held = heading.appendChild($('span.nexus-library-held'));
			held.textContent = localize('nexus.library.installed', "Installed");
		}

		const description = main.appendChild($('p.nexus-library-description'));
		description.textContent = localize('nexus.library.nextEditWhat', "Change one call, and Tab carries the change to the others.");

		const meta = main.appendChild($('.nexus-library-meta'));
		meta.textContent = localize('nexus.library.nextEditMeta', "Sweep Next-Edit 1.5B · {0} download · runs on this machine", nextEdit.size);

		const side = card.appendChild($('.nexus-library-side'));
		this.sides.set(nextEdit.model, side);
		this.drawNextEditAction(side, nextEdit, state.pulling?.model === nextEdit.model ? state.pulling : undefined);
		return card;
	}

	private drawNextEditAction(side: HTMLElement, nextEdit: INexusLibraryNextEdit, pulling: INexusLibraryProgress | undefined): void {
		if (pulling) {
			this.drawPulling(side, pulling);
			return;
		}
		clearNode(side);
		if (nextEdit.installed && nextEdit.on) {
			const on = side.appendChild($('span.nexus-library-inuse'));
			on.textContent = localize('nexus.library.nextEditOn', "On");
			const off = side.appendChild($<HTMLButtonElement>('button.nexus-library-secondary'));
			off.textContent = localize('nexus.library.nextEditTurnOff', "Turn Off");
			off.title = localize('nexus.library.nextEditTurnOffWhy', "Stop predicting next edits. The model stays installed.");
			off.setAttribute('data-nexus-next-edit', 'off');
			this.inList.push(off);
			return;
		}
		const action = side.appendChild($<HTMLButtonElement>('button.nexus-library-primary'));
		if (nextEdit.installed) {
			action.textContent = localize('nexus.library.nextEditTurnOn', "Turn On");
			action.setAttribute('data-nexus-next-edit', 'on');
		} else {
			action.textContent = localize('nexus.library.install', "Install");
			action.title = localize('nexus.library.installModel', "Download {0} with Ollama", nextEdit.model);
			action.setAttribute('data-nexus-install', nextEdit.model);
		}
		this.inList.push(action);
	}

	/** A download in progress: the bar, what Ollama says it is doing, and Cancel. */
	private drawPulling(side: HTMLElement, pulling: INexusLibraryProgress): void {
		const percent = percentOf(pulling);
		// A download already drawn is moved on, not drawn again: Animate UI's progress bar reaches
		// each new figure on its spring, and a bar built afresh on every report is born at it.
		const drawn = side.firstElementChild;
		if (isHTMLElement(drawn) && drawn.classList.contains('nexus-library-bar')) {
			const fill = drawn.firstElementChild;
			drawn.classList.toggle('indeterminate', percent === undefined);
			if (isHTMLElement(fill)) {
				fill.style.width = percent === undefined ? '' : `${percent}%`;
			}
			const status = drawn.nextElementSibling;
			if (status) {
				status.textContent = percent === undefined ? pulling.status : `${pulling.status} ${percent}%`;
			}
			return;
		}
		clearNode(side);
		const bar = side.appendChild($('.nexus-library-bar'));
		const fill = bar.appendChild($('.nexus-library-bar-fill'));
		bar.classList.toggle('indeterminate', percent === undefined);
		if (percent !== undefined) {
			fill.style.width = `${percent}%`;
		}
		const status = side.appendChild($('span.nexus-library-status'));
		status.textContent = percent === undefined ? pulling.status : `${pulling.status} ${percent}%`;
		const cancel = side.appendChild($('button.nexus-library-secondary'));
		cancel.textContent = localize('nexus.library.cancel', "Cancel");
		cancel.setAttribute('data-nexus-cancel', 'yes');
		this.inList.push(cancel);
	}

	private drawAction(side: HTMLElement, entry: INexusLibraryEntry, pulling: INexusLibraryProgress | undefined): void {
		if (pulling) {
			this.drawPulling(side, pulling);
			return;
		}

		clearNode(side);
		const recommended = `${entry.name}:${entry.recommended}`;
		const chosen = this.state?.chosen;
		if (chosen && entry.installed.includes(chosen)) {
			const badge = side.appendChild($('span.nexus-library-inuse'));
			badge.textContent = localize('nexus.library.inUse', "In use");
			return;
		}

		const action = side.appendChild($<HTMLButtonElement>('button.nexus-library-primary'));
		if (entry.installed.length > 0) {
			const model = entry.installed[0];
			action.textContent = localize('nexus.library.use', "Use");
			action.title = localize('nexus.library.useModel', "Answer with {0}", model);
			action.setAttribute('data-nexus-use', model);
			action.disabled = !entry.chats;
		} else {
			action.textContent = entry.sizes.length > 0
				? localize('nexus.library.installTag', "Install {0}", entry.recommended)
				: localize('nexus.library.install', "Install");
			action.title = localize('nexus.library.installModel', "Download {0} with Ollama", recommended);
			action.setAttribute('data-nexus-install', recommended);
		}
		this.inList.push(action);
	}

	hide(): void {
		if (!this.block) {
			return;
		}
		const window = getWindow(this.box);
		if (this.searchTimer !== undefined) {
			window.clearTimeout(this.searchTimer);
			this.searchTimer = undefined;
		}
		if (this.hoverTimer !== undefined) {
			window.clearTimeout(this.hoverTimer);
			this.hoverTimer = undefined;
		}
		// The copy first: the tab pill is torn down with the window, and the copy should carry it.
		removeOverlay(this.block);
		this.whileOpen.clear();
		this.whileDrawn.clear();
		this.sides.clear();
		this.sizeRows.clear();
		this.asking.clear();
		// A key typed but never submitted goes when the window does. It was never stored anywhere,
		// and keeping it in memory past the window that asked for it buys nothing worth the risk.
		this.typed.clear();
		this.expanded.clear();
		this.fields.clear();
		this.chrome = [];
		this.inList = [];
		this.hoverWanted = undefined;
		this.block = undefined;
		this.box = undefined;
		this.list = undefined;
		this.noteText = undefined;
		this.busy = undefined;
		this.search = undefined;
		this.tabBar = undefined;
		this.tabButtons = [];
		this.tabIndicator = undefined;
		this.tabChanged = false;
		this.filterBar = undefined;
		this.filterChips = [];
		this.filterIndicator = undefined;
		this.state = undefined;
		this.returnFocusTo?.focus();
		this.returnFocusTo = undefined;
		void this.commandService.executeCommand('nexusAi.library.closed');
	}

	override dispose(): void {
		this.hide();
		super.dispose();
	}
}
