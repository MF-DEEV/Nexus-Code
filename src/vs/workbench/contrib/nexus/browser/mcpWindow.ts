/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// NEXUS PATCH

import { $, addDisposableListener, clearNode, EventType, isHTMLElement } from '../../../../base/browser/dom.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { ILayoutService } from '../../../../platform/layout/browser/layoutService.js';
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
}

export interface INexusMcpWindowState {
	readonly servers: readonly INexusMcpWindowServer[];
	readonly tokens: number;
	readonly budget: number;
	readonly deferred: number;
	readonly note: string;
	/** Empty where MCP is on. Otherwise why nothing here will be offered to a model. */
	readonly off: string;
}

const EMPTY: INexusMcpWindowState = { servers: [], tokens: 0, budget: 0, deferred: 0, note: '', off: '' };

export class NexusMcpWindow extends NexusOverlay {

	private state: INexusMcpWindowState = EMPTY;
	private meter: HTMLElement | undefined;
	private noteText: HTMLElement | undefined;
	private addButton: HTMLElement | undefined;
	private readonly opened = new Set<string>();
	private focusable: HTMLElement[] = [];

	constructor(
		@ICommandService private readonly commandService: ICommandService,
		@ILayoutService layoutService: ILayoutService,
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
		if (this.isOpen && this.body) {
			this.redraw(() => this.draw(this.body!));
		}
	}

	protected fill(body: HTMLElement): void {
		const foot = this.foot!;
		this.noteText = foot.appendChild($('span.nexus-library-note'));
		this.meter = foot.appendChild($('span.nexus-mcp-meter'));
		const add = this.addButton = foot.appendChild($('button.nexus-library-reload'));
		add.textContent = localize('nexus.mcp.add', "Add a Server");
		this.whileOpen.add(addDisposableListener(add, EventType.CLICK, () => {
			void this.commandService.executeCommand('nexusAi.mcpWindow.add');
		}));
		this.whileOpen.add(addDisposableListener(body, EventType.CLICK, event => this.onClick(event)));
		this.draw(body);
	}

	protected override focusOrder(): HTMLElement[] {
		// The list first, then the footer: what a reader came here to do is switch something on or
		// start something, and both are in the list.
		return [...this.focusable, ...(this.addButton ? [this.addButton] : [])];
	}

	protected override onHidden(): void {
		this.meter = undefined;
		this.noteText = undefined;
		this.addButton = undefined;
		this.focusable = [];
		this.state = EMPTY;
	}

	private draw(body: HTMLElement): void {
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
			body.appendChild($('.nexus-mcp-empty')).textContent = localize(
				'nexus.mcp.none',
				"No MCP server is configured. A server is a program on this machine, or an address, that the assistant can call - a repository, a database, a browser.");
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

	private drawServer(host: HTMLElement, server: INexusMcpWindowServer, before: ReadonlyMap<string, boolean>, flipped: [HTMLElement, boolean][]): void {
		const card = host.appendChild($('.nexus-mcp-card'));
		card.classList.add(`is-${server.state}`);

		const head = card.appendChild($('.nexus-mcp-head'));
		const name = head.appendChild($('span.nexus-mcp-name'));
		name.textContent = server.label;
		const state = head.appendChild($('span.nexus-mcp-state'));
		state.textContent = wordFor(server, this.opened.has(server.id));

		for (const [action, label] of actionsFor(server)) {
			const button = head.appendChild($('button.nexus-mcp-action'));
			button.textContent = label;
			button.setAttribute('data-nexus-mcp', action);
			button.setAttribute('data-nexus-server', server.id);
			this.focusable.push(button);
		}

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
		if (server.origin) {
			card.appendChild($('.nexus-mcp-origin')).textContent = server.origin;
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

	private onClick(event: MouseEvent): void {
		const target = event.target;
		const button = isHTMLElement(target) ? target.closest('[data-nexus-mcp]') : undefined;
		if (!isHTMLElement(button)) {
			return;
		}
		const action = button.getAttribute('data-nexus-mcp') ?? '';
		const server = button.getAttribute('data-nexus-server') ?? '';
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
			default:
				return;
		}
	}
}

function thousands(value: number): string {
	return value >= 1000 ? `${Math.round(value / 100) / 10}k` : String(value);
}

function wordFor(server: INexusMcpWindowServer, _open: boolean): string {
	switch (server.state) {
		case 'running':
			return localize('nexus.mcp.running', "Running");
		case 'starting':
			return localize('nexus.mcp.starting', "Starting");
		case 'error':
			return localize('nexus.mcp.failed', "Failed");
		default:
			// Said rather than implied: a stopped server still lists the tools it had last time, and
			// a list that does not say so is a list claiming to know something it does not.
			return server.tools.length > 0 && !server.toolsAreLive
				? localize('nexus.mcp.stoppedSeen', "Stopped, last seen")
				: localize('nexus.mcp.stopped', "Stopped");
	}
}

function actionsFor(server: INexusMcpWindowServer): [string, string][] {
	const running = server.state === 'running' || server.state === 'starting';
	// A server the extension provides has no configuration file to open, and no Start while it
	// has nothing to drive: it starts on the agent's first look, and the card says so.
	if (server.builtin) {
		return [
			...(running ? [['stop', localize('nexus.mcp.stop', "Stop")] as [string, string]] : []),
			...(server.needs ? [] : [['output', localize('nexus.mcp.output', "Output")] as [string, string]]),
		];
	}
	return [
		running ? ['stop', localize('nexus.mcp.stop', "Stop")] : ['start', localize('nexus.mcp.start', "Start")],
		['restart', localize('nexus.mcp.restart', "Restart")],
		['output', localize('nexus.mcp.output', "Output")],
		['configure', localize('nexus.mcp.configure', "Configuration")],
	];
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
