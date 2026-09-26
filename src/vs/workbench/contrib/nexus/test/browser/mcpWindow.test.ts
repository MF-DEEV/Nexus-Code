/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { mainWindow } from '../../../../../base/browser/window.js';
import { Event } from '../../../../../base/common/event.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { TestInstantiationService } from '../../../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { ILayoutService } from '../../../../../platform/layout/browser/layoutService.js';
import { INexusMcpWindowState, INexusMcpWindowTool, NexusMcpWindow } from '../../browser/mcpWindow.js';

class AnsweringCommands implements ICommandService {

	declare readonly _serviceBrand: undefined;
	readonly onWillExecuteCommand = Event.None;
	readonly onDidExecuteCommand = Event.None;
	answer: INexusMcpWindowState | undefined;

	async executeCommand<T>(id: string): Promise<T | undefined> {
		return (id === 'nexusAi.mcpWindow.opened' ? this.answer : undefined) as T | undefined;
	}
}

function tool(name: string, enabled: boolean): INexusMcpWindowTool {
	return { name, title: name, description: `What ${name} does.`, readOnly: false, destructive: false, enabled, always: false, deferred: false };
}

function state(tools: INexusMcpWindowTool[]): INexusMcpWindowState {
	return {
		servers: [{
			id: 'fs', collectionId: 'c', label: 'Files', state: 'running', error: '', origin: '', enabled: true,
			toolsAreLive: true, tools, builtin: false, note: '', needs: '', needsAction: '',
		}],
		tokens: 0, budget: 0, deferred: 0, note: '', off: '',
	};
}

suite('Nexus - the MCP window', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	let container: HTMLElement;
	let commands: AnsweringCommands;
	let window: NexusMcpWindow;

	setup(() => {
		container = mainWindow.document.createElement('div');
		mainWindow.document.body.appendChild(container);
		commands = new AnsweringCommands();
		const services = store.add(new TestInstantiationService());
		services.stub(ILayoutService, { activeContainer: container } as ILayoutService);
		services.stub(ICommandService, commands);
		window = store.add(services.createInstance(NexusMcpWindow));
	});

	teardown(() => {
		window.hide();
		container.remove();
	});

	function switches(): HTMLElement[] {
		return [...container.querySelectorAll<HTMLElement>('[role="switch"]')];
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
});
