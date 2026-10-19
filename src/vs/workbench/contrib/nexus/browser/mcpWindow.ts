/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// NEXUS PATCH

import { $, addDisposableListener, clearNode, EventType, isHTMLElement, isHTMLInputElement } from '../../../../base/browser/dom.js';
import { springAnimate } from '../../../../base/browser/ui/nexusMotion/nexusMotion.js';
import { SlidingIndicator } from '../../../../base/browser/ui/nexusMotion/slidingIndicator.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { nexusMotion, nexusSprings } from '../../../../base/common/nexusMotion.js';
import { localize } from '../../../../nls.js';
import { Action } from '../../../../base/common/actions.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { ILayoutService } from '../../../../platform/layout/browser/layoutService.js';
import { MCP_MARKS } from './mcpMarks.js';
import { NexusOverlay } from './nexusOverlay.js';

/**
 * What the panel tells this window to draw.
 *
 * A separate shape from the bridge's own state on purpose: the extension decides what is offered
 * and what the budget is, and this draws that decision. A field renamed on either side is pinned by
 * a test in the extension suite, because the two are separate compilations.
 */
export interface INexusMcpWindowTool {
	readonly name: string;
	readonly title: string;
	readonly description: string;
	readonly readOnly: boolean;
	readonly destructive: boolean;
	readonly enabled: boolean;
	readonly always: boolean;
	readonly deferred: boolean;
}

export interface INexusMcpWindowServer {
	readonly id: string;
	readonly collectionId: string;
	readonly label: string;
	readonly state: string;
	readonly error: string;
	readonly origin: string;
	readonly enabled: boolean;
	readonly toolsAreLive: boolean;
	readonly tools: readonly INexusMcpWindowTool[];
	/** True for the server the extension provides itself, which has no configuration to open. */
	readonly builtin: boolean;
	/** A sentence under the name, where there is something to say that is not an error. */
	readonly note: string;
	/** What the reader has to do before the server can run, or empty. A setup step, not a failure. */
	readonly needs: string;
	/** The button beside `needs`, or empty where there is nothing to click. */
	readonly needsAction: string;
	/** The key of its logo in `mcpMarks.ts`: the catalogue's where it came from there, the protocol's otherwise. */
	readonly mark: string;
	/** Whether Remove is offered: it is written in an mcp.json the editor manages. */
	readonly removable: boolean;
}

/** A value a catalogue server takes, typed in its card. Always a secret. */
export interface INexusMcpWindowCatalogueInput {
	readonly id: string;
	readonly label: string;
	readonly optional: boolean;
}

/** One server the catalogue offers to add, as the extension describes it. */
export interface INexusMcpWindowCatalogueEntry {
	readonly id: string;
	readonly name: string;
	readonly maker: string;
	/** The key of its logo in `mcpMarks.ts`. */
	readonly mark: string;
	readonly group: string;
	readonly description: string;
	/** The URL it is reached at or the command it runs, shown before the reader agrees to it. */
	readonly launch: string;
	readonly chips: readonly string[];
	/** `available`, `needs`, `installing`, `added` or `failed`. */
	readonly state: string;
	readonly needs: string;
	readonly needsAction: string;
	readonly inputs: readonly INexusMcpWindowCatalogueInput[];
	readonly error: string;
	readonly serverId: string;
	readonly serverState: string;
}

export interface INexusMcpWindowState {
	readonly servers: readonly INexusMcpWindowServer[];
	readonly catalogue: readonly INexusMcpWindowCatalogueEntry[];
	readonly tokens: number;
	readonly budget: number;
	readonly deferred: number;
	readonly note: string;
	/** Empty where MCP is on. Otherwise why nothing here will be offered to a model. */
	readonly off: string;
}

const EMPTY: INexusMcpWindowState = { servers: [], catalogue: [], tokens: 0, budget: 0, deferred: 0, note: '', off: '' };

type McpWindowTab = 'servers' | 'catalogue';

/**
 * The two halves of the window. What is already connected comes first, as it always did: the
 * catalogue is where a server comes from, not where the window lives.
 */
const TABS: readonly { readonly id: McpWindowTab; readonly label: string }[] = [
	{ id: 'servers', label: localize('nexus.mcp.tab.servers', "Your Servers") },
	{ id: 'catalogue', label: localize('nexus.mcp.tab.catalogue', "Catalogue") },
];

const GROUPS: readonly { readonly id: string; readonly label: string }[] = [
	{ id: 'all', label: localize('nexus.mcp.group.all', "All") },
	{ id: 'code', label: localize('nexus.mcp.group.code', "Code") },
	{ id: 'docs', label: localize('nexus.mcp.group.docs', "Docs") },
	{ id: 'services', label: localize('nexus.mcp.group.services', "Services") },
	{ id: 'data', label: localize('nexus.mcp.group.data', "Data") },
];

/** The attributes that say which control in the list an element is. */
const FOCUS_MARKS = ['data-nexus-field', 'data-nexus-mcp', 'data-nexus-entry', 'data-nexus-server', 'data-nexus-tool'];

