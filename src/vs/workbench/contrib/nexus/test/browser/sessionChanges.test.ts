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
import { INexusSessionState, INexusSessionTurn, NexusSessionChanges } from '../../browser/sessionChanges.js';

function turn(over: Partial<INexusSessionTurn> = {}): INexusSessionTurn {
	return {
		turn: 't1',
		title: 'rename the checkout helper',
		takenAt: new Date(2026, 0, 1, 9, 5).getTime(),
		state: 'open',
		said: '2 files',
		added: '+12',
		removed: '-3',
		why: '',
		files: [
			{ path: 'src/checkout.ts', added: 8, removed: 3 },
			{ path: 'src/total.ts', added: 4, removed: 0, created: true },
		],
		canReview: true,
		canUndo: true,
		canRedo: false,
		...over,
	};
}

function state(over: Partial<INexusSessionState> = {}): INexusSessionState {
	return {
		title: 'Changes in This Conversation',
		said: '2 files',
		added: '+12',
		removed: '-3',
		turns: [turn(), turn({ turn: 't2', title: 'and now the totals', state: 'undone', canReview: false, canUndo: false, canRedo: true })],
		canReview: true,
		canUndo: true,
		...over,
	};
}

class RecordingCommands implements ICommandService {

	declare readonly _serviceBrand: undefined;
	readonly onWillExecuteCommand = Event.None;
	readonly onDidExecuteCommand = Event.None;
	readonly calls: { id: string; args: unknown[] }[] = [];
	answer: INexusSessionState | undefined;

	async executeCommand<T>(id: string, ...args: unknown[]): Promise<T | undefined> {
		this.calls.push({ id, args });
		return (id === 'nexusAi.session.opened' ? this.answer : undefined) as T | undefined;
	}

	idsFor(prefix: string): string[] {
		return this.calls.filter(one => one.id.startsWith(prefix)).map(one => one.id);
	}
}

suite('Nexus - the window that lists what a conversation changed', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	let container: HTMLElement;
	let commands: RecordingCommands;
	let window: NexusSessionChanges;

	setup(() => {
		container = mainWindow.document.createElement('div');
		mainWindow.document.body.appendChild(container);
		commands = new RecordingCommands();
		commands.answer = state();
		const services = store.add(new TestInstantiationService());
		services.stub(ILayoutService, { activeContainer: container } as ILayoutService);
		services.stub(ICommandService, commands);
		window = store.add(services.createInstance(NexusSessionChanges));
	});

	teardown(() => {
		window.hide();
		container.remove();
	});

	function rows(): HTMLElement[] {
		return [...container.querySelectorAll<HTMLElement>('.nexus-session-turn')];
	}

	test('opening asks the extension what happened, and draws a row per question', async () => {
		await window.show();

		assert.deepStrictEqual({
			dimmed: !!container.querySelector('.nexus-session-block'),
			asked: commands.idsFor('nexusAi.session'),
			// Newest first: what somebody came here to undo is nearly always the last thing asked.
			titles: rows().map(row => row.querySelector('.nexus-session-asked')?.textContent),
			files: rows()[1].querySelectorAll('.nexus-session-file').length,
			summary: container.querySelector('.nexus-session-summary')?.textContent,
		}, {
			dimmed: true,
			asked: ['nexusAi.session.opened'],
			titles: ['and now the totals', 'rename the checkout helper'],
			files: 2,
			summary: '2 files +12 -3',
		});
	});

	test('a window is a dialog with the focus in it, and Escape gives the focus back', async () => {
		const before = mainWindow.document.createElement('button');
		container.appendChild(before);
		before.focus();

		await window.show();
		const box = container.querySelector<HTMLElement>('.nexus-session');

		assert.deepStrictEqual({
			role: box?.getAttribute('role'),
			modal: box?.getAttribute('aria-modal'),
			focused: mainWindow.document.activeElement === box,
		}, { role: 'dialog', modal: 'true', focused: true });

		window.hide();
		assert.strictEqual(mainWindow.document.activeElement, before);
		before.remove();
	});

	test('each row offers only what it can do, and says so with a button that names the turn', async () => {
		await window.show();
		const [undone, open] = rows();

		assert.deepStrictEqual({
			open: [...open.querySelectorAll('button')].map(one => one.textContent),
			undone: [...undone.querySelectorAll('button')].map(one => one.textContent),
			named: open.querySelector('button')?.getAttribute('data-nexus-turn'),
		}, {
			open: ['Review', 'Put Back'],
			undone: ['Redo'],
			named: 't1',
		});
	});

	test('a button is answered by a command naming its turn, and cannot be pressed twice', async () => {
		await window.show();
		const put = rows()[1].querySelector<HTMLButtonElement>('[data-nexus-command="nexusAi.session.undoTurn"]');
		put?.click();

		assert.deepStrictEqual({
			asked: commands.calls.filter(one => one.id === 'nexusAi.session.undoTurn').map(one => one.args),
			off: put?.hasAttribute('disabled'),
		}, {
			asked: [['t1']],
			off: true,
		});
	});

	test('a conversation that has changed nothing says so, rather than drawing an empty list', async () => {
		commands.answer = state({ turns: [], said: '', canReview: false, canUndo: false, empty: 'Nothing has been changed in this conversation.' });
		await window.show();

		assert.deepStrictEqual({
			rows: rows().length,
			said: container.querySelector('.nexus-session-empty')?.textContent,
			// The foot's own buttons go with it: offering to review nothing is offering nothing.
			off: [...container.querySelectorAll<HTMLElement>('.nexus-session-foot button')].map(one => one.hasAttribute('disabled')),
		}, {
			rows: 0,
			said: 'Nothing has been changed in this conversation.',
			off: [true, true],
		});
	});

	test('closing tells the extension, so it stops pushing at a window that is not there', async () => {
		await window.show();
		window.hide();

		assert.deepStrictEqual(commands.idsFor('nexusAi.session'), ['nexusAi.session.opened', 'nexusAi.session.closed']);
	});
});
