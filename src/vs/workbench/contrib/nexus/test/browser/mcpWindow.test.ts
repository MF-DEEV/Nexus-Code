/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { mainWindow } from '../../../../../base/browser/window.js';
import { Event } from '../../../../../base/common/event.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IAction } from '../../../../../base/common/actions.js';
import { IDisposable } from '../../../../../base/common/lifecycle.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { IContextMenuService } from '../../../../../platform/contextview/browser/contextView.js';
import { TestInstantiationService } from '../../../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { ILayoutService } from '../../../../../platform/layout/browser/layoutService.js';
import { INexusMcpWindowCatalogueEntry, INexusMcpWindowState, INexusMcpWindowTool, NexusMcpWindow } from '../../browser/mcpWindow.js';

class AnsweringCommands implements ICommandService {

	declare readonly _serviceBrand: undefined;
	readonly onWillExecuteCommand = Event.None;
	readonly onDidExecuteCommand = Event.None;
	answer: INexusMcpWindowState | undefined;
	readonly sent: { id: string; args: unknown[] }[] = [];

	async executeCommand<T>(id: string, ...args: unknown[]): Promise<T | undefined> {
		if (id !== 'nexusAi.mcpWindow.opened') {
			this.sent.push({ id, args });
		}
		return (id === 'nexusAi.mcpWindow.opened' ? this.answer : undefined) as T | undefined;
	}
}

function tool(name: string, enabled: boolean): INexusMcpWindowTool {
	return { name, title: name, description: `What ${name} does.`, readOnly: false, destructive: false, enabled, always: false, deferred: false };
}

function state(tools: INexusMcpWindowTool[], catalogue: INexusMcpWindowCatalogueEntry[] = []): INexusMcpWindowState {
	return {
		servers: [{
			id: 'fs', collectionId: 'c', label: 'Files', state: 'running', error: '', origin: '', enabled: true,
			toolsAreLive: true, tools, builtin: false, note: '', needs: '', needsAction: '', mark: 'github', removable: true,
		}],
		catalogue,
		tokens: 0, budget: 0, deferred: 0, note: '', off: '',
	};
}

function entry(id: string, over: Partial<INexusMcpWindowCatalogueEntry> = {}): INexusMcpWindowCatalogueEntry {
	return {
		id, name: id, maker: 'Maker', mark: id, group: 'code', description: `What ${id} reaches.`, launch: `https://${id}.example/mcp`,
		chips: ['Hosted'], state: 'available', needs: '', needsAction: '', inputs: [], error: '', serverId: '', serverState: '',
		...over,
	};
}

const POSTGRES = entry('postgres', { group: 'data', inputs: [{ id: 'postgres-uri', label: 'Connection string', optional: false }] });

