/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { mainWindow } from '../../../../../base/browser/window.js';
import { timeout } from '../../../../../base/common/async.js';
import { Event } from '../../../../../base/common/event.js';
import { nexusMotion } from '../../../../../base/common/nexusMotion.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { TestInstantiationService } from '../../../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { ILayoutService } from '../../../../../platform/layout/browser/layoutService.js';
import { elapsedLabel, INexusTaskRow, INexusTasksState, NEXUS_TASK_STATES, NexusTasks } from '../../browser/tasksWindow.js';

/** The clock the rows are stamped against: the window works elapsed time out from `Date.now()`. */
const NOW = Date.now();

function row(over: Partial<INexusTaskRow> = {}): INexusTaskRow {
	return {
		id: 't1',
		title: 'Add retries to the fetch helper',
		model: 'qwen2.5-coder:7b',
		state: 'running',
		word: 'Running',
		label: 'Editing src/net.ts',
		because: '',
		files: '2 files',
		added: '+12',
		removed: '-3',
		branch: 'nexus/add-retries-3f2a',
		startedAt: NOW - 3 * 60_000,
		endedAt: 0,
		spoken: 'Add retries to the fetch helper. Running, editing src/net.ts. 2 files changed, 12 lines added, 3 lines removed. Running for 3 minutes.',
		current: false,
		canOpen: true,
		canStop: true,
		canAnswer: false,
		canReview: false,
		canApply: false,
		canKeep: false,
		canDiscard: false,
		canOpenWindow: false,
		canContinue: false,
		canForget: false,
		...over,
	};
}

/** A task waiting on an answer. */
function asking(over: Partial<INexusTaskRow> = {}): INexusTaskRow {
	return row({
		id: 't2',
		title: 'Fix the flaky test',
		state: 'needs-you',
		word: 'Needs you',
		label: 'Wants to run: npm test',
		because: 'To see whether the fix holds.',
		startedAt: NOW - 60_000,
		spoken: 'Fix the flaky test. Needs you: wants to run npm test. Running for 1 minute.',
		canAnswer: true,
		...over,
	});
}

/** A task that finished with changes. */
function finished(over: Partial<INexusTaskRow> = {}): INexusTaskRow {
	return row({
		id: 't3',
		title: 'Rename the checkout helper',
		state: 'done',
		word: 'Finished',
		label: '2 files changed',
		startedAt: NOW - 10 * 60_000,
		endedAt: NOW - 6 * 60_000,
		spoken: 'Rename the checkout helper. Finished. 2 files changed, 12 lines added, 3 lines removed. Took 4 minutes.',
		canStop: false,
		canReview: true,
		canApply: true,
		canKeep: true,
		canDiscard: true,
		canOpenWindow: true,
		...over,
	});
}

function state(over: Partial<INexusTasksState> = {}): INexusTasksState {
	return {
		tasks: [finished(), row(), asking()],
		summary: '1 running · 1 needs you · 1 finished',
		footer: '2 of 3 running.',
		empty: 'No background task yet.',
		model: 'qwen2.5-coder:7b',
		newTaskNote: 'Runs with qwen2.5-coder:7b, the model chosen in the panel, in a fresh worktree of this repository.',
		...over,
	};
}

class RecordingCommands implements ICommandService {

	declare readonly _serviceBrand: undefined;
	readonly onWillExecuteCommand = Event.None;
	readonly onDidExecuteCommand = Event.None;
	readonly calls: { id: string; args: unknown[] }[] = [];
	answer: INexusTasksState | undefined;
	/** What `nexusAi.tasks.start` answers: nothing for a task started, a sentence for a refusal. */
	startAnswer = '';

	async executeCommand<T>(id: string, ...args: unknown[]): Promise<T | undefined> {
		this.calls.push({ id, args });
		if (id === 'nexusAi.tasks.opened') {
			return this.answer as T | undefined;
		}
		if (id === 'nexusAi.tasks.start') {
			return this.startAnswer as T | undefined;
		}
		return undefined;
	}