/** The outlined hexagon the model library draws for a maker it has no mark for. */
const NO_MARK = 'M12 3.3l7.5 4.35v8.7L12 20.7l-7.5-4.35v-8.7L12 3.3z';

/**
 * A catalogue server's logo. Filled under the default nonzero rule, which is what simple-icons
 * draws its marks for: the even-odd rule the model library uses for its own set punches holes in
 * overlapping subpaths of these.
 */
export function mcpMarkFor(mark: string, owner: Document): SVGElement {
	const svg = owner.createElementNS('http://www.w3.org/2000/svg', 'svg');
	svg.setAttribute('class', 'nexus-library-mark');
	svg.setAttribute('viewBox', '0 0 24 24');
	svg.setAttribute('aria-hidden', 'true');
	const drawn = Object.prototype.hasOwnProperty.call(MCP_MARKS, mark) ? MCP_MARKS[mark] : undefined;
	for (const data of drawn ?? [NO_MARK]) {
		const path = owner.createElementNS('http://www.w3.org/2000/svg', 'path');
		path.setAttribute('d', data);
		if (drawn) {
			path.setAttribute('fill', 'currentColor');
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

export class NexusMcpWindow extends NexusOverlay {

	private state: INexusMcpWindowState = EMPTY;
	private meter: HTMLElement | undefined;
	private noteText: HTMLElement | undefined;
	private addButton: HTMLElement | undefined;
	private readonly opened = new Set<string>();
	private focusable: HTMLElement[] = [];
	private tab: McpWindowTab = 'servers';
	private group = 'all';
	/** Whether the tab was chosen yet this time the window is up; the first state may choose it. */
	private tabChosen = false;
	private tabChanged = false;
	private tabBar: HTMLElement | undefined;
	private groupBar: HTMLElement | undefined;
	private tabButtons: HTMLElement[] = [];
	private groupChips: HTMLElement[] = [];
	private tabIndicator: SlidingIndicator | undefined;
	private groupIndicator: SlidingIndicator | undefined;
	/** What was typed into a catalogue card's fields, which outlives the redraw on every push. */
	private readonly typed = new Map<string, string>();
	/** Listeners hung off the current drawing of the list, dropped with it. */
	private readonly whileDrawn = this._register(new DisposableStore());

	constructor(
		@ICommandService private readonly commandService: ICommandService,
		@ILayoutService layoutService: ILayoutService,
		@IContextMenuService private readonly contextMenuService: IContextMenuService,
	) {
		super(localize('nexus.mcp.window', "MCP Servers"), layoutService);
	}

	async show(): Promise<void> {
		this.open();
		const state = await this.commandService.executeCommand<INexusMcpWindowState>('nexusAi.mcpWindow.opened');
		if (state && this.isOpen) {
			this.update(state);
		}
	}

	update(state: INexusMcpWindowState): void {
		this.state = state ?? EMPTY;
		// Somebody with nothing connected yet came here for the catalogue, so the window opens on it.
		// Decided on the first state only: a tab that moved under the reader later would be a tab
		// that moved because a server stopped.
		if (!this.tabChosen && this.isOpen) {
			this.tabChosen = true;
			if (!this.state.servers.some(one => !one.builtin) && this.state.catalogue.length > 0) {
				const owner = this.box?.ownerDocument;
				const onTab = !!owner && this.tabButtons.includes(owner.activeElement as HTMLElement);
				this.tab = 'catalogue';
				this.drawTabs();
				// The window opened with the focus on the tab it was on then. Left there, its ring reads
				// as the current tab's pill around the other one.
				if (onTab) {
					this.firstFocus()?.focus();
				}
			}
		}
		if (this.isOpen && this.body) {
			this.redraw(() => this.draw(this.body!));
		}
	}

	protected fill(body: HTMLElement): void {
		const box = this.box!;
		// Between the head and the list, as the model library has them.
		const tabBar = this.tabBar = box.insertBefore($('.nexus-library-tabs'), body);
		tabBar.setAttribute('role', 'tablist');
		this.tabIndicator = this.whileOpen.add(new SlidingIndicator(tabBar, 'nexus-library-tab-indicator'));
		const groupBar = this.groupBar = box.insertBefore($('.nexus-library-filters'), body);
		this.groupIndicator = this.whileOpen.add(new SlidingIndicator(groupBar, 'nexus-library-filter-indicator', { wearsItsColours: true }));

		const foot = this.foot!;
		this.noteText = foot.appendChild($('span.nexus-library-note'));
		this.meter = foot.appendChild($('span.nexus-mcp-meter'));
		const add = this.addButton = foot.appendChild($('button.nexus-library-reload'));
		add.textContent = localize('nexus.mcp.addManually', "Add Manually...");
		add.title = localize('nexus.mcp.addManuallyTitle', "Add a server the catalogue does not have, by its command or address");
		this.whileOpen.add(addDisposableListener(add, EventType.CLICK, () => {
			void this.commandService.executeCommand('nexusAi.mcpWindow.add');
		}));
		this.whileOpen.add(addDisposableListener(body, EventType.CLICK, event => this.onClick(event)));
		this.drawTabs();
		this.draw(body);
	}

	protected override focusOrder(): HTMLElement[] {
		// The tabs, then the list, then the footer: what a reader came here to do is switch
		// something on, start something or add something, and all three are in the list.
		return [
			...this.tabButtons,
			...(this.tab === 'catalogue' ? this.groupChips : []),
			...this.focusable,
			...(this.addButton ? [this.addButton] : []),
		];
	}

	protected override firstFocus(): HTMLElement | undefined {
		return this.tabButtons.find(one => one.getAttribute('aria-selected') === 'true');
	}

	protected override onHidden(): void {
		this.meter = undefined;
		this.noteText = undefined;
		this.addButton = undefined;
		this.focusable = [];
		this.state = EMPTY;
		this.tab = 'servers';
		this.group = 'all';
		this.tabChosen = false;
		this.tabChanged = false;
		this.tabBar = undefined;
		this.groupBar = undefined;
		this.tabButtons = [];
		this.groupChips = [];
		this.tabIndicator = undefined;
		this.groupIndicator = undefined;
		// A token half typed into a card dies with the window, as a key in the model library does.
		this.typed.clear();
		this.whileDrawn.clear();
	}

	/**
	 * The tabs and the group chips, built once and afterwards only told which is current: a button
	 * replaced on every change is born in its new colour and never takes it, and the one clicked
	 * would take the focus out of the window with it.
	 */
	private drawTabs(): void {
		const tabBar = this.tabBar;
		const groupBar = this.groupBar;
		if (!tabBar || !groupBar) {
			return;
		}
		if (this.tabButtons.length === 0) {
			this.tabButtons = TABS.map(one => {
				const button = tabBar.appendChild($('button.nexus-library-tab'));
				button.textContent = one.label;
				button.setAttribute('role', 'tab');
				button.setAttribute('data-nexus-tab', one.id);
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

		groupBar.classList.toggle('is-hidden', this.tab !== 'catalogue');
		if (this.tab !== 'catalogue') {
			this.groupIndicator?.moveTo(undefined);
			return;
		}
		if (this.groupChips.length === 0) {
			this.groupChips = GROUPS.map(one => {
				const button = groupBar.appendChild($('button.nexus-library-filter'));
				button.textContent = one.label;
				this.whileOpen.add(addDisposableListener(button, EventType.CLICK, () => {
					if (this.group !== one.id) {
						this.group = one.id;
						this.drawTabs();
						this.tabChanged = true;
						if (this.body) {
							this.redraw(() => this.draw(this.body!));
						}
					}
				}));
				return button;
			});
		}
		GROUPS.forEach((one, index) => {
			const chip = this.groupChips[index];
			chip.classList.toggle('checked', one.id === this.group);
			chip.setAttribute('aria-pressed', String(one.id === this.group));
		});
		this.groupIndicator?.moveTo(this.groupChips[GROUPS.findIndex(one => one.id === this.group)]);
	}

	private chooseTab(tab: McpWindowTab): void {
		this.tabChosen = true;
		if (tab === this.tab) {
			return;
		}
		this.tab = tab;
		this.tabChanged = true;
		this.drawTabs();
		if (this.body) {
			this.redraw(() => this.draw(this.body!));
		}
	}

	private draw(body: HTMLElement): void {
		// Where the reader was in the list, before the drawing it was in is thrown away: every push
		// redraws every card, and a server starting elsewhere must not take the caret out of the
		// token somebody is typing, or the focus off the button they are about to press.
		const was = this.whereFocused(body);
		// And where the list was scrolled to: it is emptied and filled again, which puts it back at the
		// top, so a click on Install halfway down threw the reader to the first card. A new tab starts
		// at its own top.
		const scrolled = this.tabChanged ? 0 : body.scrollTop;
		this.whileDrawn.clear();
		body.classList.toggle('is-catalogue', this.tab === 'catalogue');
		body.setAttribute('role', 'tabpanel');
		if (this.tabChanged) {
			this.tabChanged = false;
			springAnimate(body, [{ filter: `blur(${nexusMotion.blur}px)` }, { filter: 'blur(0px)' }], nexusSprings.tabsPanel);
		}
		if (this.tab === 'catalogue') {
			this.drawCatalogue(body);
		} else {
			this.drawServers(body);
		}
		body.scrollTop = scrolled;
		this.restoreFocus(was);
	}

	private drawServers(body: HTMLElement): void {
		// Each switch as it was before this drawing, so one that changed can be drawn where it was
		// and then moved: the list is drawn afresh on every push, and a switch that simply appeared
		// in its new place would never be seen to flip.
		const before = new Map<string, boolean>();
		for (const one of this.focusable) {
			if (one.getAttribute('data-nexus-mcp') === 'toggleTool') {
				before.set(switchKey(one.getAttribute('data-nexus-server') ?? '', one.getAttribute('data-nexus-tool') ?? ''), one.getAttribute('aria-checked') === 'true');
			}
		}
		const flipped: [HTMLElement, boolean][] = [];

		clearNode(body);
		this.focusable = [];
		body.classList.add('nexus-mcp-list');

		if (this.state.off) {
			body.appendChild($('.nexus-mcp-empty')).textContent = this.state.off;
		} else if (this.state.servers.length === 0) {
			const empty = body.appendChild($('.nexus-mcp-empty'));
			empty.appendChild($('p')).textContent = localize(
				'nexus.mcp.none',
				"No MCP server is configured. A server is a program on this machine, or an address, that the assistant can call - a repository, a database, a browser.");
			const browse = empty.appendChild($('button.nexus-library-primary'));
			browse.textContent = localize('nexus.mcp.browse', "Browse the Catalogue");
			browse.setAttribute('data-nexus-mcp', 'browse');
			this.focusable.push(browse);
		}

		for (const server of this.state.servers) {
			this.drawServer(body, server, before, flipped);
		}
		if (flipped.length > 0) {
			// Drawn in the old position and styled there, then set to the new one: the transition
			// in between is the flip.
			void body.offsetWidth;
			for (const [check, enabled] of flipped) {
				check.setAttribute('aria-checked', String(enabled));
			}
		}

		this.drawMeter();
	}

	private drawServer(host: HTMLElement, server: INexusMcpWindowServer, before: ReadonlyMap<string, boolean>, flipped: [HTMLElement, boolean][]): void {
		const card = host.appendChild($('.nexus-mcp-card'));
		card.classList.add(`is-${server.state}`);
		card.setAttribute('data-nexus-server-card', server.id);

		const head = card.appendChild($('.nexus-mcp-head'));
		head.appendChild(mcpMarkFor(server.mark, host.ownerDocument)).classList.add('nexus-mcp-server-mark');
		const name = head.appendChild($('span.nexus-mcp-name'));
		name.textContent = server.label;
		const status = statusOf(server);
		const state = head.appendChild($('span.nexus-mcp-state'));
		state.classList.add(`is-${status.tone}`);
		state.appendChild($('span.nexus-mcp-dot')).setAttribute('aria-hidden', 'true');
		state.appendChild($('span')).textContent = status.word;
		if (status.aside) {
			state.title = status.aside;
		}

		// One thing to press, and only where there is something to do: connect a server that never
		// has, or try again one that failed. Everything else is the switch, or under the dots.
		if (status.action) {
			const button = head.appendChild($('button.nexus-mcp-action.is-primary'));
			button.textContent = status.action;
			button.setAttribute('data-nexus-mcp', 'start');
			button.setAttribute('data-nexus-server', server.id);
			this.focusable.push(button);
		}
		if (!server.builtin) {
			// Animate UI's switch, as on the tools: on is "the assistant may use it".
			const check = head.appendChild($('button.nexus-mcp-check.nexus-mcp-server-switch')) as HTMLElement;
			check.appendChild($('span.nexus-mcp-check-thumb')).setAttribute('aria-hidden', 'true');
			check.setAttribute('role', 'switch');
			check.setAttribute('aria-checked', String(server.enabled));
			check.setAttribute('aria-label', localize('nexus.mcp.useServer', "Use {0}", server.label));
			check.setAttribute('data-nexus-mcp', 'toggleServer');
			check.setAttribute('data-nexus-server', server.id);
			this.focusable.push(check);
		}
		const more = head.appendChild($('button.nexus-mcp-more.codicon.codicon-ellipsis'));
		more.setAttribute('aria-label', localize('nexus.mcp.moreFor', "More for {0}", server.label));
		more.setAttribute('aria-haspopup', 'menu');
		more.setAttribute('data-nexus-mcp', 'more');
		more.setAttribute('data-nexus-server', server.id);
		this.focusable.push(more);

		if (server.error) {
			card.appendChild($('.nexus-mcp-error')).textContent = server.error;
		}
		if (server.note) {
			card.appendChild($('.nexus-mcp-origin')).textContent = server.note;
		}
		// A setup step in the register of one: a sentence and a button, not a red band. A browser
		// the machine does not have is not the product being broken, and drawn as an error on a
		// card the reader has never touched it reads as exactly that.
		if (server.needs) {
			const needs = card.appendChild($('.nexus-mcp-needs'));
			needs.appendChild($('span.nexus-mcp-needs-said')).textContent = server.needs;
			if (server.needsAction) {
				const button = needs.appendChild($('button.nexus-mcp-setup'));
				button.textContent = server.needsAction;
				button.setAttribute('data-nexus-mcp', 'setup');
				button.setAttribute('data-nexus-server', server.id);
				this.focusable.push(button);
			}
		}
		if (server.tools.length === 0) {
			return;
		}

		const toggle = card.appendChild($('button.nexus-mcp-toggle'));
		const open = this.opened.has(server.id);
		toggle.textContent = open
			? localize('nexus.mcp.hideTools', "Hide {0} tools", server.tools.length)
			: localize('nexus.mcp.showTools', "Show {0} tools", server.tools.length);
		toggle.setAttribute('data-nexus-mcp', 'tools');
		toggle.setAttribute('data-nexus-server', server.id);
		toggle.setAttribute('aria-expanded', String(open));
		this.focusable.push(toggle);
		if (!open) {
			return;
		}

		const list = card.appendChild($('.nexus-mcp-tools'));
		for (const tool of server.tools) {
			const row = list.appendChild($('.nexus-mcp-tool'));
			// Animate UI's switch: a track and a thumb that travels along it.
			const check = row.appendChild($('button.nexus-mcp-check')) as HTMLElement;
			check.appendChild($('span.nexus-mcp-check-thumb')).setAttribute('aria-hidden', 'true');
			check.setAttribute('role', 'switch');
			const was = before.get(switchKey(server.id, tool.name));
			check.setAttribute('aria-checked', String(was ?? tool.enabled));
			if (was !== undefined && was !== tool.enabled) {
				flipped.push([check, tool.enabled]);
			}
			check.setAttribute('aria-label', tool.name);
			check.setAttribute('data-nexus-mcp', 'toggleTool');
			check.setAttribute('data-nexus-server', server.id);
			check.setAttribute('data-nexus-tool', tool.name);
			this.focusable.push(check);

			const main = row.appendChild($('.nexus-mcp-tool-main'));
			const title = main.appendChild($('.nexus-mcp-tool-name'));
			title.textContent = tool.title || tool.name;
			for (const mark of marksFor(tool)) {
				const chip = title.appendChild($('span.nexus-mcp-mark'));
				chip.textContent = mark;
			}
			// In full. This is the text that goes into the model's prompt and tells it when to reach
			// for the thing, which makes it the one place an instruction could be hidden - so it is
			// shown as written rather than trimmed to fit.
			const said = main.appendChild($('.nexus-mcp-tool-said'));
			said.textContent = tool.description;
		}
	}

	private drawCatalogue(body: HTMLElement): void {
		clearNode(body);
		this.focusable = [];
		body.classList.add('nexus-mcp-list');
		this.drawMeter();

		if (this.state.off) {
			body.appendChild($('.nexus-mcp-empty')).textContent = this.state.off;
		}
		const preamble = body.appendChild($('.nexus-library-preamble.nexus-mcp-preamble'));
		preamble.textContent = localize('nexus.mcp.cataloguePreamble',
			"Servers from the companies behind each service and from the Model Context Protocol project. Install adds one to your settings for every project and starts it; a service you sign in to asks once, in the browser. A token you type here is kept encrypted by the editor, never written into a file.");

		const shown = this.state.catalogue.filter(one => this.group === 'all' || one.group === this.group);
		if (shown.length === 0) {
			body.appendChild($('.nexus-library-empty')).textContent = localize('nexus.mcp.catalogueEmpty', "Nothing in this group yet.");
			return;
		}
		const owner = body.ownerDocument;
		for (const entry of shown) {
			body.appendChild(this.catalogueCard(entry, owner));
		}
	}

	private catalogueCard(entry: INexusMcpWindowCatalogueEntry, owner: Document): HTMLElement {
		const card = $('.nexus-library-card.nexus-mcp-entry');
		card.classList.add(`is-${entry.state}`);
		card.setAttribute('data-nexus-entry', entry.id);

		card.appendChild($('.nexus-library-mark-box')).appendChild(mcpMarkFor(entry.mark, owner));

		const main = card.appendChild($('.nexus-library-main'));
		const heading = main.appendChild($('.nexus-library-name-row'));
		heading.appendChild($('span.nexus-library-name')).textContent = entry.name;
		if (entry.state === 'added') {
			heading.appendChild($('span.nexus-library-held')).textContent = localize('nexus.mcp.installed', "Installed");
		}
		main.appendChild($('.nexus-mcp-maker')).textContent = localize('nexus.mcp.by', "by {0}", entry.maker);
		main.appendChild($('p.nexus-library-description')).textContent = entry.description;

		const chips = main.appendChild($('.nexus-mcp-chips'));
		for (const chip of entry.chips) {
			chips.appendChild($('span.nexus-mcp-chip')).textContent = chip;
		}

		// Word for word what goes into mcp.json, which is what lets the start trust it: the reader
		// saw this before they clicked Install.
		const launch = main.appendChild($('code.nexus-mcp-launch'));
		launch.textContent = entry.launch;

		if (entry.state !== 'added') {
			this.drawInputs(main, entry);
		}
		if (entry.needs) {
			const needs = main.appendChild($('.nexus-mcp-needs'));
			needs.appendChild($('span.nexus-mcp-needs-said')).textContent = entry.needs;
			if (entry.needsAction) {
				const get = needs.appendChild($('button.nexus-mcp-setup'));
				get.textContent = entry.needsAction;
				get.setAttribute('data-nexus-mcp', 'getRuntime');
				get.setAttribute('data-nexus-entry', entry.id);
				this.focusable.push(get);
			}
		}
		if (entry.error) {
			const error = main.appendChild($('p.nexus-library-service-error'));
			error.id = `nexus-mcp-error-${entry.id}`;
			error.textContent = entry.error;
		}

		this.drawEntryAction(card.appendChild($('.nexus-library-side')), entry);
		return card;
	}

	/**
	 * The values a server takes, in its card - not a quick input, which would open over this window
	 * and take the focus out of its trap. Each has a label of its own above it, because the field is
	 * a password and its placeholder vanishes the moment anything is typed.
	 */
	private drawInputs(main: HTMLElement, entry: INexusMcpWindowCatalogueEntry): void {
		if (entry.inputs.length === 0) {
			return;
		}
		const form = main.appendChild($('.nexus-library-form.nexus-mcp-form'));
		for (const input of entry.inputs) {
			const label = form.appendChild($('label.nexus-mcp-field-label')) as HTMLLabelElement;
			label.textContent = input.label;
			const field = form.appendChild($('input.nexus-library-field')) as HTMLInputElement;
			field.type = 'password';
			field.spellcheck = false;
			field.autocomplete = 'off';
			field.id = `nexus-mcp-field-${input.id}`;
			label.htmlFor = field.id;
			field.value = this.typed.get(input.id) ?? '';
			field.required = !input.optional;
			field.setAttribute('data-nexus-field', input.id);
			field.setAttribute('data-nexus-entry', entry.id);
			if (entry.error) {
				field.setAttribute('aria-describedby', `nexus-mcp-error-${entry.id}`);
			}
			this.whileDrawn.add(addDisposableListener(field, EventType.INPUT, () => {
				this.typed.set(input.id, field.value);
				this.syncInstall(entry);
			}));
			this.whileDrawn.add(addDisposableListener(field, EventType.KEY_DOWN, (event: KeyboardEvent) => {
				if (event.key === 'Enter' && this.canInstall(entry)) {
					event.preventDefault();
					this.install(entry);
				}
			}));
			this.focusable.push(field);
		}
	}

	private drawEntryAction(side: HTMLElement, entry: INexusMcpWindowCatalogueEntry): void {
		side.setAttribute('aria-busy', String(entry.state === 'installing'));
		if (entry.state === 'installing') {
			side.appendChild($('.nexus-library-bar.indeterminate')).appendChild($('.nexus-library-bar-fill'));
			side.appendChild($('span.nexus-library-status')).textContent = localize('nexus.mcp.installing', "Installing…");
			return;
		}
		if (entry.state === 'added') {
			const said = side.appendChild($('span.nexus-mcp-entry-state'));
			said.classList.add(`is-${entry.serverState || 'stopped'}`);
			said.textContent = serverWord(entry.serverState);
			// Not connected, or failed: connecting it again is one press here, not a trip to its card.
			if (entry.serverState === 'unconnected' || entry.serverState === 'error') {
				const connect = side.appendChild($('button.nexus-library-primary'));
				connect.textContent = entry.serverState === 'error'
					? localize('nexus.mcp.tryAgain', "Try Again")
					: localize('nexus.mcp.connect', "Connect");
				connect.setAttribute('data-nexus-mcp', 'start');
				connect.setAttribute('data-nexus-entry', entry.id);
				connect.setAttribute('data-nexus-server', entry.serverId);
				this.focusable.push(connect);
			}
			const show = side.appendChild($('button.nexus-library-secondary'));
			show.textContent = localize('nexus.mcp.manage', "Manage");
			show.title = localize('nexus.mcp.manageTitle', "Switch {0} off, restart it or remove it", entry.name);
			show.setAttribute('data-nexus-mcp', 'showServer');
			show.setAttribute('data-nexus-entry', entry.id);
			show.setAttribute('data-nexus-server', entry.serverId);
			this.focusable.push(show);
			return;
		}
		const install = side.appendChild($<HTMLButtonElement>('button.nexus-library-primary'));
		// Connect, whatever it takes underneath: written into the settings, started, signed in to.
		install.textContent = entry.state === 'failed'
			? localize('nexus.mcp.tryAgain', "Try Again")
			: localize('nexus.mcp.connect', "Connect");
		install.title = localize('nexus.mcp.connectTitle', "Add {0} and connect it; a service you sign in to opens in the browser", entry.name);
		install.setAttribute('data-nexus-mcp', 'install');
		install.setAttribute('data-nexus-entry', entry.id);
		install.disabled = !this.canInstall(entry);
		this.focusable.push(install);
	}

	/** Install is offered once the machine can run the server and every value it cannot do without is typed. */
	private canInstall(entry: INexusMcpWindowCatalogueEntry): boolean {
		return entry.state !== 'needs' && entry.state !== 'installing' && entry.state !== 'added'
			&& entry.inputs.every(input => input.optional || (this.typed.get(input.id) ?? '').trim() !== '');
	}

	/** Moves the Install button on as a value is typed, without redrawing the card the caret is in. */
	private syncInstall(entry: INexusMcpWindowCatalogueEntry): void {
		for (const one of this.focusable) {
			if (one.getAttribute('data-nexus-mcp') === 'install' && one.getAttribute('data-nexus-entry') === entry.id) {
				(one as HTMLButtonElement).disabled = !this.canInstall(entry);
			}
		}
	}

	private install(entry: INexusMcpWindowCatalogueEntry): void {
		const values = Object.fromEntries(entry.inputs.map(input => [input.id, this.typed.get(input.id) ?? '']));
		void this.commandService.executeCommand('nexusAi.mcpWindow.install', entry.id, values);
		// Sent, and gone from here: the editor keeps what matters, and a token left in this window's
		// memory would outlive the card it was typed into for as long as the window stays up.
		for (const input of entry.inputs) {
			this.typed.delete(input.id);
		}
	}

	/** What is not worth a button of its own: restart, output, the file it is written in, removing it. */
	private showMore(anchor: HTMLElement, server: INexusMcpWindowServer): void {
		const run = (id: string) => () => this.commandService.executeCommand(id, server.id);
		const running = server.state === 'running' || server.state === 'starting';
		const actions = server.builtin
			? [
				...(running ? [new Action('stop', localize('nexus.mcp.stop', "Stop"), undefined, true, run('nexusAi.mcpWindow.stop'))] : []),
				new Action('output', localize('nexus.mcp.showOutput', "Show Output"), undefined, true, run('nexusAi.mcpWindow.output')),
			]
			: [
				new Action('restart', localize('nexus.mcp.restart', "Restart"), undefined, true, run('nexusAi.mcpWindow.restart')),
				new Action('output', localize('nexus.mcp.showOutput', "Show Output"), undefined, true, run('nexusAi.mcpWindow.output')),
				new Action('configure', localize('nexus.mcp.openConfiguration', "Open Configuration"), undefined, true, run('nexusAi.mcpWindow.configure')),
				...(server.removable ? [new Action('remove', localize('nexus.mcp.removeEllipsis', "Remove..."), undefined, true, run('nexusAi.mcpWindow.remove'))] : []),
			];
		this.contextMenuService.showContextMenu({
			getAnchor: () => anchor,
			getActions: () => actions,
			// Over this window, which sits at the context view's own height.
			layer: 1,
			onHide: () => {
				for (const action of actions) {
					action.dispose();
				}
			},
		});
	}

	/** Takes the reader to the card of the server an entry became. */
	private showServer(serverId: string): void {
		this.chooseTab('servers');
		const card = [...(this.body?.children ?? [])].find(one => one.getAttribute('data-nexus-server-card') === serverId);
		if (isHTMLElement(card)) {
			card.scrollIntoView({ block: 'nearest' });
			this.focusable.find(one => one.getAttribute('data-nexus-server') === serverId)?.focus();
		}
	}

	/**
	 * The element with the focus, by what it is rather than by identity, so a redraw can find it
	 * again: the attributes that name it, compared as strings. Not a selector - a server's id holds
	 * the reader's own key from mcp.json, a quote in it made the selector invalid, and the throw in
	 * the middle of the redraw left the window deaf to Escape and Tab.
	 */
	private whereFocused(body: HTMLElement): { readonly marks: readonly [string, string][]; readonly caret: number | undefined } | undefined {
		const active = body.ownerDocument.activeElement;
		if (!isHTMLElement(active) || !body.contains(active)) {
			return undefined;
		}
		const marks = FOCUS_MARKS
			.map(name => [name, active.getAttribute(name)] as const)
			.filter((one): one is [string, string] => one[1] !== null);
		if (marks.length === 0) {
			return undefined;
		}
		return { marks, caret: isHTMLInputElement(active) ? active.selectionStart ?? undefined : undefined };
	}

	private restoreFocus(was: { readonly marks: readonly [string, string][]; readonly caret: number | undefined } | undefined): void {
		if (!was) {
			return;
		}
		const found = this.focusable.find(one => FOCUS_MARKS.every(name => one.getAttribute(name) === (was.marks.find(mark => mark[0] === name)?.[1] ?? null)));
		if (!found) {
			return;
		}
		found.focus();
		if (was.caret !== undefined && isHTMLInputElement(found)) {
			found.setSelectionRange(was.caret, was.caret);
		}
	}

	private drawMeter(): void {
		if (this.noteText) {
			this.noteText.textContent = this.state.note;
		}
		if (this.meter) {
			this.meter.textContent = this.state.budget > 0
				? localize('nexus.mcp.meter', "{0} of {1} tokens of tools{2}",
					thousands(this.state.tokens),
					thousands(this.state.budget),
					this.state.deferred ? localize('nexus.mcp.held', ", {0} held back", this.state.deferred) : '')
				: '';
		}
	}

	private onClick(event: MouseEvent): void {
		const target = event.target;
		const button = isHTMLElement(target) ? target.closest('[data-nexus-mcp]') : undefined;
		if (!isHTMLElement(button)) {
			return;
		}
		const action = button.getAttribute('data-nexus-mcp') ?? '';
		const server = button.getAttribute('data-nexus-server') ?? '';
		const entryId = button.getAttribute('data-nexus-entry') ?? '';
		if (action === 'browse') {
			this.chooseTab('catalogue');
			return;
		}
		if (action === 'showServer') {
			this.showServer(server);
			return;
		}
		if (action === 'install') {
			const entry = this.state.catalogue.find(one => one.id === entryId);
			if (entry && this.canInstall(entry)) {
				this.install(entry);
			}
			return;
		}
		if (action === 'more') {
			const known = this.state.servers.find(one => one.id === server);
			if (known) {
				this.showMore(button, known);
			}
			return;
		}
		if (action === 'toggleServer') {
			void this.commandService.executeCommand('nexusAi.mcpWindow.toggleServer', server);
			return;
		}
		if (action === 'getRuntime') {
			void this.commandService.executeCommand('nexusAi.mcpWindow.getRuntime', entryId);
			return;
		}
		if (action === 'tools') {
			if (this.opened.has(server)) {
				this.opened.delete(server);
			} else {
				this.opened.add(server);
			}
			if (this.body) {
				this.redraw(() => this.draw(this.body!));
			}
			return;
		}
		if (action === 'toggleTool') {
			void this.commandService.executeCommand('nexusAi.mcpWindow.toggleTool', server, button.getAttribute('data-nexus-tool') ?? '');
			return;
		}
		// Written out rather than composed. `executeCommand` takes a string either way, but a
		// composed id cannot be grepped, and the test that holds these against the ids the panel
		// registers is the only thing standing between a renamed command and a button that silently
		// does nothing.
		switch (action) {
			case 'start':
				void this.commandService.executeCommand('nexusAi.mcpWindow.start', server);
				return;
			case 'stop':
				void this.commandService.executeCommand('nexusAi.mcpWindow.stop', server);
				return;
			case 'restart':
				void this.commandService.executeCommand('nexusAi.mcpWindow.restart', server);
				return;
			case 'output':
				void this.commandService.executeCommand('nexusAi.mcpWindow.output', server);
				return;
			case 'configure':
				void this.commandService.executeCommand('nexusAi.mcpWindow.configure', server);
				return;
			case 'setup':
				void this.commandService.executeCommand('nexusAi.mcpWindow.setup', server);
				return;
			case 'remove':
				void this.commandService.executeCommand('nexusAi.mcpWindow.remove', server);
				return;
			default:
				return;
		}
	}
}

function thousands(value: number): string {
	return value >= 1000 ? `${Math.round(value / 100) / 10}k` : String(value);
}

/** How a catalogue card says what the server it added is doing. */
function serverWord(state: string): string {
	switch (state) {
		case 'running':
			return localize('nexus.mcp.connected', "Connected");
		case 'starting':
			return localize('nexus.mcp.connecting', "Connecting…");
		case 'error':
			return localize('nexus.mcp.cantConnect', "Can't connect");
		case 'unconnected':
			return localize('nexus.mcp.notConnected', "Not connected");
		default:
			return localize('nexus.mcp.ready', "Ready");
	}
}

interface IServerStatus {
	readonly word: string;
	readonly tone: 'on' | 'busy' | 'ready' | 'off' | 'bad';
	/** A longer word for the status, where the short one leaves something out. */
	readonly aside?: string;
	/** The one button the card offers, where there is something to do. */
	readonly action?: string;
}

/**
 * What a server card says it is, in the reader's words rather than the connection's.
 *
 * A server that is stopped but has run before is **Ready**, not Stopped: it starts the moment the
 * assistant uses it, so a Start button there was a step that did nothing anyone needed - and the
 * reason a server looked broken after every restart of the editor.
 */
function statusOf(server: INexusMcpWindowServer): IServerStatus {
	if (!server.enabled) {
		return { word: localize('nexus.mcp.off', "Off"), tone: 'off', aside: localize('nexus.mcp.offAside', "The assistant does not use it while it is switched off.") };
	}
	switch (server.state) {
		case 'running':
			return server.toolsAreLive
				? { word: localize('nexus.mcp.connected', "Connected"), tone: 'on' }
				: { word: localize('nexus.mcp.connecting', "Connecting…"), tone: 'busy', aside: localize('nexus.mcp.connectingAside', "Waiting for it to answer - or for you to finish signing in, in the browser.") };
		case 'starting':
			return { word: localize('nexus.mcp.connecting', "Connecting…"), tone: 'busy' };
		case 'error':
			return { word: localize('nexus.mcp.cantConnect', "Can't connect"), tone: 'bad', action: localize('nexus.mcp.tryAgain', "Try Again") };
		default:
			if (server.builtin) {
				return { word: localize('nexus.mcp.ready', "Ready"), tone: 'ready', aside: localize('nexus.mcp.builtinReady', "Starts on the agent's first look at the page.") };
			}
			return server.tools.length > 0
				? { word: localize('nexus.mcp.ready', "Ready"), tone: 'ready', aside: localize('nexus.mcp.readyAside', "Starts by itself when the assistant uses it.") }
				: { word: localize('nexus.mcp.notConnected', "Not connected"), tone: 'off', action: localize('nexus.mcp.connect', "Connect") };
	}
}

function marksFor(tool: INexusMcpWindowTool): string[] {
	const marks: string[] = [];
	if (tool.readOnly) {
		marks.push(localize('nexus.mcp.reads', "reads only"));
	}
	if (tool.destructive) {
		marks.push(localize('nexus.mcp.destroys', "destroys"));
	}
	if (tool.always) {
		marks.push(localize('nexus.mcp.allowed', "allowed without asking"));
	}
	if (tool.deferred) {
		marks.push(localize('nexus.mcp.deferred', "found on demand"));
	}
	return marks;
}

function switchKey(server: string, tool: string): string {
	return `${server}\u0000${tool}`;
}