suite('Nexus - the MCP window', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	let container: HTMLElement;
	let commands: AnsweringCommands;
	let window: NexusMcpWindow;
	let menus: (readonly IAction[])[];

	setup(() => {
		container = mainWindow.document.createElement('div');
		mainWindow.document.body.appendChild(container);
		commands = new AnsweringCommands();
		const services = store.add(new TestInstantiationService());
		services.stub(ILayoutService, { activeContainer: container } as ILayoutService);
		services.stub(ICommandService, commands);
		menus = [];
		services.stub(IContextMenuService, { showContextMenu: (delegate: { getActions(): readonly IAction[] }) => menus.push(delegate.getActions()) } as unknown as IContextMenuService);
		window = store.add(services.createInstance(NexusMcpWindow));
	});

	teardown(() => {
		window.hide();
		container.remove();
	});

	function switches(): HTMLElement[] {
		return [...container.querySelectorAll<HTMLElement>('[data-nexus-mcp="toggleTool"]')];
	}

	// The list is drawn afresh on every push, so a switch that changed is drawn where it was and
	// then set to where it is: that last step is the one its stylesheet animates, like Animate UI's.
	test('a tool switched off flips on its switch, and a tool left alone does not move', async () => {
		commands.answer = state([tool('read', true), tool('write', true)]);
		await window.show();
		container.querySelector<HTMLElement>('[data-nexus-mcp="tools"]')?.click();

		// Read synchronously, before anything else could touch the switches.
		const observer = new MutationObserver(() => { });
		observer.observe(container, { subtree: true, attributes: true, attributeFilter: ['aria-checked'], attributeOldValue: true });
		window.update(state([tool('read', true), tool('write', false)]));
		// A switch drawn afresh has its attribute set for the first time (from nothing); a flip is a
		// switch whose attribute had a value and was given another.
		const changes = observer.takeRecords().filter(record => record.oldValue !== null).map(record => {
			const target = record.target as HTMLElement;
			return { tool: target.getAttribute('data-nexus-tool'), from: record.oldValue, to: target.getAttribute('aria-checked') };
		});
		observer.disconnect();

		assert.deepStrictEqual({
			changes,
			drawn: switches().map(one => ({ tool: one.getAttribute('data-nexus-tool'), checked: one.getAttribute('aria-checked'), thumb: one.firstElementChild?.className })),
		}, {
			changes: [{ tool: 'write', from: 'true', to: 'false' }],
			drawn: [
				{ tool: 'read', checked: 'true', thumb: 'nexus-mcp-check-thumb' },
				{ tool: 'write', checked: 'false', thumb: 'nexus-mcp-check-thumb' },
			],
		});
	});

	function tab(name: string): HTMLElement {
		return container.querySelector<HTMLElement>(`[data-nexus-tab="${name}"]`)!;
	}

	function card(id: string): HTMLElement {
		return container.querySelector<HTMLElement>(`[data-nexus-entry="${id}"].nexus-mcp-entry`)!;
	}

	function installOf(id: string): HTMLButtonElement {
		return card(id).querySelector<HTMLButtonElement>('[data-nexus-mcp="install"]')!;
	}

	// Somebody with nothing connected came for the catalogue. The tabs are built once: a tab
	// replaced on every switch never takes its colour, and takes the focus with it.
	test('with no server of its own the window opens on the catalogue, its tabs built once', async () => {
		commands.answer = { ...state([], [entry('github'), entry('nomark', { mark: 'nomark', group: 'docs' })]), servers: [] };
		await window.show();
		const tabs = [tab('servers'), tab('catalogue')];
		const opened = { selected: tab('catalogue').getAttribute('aria-selected'), cards: [...container.querySelectorAll('.nexus-mcp-entry')].map(one => one.getAttribute('data-nexus-entry')) };
		tab('servers').click();
		const after = container.querySelectorAll('.nexus-mcp-entry').length;
		tab('catalogue').click();

		assert.deepStrictEqual({
			opened,
			cardsOnServersTab: after,
			sameTabs: tab('servers') === tabs[0] && tab('catalogue') === tabs[1],
			// A mark the set has is filled; one it lacks is the outlined hexagon.
			marks: ['github', 'nomark'].map(id => card(id).querySelector('path')?.getAttribute('fill')),
		}, {
			opened: { selected: 'true', cards: ['github', 'nomark'] },
			cardsOnServersTab: 0,
			sameTabs: true,
			marks: ['currentColor', 'none'],
		});
	});

	test('a group chip narrows the catalogue to its servers', async () => {
		commands.answer = state([], [entry('github'), POSTGRES]);
		await window.show();
		tab('catalogue').click();
		[...container.querySelectorAll<HTMLElement>('.nexus-library-filter')].find(one => one.textContent === 'Data')!.click();
		assert.deepStrictEqual([...container.querySelectorAll('.nexus-mcp-entry')].map(one => one.getAttribute('data-nexus-entry')), ['postgres']);
	});

	// The value a server cannot do without is typed in its card; what was typed survives the redraw
	// every push makes, is sent with Install, and is gone from the window once sent.
	test('Install waits for a required value, keeps it through a redraw and sends it', async () => {
		commands.answer = state([], [POSTGRES]);
		await window.show();
		tab('catalogue').click();
		const before = installOf('postgres').disabled;
		const field = card('postgres').querySelector<HTMLInputElement>('input')!;
		field.value = 'postgresql://me@db/app';
		field.dispatchEvent(new InputEvent('input'));
		const typed = installOf('postgres').disabled;
		window.update(state([], [POSTGRES]));
		const kept = card('postgres').querySelector<HTMLInputElement>('input')!.value;
		installOf('postgres').click();
		window.update(state([], [POSTGRES]));

		assert.deepStrictEqual({
			before, typed, kept,
			type: field.type,
			label: card('postgres').querySelector('label')?.textContent,
			sent: commands.sent,
			afterSending: card('postgres').querySelector<HTMLInputElement>('input')!.value,
		}, {
			before: true, typed: false, kept: 'postgresql://me@db/app',
			type: 'password',
			label: 'Connection string',
			sent: [{ id: 'nexusAi.mcpWindow.install', args: ['postgres', { 'postgres-uri': 'postgresql://me@db/app' }] }],
			afterSending: '',
		});
	});

	test('a server the machine cannot run offers its runtime instead of Install', async () => {
		commands.answer = state([], [entry('memory', { state: 'needs', needs: 'Needs Node.js.', needsAction: 'Get Node.js' })]);
		await window.show();
		tab('catalogue').click();
		card('memory').querySelector<HTMLElement>('[data-nexus-mcp="getRuntime"]')!.click();
		assert.deepStrictEqual({ install: installOf('memory').disabled, sent: commands.sent }, {
			install: true,
			sent: [{ id: 'nexusAi.mcpWindow.getRuntime', args: ['memory'] }],
		});
	});

	test('an installed server says what it is doing and leads to its card', async () => {
		commands.answer = state([], [entry('files', { state: 'added', serverId: 'fs', serverState: 'running' })]);
		await window.show();
		tab('catalogue').click();
		const said = card('files').querySelector('.nexus-mcp-entry-state')?.textContent;
		card('files').querySelector<HTMLElement>('[data-nexus-mcp="showServer"]')!.click();
		assert.deepStrictEqual({
			said,
			tab: tab('servers').getAttribute('aria-selected'),
			focused: container.ownerDocument.activeElement?.closest('[data-nexus-server-card]')?.getAttribute('data-nexus-server-card'),
		}, { said: 'Connected', tab: 'true', focused: 'fs' });
	});

	// A server's id carries the reader's own key from mcp.json, and a key may hold a quote. Built
	// into a selector, it threw in the middle of the redraw, which left the focus on a removed button
	// and the window deaf to Escape and Tab.
	test('the focus survives a redraw whatever the server is called', async () => {
		const named = (label: string) => ({ ...state([]), servers: [{ ...state([]).servers[0], id: `mcp.config.usrlocal.${label}`, label }] });
		commands.answer = named('my "x" server');
		await window.show();
		const start = container.querySelector<HTMLElement>('[data-nexus-mcp="more"]')!;
		start.focus();
		window.update(named('my "x" server'));
		const focused = container.ownerDocument.activeElement;
		assert.deepStrictEqual({
			action: focused?.getAttribute('data-nexus-mcp'),
			server: focused?.getAttribute('data-nexus-server'),
		}, { action: 'more', server: 'mcp.config.usrlocal.my "x" server' });
	});

	// The list is emptied and filled on every push, which puts it back at the top: a click on Install
	// halfway down threw the reader to the first card.
	test('a redraw keeps the list where it was scrolled to, and a new tab starts at the top', async () => {
		const many = Array.from({ length: 12 }, (_, index) => entry(`server${index}`));
		commands.answer = state([], many);
		await window.show();
		tab('catalogue').click();
		const list = container.querySelector<HTMLElement>('.nexus-mcp-list')!;
		list.style.height = '120px';
		list.style.overflowY = 'auto';
		list.scrollTop = 300;
		const before = list.scrollTop;
		window.update(state([], many.map((one, index) => index === 7 ? { ...one, state: 'installing' } : one)));
		const kept = list.scrollTop;
		tab('servers').click();
		assert.deepStrictEqual({ scrolled: before > 0, kept: kept === before, afterTab: list.scrollTop }, { scrolled: true, kept: true, afterTab: 0 });
	});

	test('a server card carries its logo, filled from the marks it names', async () => {
		commands.answer = state([]);
		await window.show();
		const mark = container.querySelector('[data-nexus-server-card] .nexus-mcp-server-mark path');
		assert.strictEqual(mark?.getAttribute('fill'), 'currentColor');
	});

	// The card offers a switch and the dots; restart, output, the file and removing it are under them.
	test('what is not worth a button is under the dots, Remove among it', async () => {
		commands.answer = state([]);
		await window.show();
		container.querySelector<HTMLElement>('[data-nexus-server-card] [data-nexus-mcp="more"]')!.click();
		const offered = menus[0].map(one => one.id);
		await menus[0].find(one => one.id === 'remove')!.run();
		// The menu disposes them as it closes; this one never opened.
		menus[0].forEach(one => (one as IAction & IDisposable).dispose());
		assert.deepStrictEqual({ offered, sent: commands.sent }, {
			offered: ['restart', 'output', 'configure', 'remove'],
			sent: [{ id: 'nexusAi.mcpWindow.remove', args: ['fs'] }],
		});
	});

	// A Start that did nothing anyone needed is gone: one that has run before is Ready, and starts
	// when it is used. A button appears only where there is something to do.
	test('a server says where it stands in words, and offers a button only when there is something to do', async () => {
		const server = (over: Partial<ReturnType<typeof state>['servers'][number]>) => ({ ...state([]).servers[0], ...over });
		commands.answer = {
			...state([]),
			servers: [
				server({ id: 'a', state: 'running', toolsAreLive: true }),
				server({ id: 'b', state: 'running', toolsAreLive: false }),
				server({ id: 'c', state: 'stopped', toolsAreLive: false, tools: [tool('x', true)] }),
				server({ id: 'd', state: 'stopped', toolsAreLive: false, tools: [] }),
				server({ id: 'e', state: 'error', error: 'refused' }),
				server({ id: 'f', state: 'running', enabled: false }),
			],
		};
		await window.show();
		const cards = [...container.querySelectorAll<HTMLElement>('[data-nexus-server-card]')].map(one => ({
			said: one.querySelector('.nexus-mcp-state')?.textContent,
			button: one.querySelector('.nexus-mcp-action.is-primary')?.textContent ?? '',
			on: one.querySelector('.nexus-mcp-server-switch')?.getAttribute('aria-checked'),
		}));
		container.querySelector<HTMLElement>('[data-nexus-server-card="f"] .nexus-mcp-server-switch')!.click();
		assert.deepStrictEqual({ cards, sent: commands.sent }, {
			cards: [
				{ said: 'Connected', button: '', on: 'true' },
				{ said: 'Connecting…', button: '', on: 'true' },
				{ said: 'Ready', button: '', on: 'true' },
				{ said: 'Not connected', button: 'Connect', on: 'true' },
				{ said: 'Can\'t connect', button: 'Try Again', on: 'true' },
				{ said: 'Off', button: '', on: 'false' },
			],
			sent: [{ id: 'nexusAi.mcpWindow.toggleServer', args: ['f'] }],
		});
	});

	test('an added server that never connected offers Connect right in the catalogue', async () => {
		commands.answer = state([], [entry('linear', { state: 'added', serverId: 'mcp.config.usrlocal.linear', serverState: 'unconnected' })]);
		await window.show();
		tab('catalogue').click();
		const said = card('linear').querySelector('.nexus-mcp-entry-state')?.textContent;
		card('linear').querySelector<HTMLElement>('.nexus-library-primary[data-nexus-mcp="start"]')!.click();
		assert.deepStrictEqual({ said, sent: commands.sent }, {
			said: 'Not connected',
			sent: [{ id: 'nexusAi.mcpWindow.start', args: ['mcp.config.usrlocal.linear'] }],
		});
	});
});
