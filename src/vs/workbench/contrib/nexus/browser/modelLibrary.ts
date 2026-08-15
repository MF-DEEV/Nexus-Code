/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// NEXUS PATCH

import { $, addDisposableListener, addStandardDisposableListener, clearNode, EventType, getWindow, isHTMLElement } from '../../../../base/browser/dom.js';
import { IKeyboardEvent } from '../../../../base/browser/keyboardEvent.js';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { ILayoutService } from '../../../../platform/layout/browser/layoutService.js';
import { MAKER_MARKS } from './makerMarks.js';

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

export interface INexusLibraryState {
	readonly loading: boolean;
	readonly note: string;
	readonly query: string;
	readonly filter: string;
	readonly total: number;
	readonly entries: readonly INexusLibraryEntry[];
	readonly chosen: string;
	readonly pulling?: INexusLibraryProgress;
	readonly settled?: INexusLibrarySettled;
}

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
	private filterBar: HTMLElement | undefined;
	private busy: HTMLElement | undefined;
	private readonly whileOpen = this._register(new DisposableStore());
	private readonly sides = new Map<string, HTMLElement>();
	private readonly sizeRows = new Map<string, HTMLElement>();
	private readonly asking = new Set<string>();
	private chrome: HTMLElement[] = [];
	private inList: HTMLElement[] = [];
	private state: INexusLibraryState | undefined;
	private filter = 'all';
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
		this.build(container);
		const state = await this.commandService.executeCommand<INexusLibraryState>('nexusAi.library.opened');
		if (state && this.block) {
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

		this.filterBar = box.appendChild($('.nexus-library-filters'));
		this.list = box.appendChild($('.nexus-library-list'));

		const foot = box.appendChild($('.nexus-library-foot'));
		const said = foot.appendChild($('.nexus-library-said'));
		this.busy = said.appendChild($('span.nexus-library-busy.codicon.codicon-loading.codicon-modifier-spin.is-idle'));
		this.busy.setAttribute('aria-hidden', 'true');
		this.noteText = said.appendChild($('span.nexus-library-note'));
		const reload = foot.appendChild($('button.nexus-library-reload'));
		reload.textContent = localize('nexus.library.reload', "Refresh");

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

	private drawFilters(): void {
		const host = this.filterBar;
		if (!host) {
			return;
		}
		clearNode(host);
		for (const one of FILTERS) {
			const button = host.appendChild($('button.nexus-library-filter'));
			button.textContent = one.label;
			button.classList.toggle('checked', one.id === this.filter);
			button.setAttribute('aria-pressed', String(one.id === this.filter));
			this.whileOpen.add(addDisposableListener(button, EventType.CLICK, () => {
				this.filter = one.id;
				this.drawFilters();
				this.searchNow();
			}));
		}
	}

	private searchSoon(): void {
		const window = getWindow(this.box);
		if (this.searchTimer !== undefined) {
			window.clearTimeout(this.searchTimer);
		}
		this.searchTimer = window.setTimeout(() => this.searchNow(), SEARCH_DEBOUNCE_MS);
	}

	private searchNow(): void {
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
		const focusable = [...this.chrome.slice(0, 2), ...this.filterButtons(), ...this.inList, ...this.chrome.slice(2)]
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
		const found: HTMLElement[] = [];
		for (const child of this.filterBar?.children ?? []) {
			if (isHTMLElement(child)) {
				found.push(child);
			}
		}
		return found;
	}

	private onListClick(event: MouseEvent): void {
		const target = event.target;
		if (!isHTMLElement(target)) {
			return;
		}
		const acting = target.closest<HTMLElement>('[data-nexus-install], [data-nexus-use], [data-nexus-cancel]');
		if (!acting) {
			return;
		}
		const install = acting.getAttribute('data-nexus-install');
		const use = acting.getAttribute('data-nexus-use');
		if (install) {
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
		if (this.search && this.search.value !== state.query && owner.activeElement !== this.search) {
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

		clearNode(list);
		this.sides.clear();
		this.sizeRows.clear();
		this.inList = [];

		if (state.entries.length === 0) {
			const empty = list.appendChild($('.nexus-library-empty'));
			empty.textContent = state.loading
				? localize('nexus.library.loading', "Looking…")
				: state.query
					? localize('nexus.library.nothing', "Nothing here matches \"{0}\".", state.query)
					: localize('nexus.library.none', "No models to show.");
			return;
		}

		for (const entry of state.entries) {
			list.appendChild(this.card(entry, state, owner));
		}
	}

	private card(entry: INexusLibraryEntry, state: INexusLibraryState, owner: Document): HTMLElement {
		const card = $('.nexus-library-card');
		card.setAttribute('data-nexus-model', entry.name);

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

	private drawAction(side: HTMLElement, entry: INexusLibraryEntry, pulling: INexusLibraryProgress | undefined): void {
		clearNode(side);

		if (pulling) {
			const percent = percentOf(pulling);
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
			return;
		}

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
		this.whileOpen.clear();
		this.sides.clear();
		this.sizeRows.clear();
		this.asking.clear();
		this.chrome = [];
		this.inList = [];
		this.hoverWanted = undefined;
		this.block.remove();
		this.block = undefined;
		this.box = undefined;
		this.list = undefined;
		this.noteText = undefined;
		this.busy = undefined;
		this.search = undefined;
		this.filterBar = undefined;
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