	idsFor(prefix: string): string[] {
		return this.calls.filter(one => one.id.startsWith(prefix)).map(one => one.id);
	}

	argsFor(id: string): unknown[][] {
		return this.calls.filter(one => one.id === id).map(one => one.args);
	}
}

suite('Nexus - the window that lists the tasks running on their own', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	let container: HTMLElement;
	let commands: RecordingCommands;
	let window: NexusTasks;

	setup(() => {
		container = mainWindow.document.createElement('div');
		mainWindow.document.body.appendChild(container);
		commands = new RecordingCommands();
		commands.answer = state();
		const services = store.add(new TestInstantiationService());
		services.stub(ILayoutService, { activeContainer: container } as ILayoutService);
		services.stub(ICommandService, commands);
		window = store.add(services.createInstance(NexusTasks));
	});

	teardown(() => {
		window.hide();
		container.remove();
	});

	function rows(): HTMLElement[] {
		return [...container.querySelectorAll<HTMLElement>('.nexus-tasks-row:not(.is-leaving)')];
	}

	function rowFor(id: string): HTMLElement {
		const found = container.querySelector<HTMLElement>(`.nexus-tasks-row[data-nexus-task="${id}"]`);
		assert.ok(found, `no row for ${id}`);
		return found;
	}

	function buttonFor(id: string, action: string): HTMLButtonElement {
		const found = rowFor(id).querySelector<HTMLButtonElement>(`.nexus-tasks-actions [data-nexus-action="${action}"]`);
		assert.ok(found, `no ${action} on ${id}`);
		return found;
	}

	function labelsOf(id: string): string[] {
		return [...rowFor(id).querySelectorAll<HTMLElement>('.nexus-tasks-actions button')].map(one => one.textContent ?? '');
	}

	function input(): HTMLInputElement {
		const found = container.querySelector<HTMLInputElement>('.nexus-tasks-new-input');
		assert.ok(found, 'no input');
		return found;
	}

	function announcer(): string {
		return container.querySelector('.nexus-tasks-announcer')?.textContent ?? '';
	}

	function pressEnter(on: HTMLElement): void {
		on.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true, cancelable: true }));
	}

	test('opening asks the extension what is running, and draws a row per task with its state on the row and the mark', async () => {
		await window.show();

		assert.deepStrictEqual({
			dimmed: !!container.querySelector('.nexus-tasks-block'),
			asked: commands.idsFor('nexusAi.tasks'),
			// Newest first: the task somebody came here about is nearly always the last one started.
			titles: rows().map(one => one.querySelector('.nexus-tasks-title')?.textContent),
			states: rows().map(one => [...one.classList].filter(name => NEXUS_TASK_STATES.includes(name.slice(3))).join(' ')),
			marks: rows().map(one => one.querySelector('.nexus-tasks-mark')?.className),
			summary: container.querySelector('.nexus-tasks-summary')?.textContent,
			footer: container.querySelector('.nexus-tasks-footer')?.textContent,
			note: container.querySelector('.nexus-tasks-new-note')?.textContent,
			// The elapsed time is worked out here from the two stamps, not sent: a live row from now,
			// a finished one from when it ended.
			elapsed: rows().map(one => one.querySelector('.nexus-tasks-elapsed')?.textContent),
		}, {
			dimmed: true,
			asked: ['nexusAi.tasks.opened'],
			titles: ['Fix the flaky test', 'Add retries to the fetch helper', 'Rename the checkout helper'],
			states: ['is-needs-you', 'is-running', 'is-done'],
			marks: ['nexus-tasks-mark is-needs-you', 'nexus-tasks-mark is-running', 'nexus-tasks-mark is-done codicon codicon-check'],
			summary: '1 running · 1 needs you · 1 finished',
			footer: '2 of 3 running.',
			note: 'Runs with qwen2.5-coder:7b, the model chosen in the panel, in a fresh worktree of this repository.',
			elapsed: ['1 min', '3 min', '4 min'],
		});
	});

	test('a row is a button that reads as one sentence, and says why a task is asking', async () => {
		await window.show();
		const main = rowFor('t2').querySelector<HTMLElement>('.nexus-tasks-main');

		assert.deepStrictEqual({
			role: rowFor('t2').getAttribute('role'),
			spoken: main?.getAttribute('aria-label'),
			title: main?.getAttribute('title'),
			because: rowFor('t2').querySelector('.nexus-tasks-because')?.textContent,
			// Not on a row that is not asking anything.
			quiet: rowFor('t1').querySelector('.nexus-tasks-because')?.textContent,
			hiddenMark: rowFor('t1').querySelector('.nexus-tasks-mark')?.getAttribute('aria-hidden'),
		}, {
			role: 'listitem',
			spoken: 'Fix the flaky test. Needs you: wants to run npm test. Running for 1 minute.',
			title: 'Wants to run: npm test',
			because: 'To see whether the fix holds.',
			quiet: '',
			hiddenMark: 'true',
		});
	});

	test('each state offers its own buttons, and only the ones the extension allows', async () => {
		commands.answer = state({
			tasks: [
				row(),
				asking(),
				finished(),
				finished({ id: 't4', state: 'applied', word: 'Applied' }),
				finished({ id: 't5', state: 'interrupted', word: 'Interrupted', canContinue: true }),
				finished({ id: 't6', state: 'kept', word: 'Kept', canReview: false, canApply: false, canKeep: false, canOpenWindow: false, canForget: true }),
				finished({ id: 't7', state: 'lost', word: 'Gone', canReview: false, canApply: false, canDiscard: false, canOpenWindow: false, canForget: true }),
				finished({ id: 't8', state: 'failed', word: 'Failed', canApply: false }),
			],
		});
		await window.show();

		assert.deepStrictEqual({
			running: labelsOf('t1'),
			asking: labelsOf('t2'),
			done: labelsOf('t3'),
			applied: labelsOf('t4'),
			interrupted: labelsOf('t5'),
			kept: labelsOf('t6'),
			lost: labelsOf('t7'),
			failed: labelsOf('t8'),
			primary: ['t2', 't3', 't4', 't5'].map(id => [...rowFor(id).querySelectorAll('.is-primary')].map(one => one.textContent)),
		}, {
			running: ['Stop'],
			asking: ['Allow', 'Always Allow', 'Deny'],
			done: ['Review', 'Apply to Workspace', 'Keep the Branch', 'Discard', 'Open in a New Window'],
			applied: ['Review', 'Apply to Workspace', 'Keep the Branch', 'Discard', 'Open in a New Window'],
			interrupted: ['Continue', 'Review', 'Apply to Workspace', 'Keep the Branch', 'Discard', 'Open in a New Window'],
			kept: ['Delete Branch', 'Forget'],
			lost: ['Keep the Branch', 'Forget'],
			failed: ['Review', 'Keep the Branch', 'Discard', 'Open in a New Window'],
			// Apply is the one thing to press until it has been pressed; on an interrupted task it is Continue.
			primary: [['Allow'], ['Apply to Workspace'], [], ['Continue']],
		});
	});

	test('a button is answered by a command naming its task, and cannot be pressed twice', async () => {
		await window.show();
		const deny = buttonFor('t2', 'deny');
		deny.click();
		deny.click();

		assert.deepStrictEqual({
			asked: commands.argsFor('nexusAi.tasks.deny'),
			off: deny.hasAttribute('disabled'),
		}, {
			asked: [['t2']],
			off: true,
		});
	});

	test('a click on the glyph inside a mark counts as a click on the row', async () => {
		await window.show();
		rowFor('t3').querySelector<HTMLElement>('.nexus-tasks-mark')?.click();

		assert.deepStrictEqual(commands.argsFor('nexusAi.tasks.open'), [['t3']]);
	});

	test('the row itself opens its conversation, which is what Enter on it does', async () => {
		await window.show();
		const main = rowFor('t1').querySelector<HTMLButtonElement>('.nexus-tasks-main');
		main?.click();

		assert.deepStrictEqual({
			asked: commands.argsFor('nexusAi.tasks.open'),
			// The row is not a one-shot button: opening a conversation twice opens it once.
			off: main?.hasAttribute('disabled'),
		}, {
			asked: [['t1']],
			off: false,
		});
	});

	test('a sentence in the field and Enter starts a task, and the field is cleared for the next', async () => {
		await window.show();
		const field = input();
		field.value = '  Fix the flaky test  ';
		pressEnter(field);
		await timeout(0);

		assert.deepStrictEqual({
			asked: commands.argsFor('nexusAi.tasks.start'),
			text: field.value,
			note: container.querySelector('.nexus-tasks-note')?.textContent,
			enabled: !field.disabled,
			focused: mainWindow.document.activeElement === field,
		}, {
			asked: [['Fix the flaky test']],
			text: '',
			note: '',
			enabled: true,
			focused: true,
		});
	});

	test('a refusal is drawn under the field with the text kept, and goes the moment the text is edited', async () => {
		commands.startAnswer = 'This folder is not a git repository, so a worktree cannot be made for it.';
		await window.show();
		const field = input();
		field.value = 'Fix the flaky test';
		container.querySelector<HTMLElement>('.nexus-tasks-new-go')?.click();
		await timeout(0);
		const refused = {
			text: field.value,
			note: container.querySelector('.nexus-tasks-note')?.textContent,
			enabled: !field.disabled,
		};

		field.dispatchEvent(new InputEvent('input', { bubbles: true }));

		assert.deepStrictEqual({
			refused,
			after: container.querySelector('.nexus-tasks-note')?.textContent,
		}, {
			refused: {
				text: 'Fix the flaky test',
				note: 'This folder is not a git repository, so a worktree cannot be made for it.',
				enabled: true,
			},
			after: '',
		});
	});

	test('an empty field asks for nothing', async () => {
		await window.show();
		const field = input();
		field.value = '   ';
		pressEnter(field);
		await timeout(0);

		assert.deepStrictEqual(commands.argsFor('nexusAi.tasks.start'), []);
	});

	test('a push that changes a label leaves the reader on the button they were on', async () => {
		await window.show();
		const stop = buttonFor('t1', 'stop');
		stop.focus();

		window.update(state({ tasks: [finished(), row({ label: 'Running npm test' }), asking()] }));

		assert.deepStrictEqual({
			focused: mainWindow.document.activeElement === stop,
			label: rowFor('t1').querySelector('.nexus-tasks-label')?.textContent,
			// The same element, not a rebuilt one.
			same: buttonFor('t1', 'stop') === stop,
		}, {
			focused: true,
			label: 'Running npm test',
			same: true,
		});
	});

	test('a change of state rebuilds the buttons and puts the focus on the same one by name', async () => {
		await window.show();
		const review = buttonFor('t3', 'review');
		review.focus();

		window.update(state({ tasks: [finished({ state: 'applied', word: 'Applied', label: 'Applied to the workspace at 14:12' }), row(), asking()] }));
		const active = mainWindow.document.activeElement;

		assert.deepStrictEqual({
			rebuilt: !review.isConnected,
			action: active?.getAttribute('data-nexus-action'),
			task: active?.getAttribute('data-nexus-task'),
			state: rowFor('t3').classList.contains('is-applied') && !rowFor('t3').classList.contains('is-done'),
			mark: rowFor('t3').querySelector('.nexus-tasks-mark')?.className,
			changed: rowFor('t3').classList.contains('is-changed'),
		}, {
			rebuilt: true,
			action: 'review',
			task: 't3',
			state: true,
			mark: 'nexus-tasks-mark is-applied codicon codicon-check',
			changed: true,
		});
	});

	test('a pressed button that took the focus with it is found again on the next push', async () => {
		await window.show();
		const allow = buttonFor('t2', 'allow');
		allow.focus();
		allow.click();
		// A disabled button cannot hold the focus, so the browser drops it - to the body, outside
		// the window, from where Escape no longer closes it.
		mainWindow.document.body.focus();

		window.update(state({ tasks: [finished(), row(), asking({ state: 'running', word: 'Running', label: 'Running npm test', canAnswer: false })] }));

		assert.deepStrictEqual({
			action: mainWindow.document.activeElement?.getAttribute('data-nexus-action'),
			task: mainWindow.document.activeElement?.getAttribute('data-nexus-task'),
		}, {
			// Allow is gone with the question; the row it was on is the next best place.
			action: 'open',
			task: 't2',
		});
	});

	test('a task that is gone from the next push collapses, and is removed a moment later', async () => {
		await window.show();
		window.update(state({ tasks: [finished(), asking()] }));
		const leaving = container.querySelector<HTMLElement>('.nexus-tasks-row[data-nexus-task="t1"]');
		const marked = leaving?.classList.contains('is-leaving');

		// It collapses as an accordion closes, and is taken away once that is over.
		await timeout(nexusMotion.durationMs.accordion + 100);

		assert.deepStrictEqual({
			marked,
			gone: !leaving?.isConnected,
			left: rows().map(one => one.getAttribute('data-nexus-task')),
		}, {
			marked: true,
			gone: true,
			left: ['t2', 't3'],
		});
	});

	test('a new task arrives in its place, newest first, without the others being rebuilt', async () => {
		await window.show();
		const kept = rowFor('t2');

		window.update(state({ tasks: [finished(), row(), asking(), row({ id: 't9', title: 'Write the changelog', state: 'queued', word: 'Queued', startedAt: NOW })] }));
		const arrived = {
			order: rows().map(one => one.getAttribute('data-nexus-task')),
			same: rowFor('t2') === kept,
			arriving: rowFor('t9').classList.contains('is-arriving'),
			delay: rowFor('t9').style.animationDelay,
		};
		// The arrival class is dropped by a timer whether or not an animation ran, so a reader
		// with motion off does not keep a row that is forever arriving.
		await timeout(650);

		assert.deepStrictEqual({
			arrived,
			settled: container.querySelectorAll('.is-arriving').length,
		}, {
			arrived: { order: ['t9', 't2', 't1', 't3'], same: true, arriving: true, delay: '0ms' },
			settled: 0,
		});
	});

	test('a screen reader hears a change of state, and not a label that changed', async () => {
		commands.answer = state({ tasks: [row()] });
		await window.show();

		window.update(state({ tasks: [row({ label: 'Running npm test' })] }));
		await timeout(80);
		const afterLabel = announcer();

		window.update(state({ tasks: [row({ state: 'done', word: 'Finished', label: '2 files changed', endedAt: NOW, spoken: 'Add retries to the fetch helper. Finished.' })] }));
		await timeout(80);

		assert.deepStrictEqual({ afterLabel, afterState: announcer() }, {
			afterLabel: '',
			afterState: 'Add retries to the fetch helper. Finished.',
		});
	});

	test('starting is said once, whatever the task waited on first, and not again after an answer', async () => {
		const queued = row({ id: 't9', state: 'queued', word: 'Queued', label: 'Waiting for a slot', spoken: 'Write the changelog. Queued.' });
		commands.answer = state({ tasks: [queued] });
		await window.show();

		window.update(state({ tasks: [row({ ...queued, state: 'waiting', word: 'Waiting', spoken: 'Write the changelog. Waiting.' })] }));
		await timeout(80);
		const afterWaiting = announcer();
		window.update(state({ tasks: [row({ ...queued, state: 'setting-up', word: 'Setting up', spoken: 'Write the changelog. Setting up.' })] }));
		await timeout(80);
		const afterSetup = announcer();
		window.update(state({ tasks: [row({ ...queued, state: 'running', word: 'Running', spoken: 'Write the changelog. Running.' })] }));
		await timeout(80);
		const afterRunning = announcer();
		window.update(state({ tasks: [row({ ...queued, state: 'needs-you', word: 'Needs you', spoken: 'Write the changelog. Needs you.', canAnswer: true })] }));
		await timeout(80);
		const afterQuestion = announcer();
		window.update(state({ tasks: [row({ ...queued, state: 'running', word: 'Running', spoken: 'Write the changelog. Running again.' })] }));
		await timeout(80);

		assert.deepStrictEqual({ afterWaiting, afterSetup, afterRunning, afterQuestion, afterAnswer: announcer() }, {
			afterWaiting: '',
			afterSetup: '',
			afterRunning: 'Write the changelog. Running.',
			afterQuestion: 'Write the changelog. Needs you.',
			afterAnswer: 'Write the changelog. Needs you.',
		});
	});

	test('Escape closes it, gives the focus back, and tells the extension', async () => {
		const before = mainWindow.document.createElement('button');
		container.appendChild(before);
		before.focus();

		await window.show();
		const box = container.querySelector<HTMLElement>('.nexus-tasks');
		const opened = {
			role: box?.getAttribute('role'),
			modal: box?.getAttribute('aria-modal'),
			label: box?.getAttribute('aria-label'),
			// The first thing to answer: the Allow of the task that is asking.
			focused: mainWindow.document.activeElement?.getAttribute('data-nexus-action'),
		};

		box?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true, cancelable: true }));

		assert.deepStrictEqual({
			opened,
			closed: !container.querySelector('.nexus-tasks-block'),
			focusBack: mainWindow.document.activeElement === before,
			asked: commands.idsFor('nexusAi.tasks'),
		}, {
			opened: { role: 'dialog', modal: 'true', label: 'Background Tasks', focused: 'allow' },
			closed: true,
			focusBack: true,
			asked: ['nexusAi.tasks.opened', 'nexusAi.tasks.closed'],
		});
		before.remove();
	});

	test('with nothing running it says so, rather than drawing an empty list', async () => {
		commands.answer = state({ tasks: [], summary: '', footer: 'Nothing is running.' });
		await window.show();

		assert.deepStrictEqual({
			rows: rows().length,
			said: container.querySelector('.nexus-tasks-empty')?.textContent,
			focused: mainWindow.document.activeElement === input(),
		}, {
			rows: 0,
			said: 'No background task yet.',
			focused: true,
		});
	});

	test('the row whose conversation is in the panel is marked as the one', async () => {
		commands.answer = state({ tasks: [finished(), row({ current: true }), asking()] });
		await window.show();

		assert.deepStrictEqual(rows().map(one => one.classList.contains('is-current')), [false, true, false]);
	});

	test('every one of the twelve states is drawn as a class on the row and on the mark', async () => {
		commands.answer = state({ tasks: NEXUS_TASK_STATES.map((name, index) => row({ id: `s${index}`, state: name, startedAt: NOW - index })) });
		await window.show();

		assert.deepStrictEqual({
			count: NEXUS_TASK_STATES.length,
			rows: NEXUS_TASK_STATES.map(name => container.querySelectorAll(`.nexus-tasks-row.is-${name}`).length),
			marks: NEXUS_TASK_STATES.map(name => container.querySelectorAll(`.nexus-tasks-row.is-${name} > .nexus-tasks-main > .nexus-tasks-mark.is-${name}`).length),
		}, {
			count: 12,
			rows: NEXUS_TASK_STATES.map(() => 1),
			marks: NEXUS_TASK_STATES.map(() => 1),
		});
	});

	test('elapsed time is written the way the extension writes it', () => {
		assert.deepStrictEqual(
			[12_000, 4 * 60_000, 72 * 60_000, 60 * 60_000, 0, -5].map(elapsedLabel),
			['12 s', '4 min', '1 h 12 min', '1 h', '0 s', '0 s']);
	});
});
