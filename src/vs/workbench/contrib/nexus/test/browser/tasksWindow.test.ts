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
import { IContextMenuService } from '../../../../../platform/contextview/browser/contextView.js';
import { IContextMenuDelegate } from '../../../../../base/browser/contextmenu.js';
import { ILayoutService } from '../../../../../platform/layout/browser/layoutService.js';
import { INexusTaskDetail, INexusTaskTurn } from '../../browser/tasksDetail.js';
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
		canAllowAlways: false,
		progress: 0.28,
		step: 'Step 7 of 25',
		agent: '',
		agentIcon: '',
		routine: '',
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
		canAllowAlways: true,
		progress: -1,
		step: '',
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
		progress: -1,
		step: '',
		...over,
	});
}

function state(over: Partial<INexusTasksState> = {}): INexusTasksState {
	return {
		selected: 't2',
		tasks: [finished(), row(), asking()],
		summary: '1 running · 1 needs you · 1 finished',
		footer: '2 of 3 running.',
		empty: 'No background task yet.',
		model: 'qwen2.5-coder:7b',
		models: [
			{ id: 'qwen2.5-coder:7b', label: 'qwen2.5-coder:7b', detail: '7B · 4.7 GB', disabled: false, because: '' },
			{ id: 'llama3.2:1b', label: 'llama3.2:1b', detail: '1B', disabled: false, because: '' },
			{ id: 'claude-cli/haiku', label: 'claude-cli/haiku', detail: 'claude-cli', disabled: true, because: 'claude-cli/haiku is a coding agent in its own right and cannot drive a background task yet.' },
		],
		agent: '',
		agents: [
			{ id: 'test-fixer', name: 'Test fixer', description: 'Runs the tests and fixes the code until they pass.', icon: 'beaker', starter: 'Fix the failing tests', readOnly: false, source: 'built-in' },
			{ id: 'reviewer', name: 'Reviewer', description: 'Reads the code and reports problems. Changes nothing.', icon: 'eye', starter: 'Review the code for bugs', readOnly: true, source: 'built-in' },
		],
		agentsNote: '',
		when: 'now',
		whens: [
			{ id: 'now', label: 'Now, once', detail: '', disabled: false, because: '' },
			{ id: 'weekdays-9', label: 'Every weekday at 09:00', detail: 'routine', disabled: false, because: '' },
			{ id: 'commit', label: 'After every commit', detail: 'routine', disabled: false, because: '' },
		],
		routines: [],
		newTaskNote: 'Runs with qwen2.5-coder:7b, the model chosen in the panel, in a fresh worktree of this repository.',
		...over,
	};
}

function turn(over: Partial<INexusTaskTurn> = {}): INexusTaskTurn {
	return {
		id: 'q1',
		asked: 'Add retries to the fetch helper',
		text: 'Adding',
		done: false,
		error: '',
		steps: [
			{ key: 'q1:0', kind: 'tool', label: 'Read src/net.ts', detail: 'export function fetchJson() {}', ms: 40, state: 'done' },
			{ key: 'q1:1', kind: 'tool', label: 'Edit src/net.ts', detail: '', ms: 0, state: 'running' },
		],
		tests: '',
		testsTone: '',
		usage: '',
		...over,
	};
}

function detail(over: Partial<INexusTaskDetail> = {}): INexusTaskDetail {
	return {
		id: 't1',
		rev: 1,
		turns: [turn()],
		earlier: '',
		files: [
			{ path: 'src/net.ts', kind: 'M', added: '+12', removed: '-3' },
			{ path: 'src/retry.ts', kind: 'A', added: '+30', removed: '' },
		],
		filesTitle: '2 files changed',
		usage: '1.2k↑ 300↓ · qwen2.5-coder:7b',
		asking: '',
		error: '',
		worktree: '~/.nexus/worktrees/add-retries',
		base: 'Started from your last commit at 14:12',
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
	let menus: IContextMenuDelegate[];

	setup(() => {
		container = mainWindow.document.createElement('div');
		mainWindow.document.body.appendChild(container);
		commands = new RecordingCommands();
		commands.answer = state();
		const services = store.add(new TestInstantiationService());
		services.stub(ILayoutService, { activeContainer: container } as ILayoutService);
		services.stub(ICommandService, commands);
		menus = [];
		services.stub(IContextMenuService, { showContextMenu: (delegate: IContextMenuDelegate) => { menus.push(delegate); } } as Partial<IContextMenuService>);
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

	function detailButtons(id: string): HTMLButtonElement[] {
		return [...container.querySelectorAll<HTMLButtonElement>(`.nexus-tasks-detail button.nexus-tasks-button[data-nexus-task="${id}"]`)];
	}

	function buttonFor(id: string, action: string): HTMLButtonElement {
		const found = detailButtons(id).find(one => one.getAttribute('data-nexus-action') === action);
		assert.ok(found, `no ${action} on ${id}`);
		return found;
	}

	/** The buttons the detail draws for a task, selected by a push as the extension would. */
	function labelsOf(id: string, from: INexusTasksState): string[] {
		window.update({ ...from, selected: id });
		return detailButtons(id).map(one => one.textContent ?? '');
	}

	function input(): HTMLInputElement {
		const found = container.querySelector<HTMLInputElement>('.nexus-tasks-new-input');
		assert.ok(found, 'no input');
		return found;
	}

	function announcer(): string {
		return container.querySelector('.nexus-tasks-announcer')?.textContent ?? '';
	}

	function key(on: HTMLElement, name: string, keyCode: number): void {
		on.dispatchEvent(new KeyboardEvent('keydown', { key: name, keyCode, bubbles: true, cancelable: true }));
	}

	/** A step's state classes, in a fixed order. */
	function classesOf(element: Element): string {
		return [...element.classList].filter(name => name !== 'nexus-tasks-step').sort().join(' ');
	}

	function pressEnter(on: HTMLElement): void {
		key(on, 'Enter', 13);
	}

	test('opening asks the extension what is running, and draws a card per task with its state on the card and the mark', async () => {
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
			// The bar of the step budget, only on the task that has one.
			progress: rows().map(one => one.classList.contains('has-progress') ? one.querySelector('.nexus-tasks-row-step')?.textContent : ''),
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
			progress: ['', 'Step 7 of 25', ''],
		});
	});

	test('a card is an option that reads as one sentence, and says why a task is asking', async () => {
		await window.show();

		assert.deepStrictEqual({
			list: container.querySelector('.nexus-tasks-list')?.getAttribute('role'),
			role: rowFor('t2').getAttribute('role'),
			spoken: rowFor('t2').getAttribute('aria-label'),
			title: rowFor('t2').getAttribute('title'),
			because: rowFor('t2').querySelector('.nexus-tasks-because')?.textContent,
			// Not on a card that is not asking anything.
			quiet: rowFor('t1').querySelector('.nexus-tasks-because')?.textContent,
			hiddenMark: rowFor('t1').querySelector('.nexus-tasks-mark')?.getAttribute('aria-hidden'),
			// The list is one stop in the Tab ring: the selected card.
			selected: rows().map(one => [one.getAttribute('aria-selected'), one.tabIndex]),
		}, {
			list: 'listbox',
			role: 'option',
			spoken: 'Fix the flaky test. Needs you: wants to run npm test. Running for 1 minute.',
			title: 'Wants to run: npm test',
			because: 'To see whether the fix holds.',
			quiet: '',
			hiddenMark: 'true',
			selected: [['true', 0], ['false', -1], ['false', -1]],
		});
	});

	test('the selected task is drawn beside the list, with its header and the question it is asking', async () => {
		await window.show();
		const page = container.querySelector<HTMLElement>('.nexus-tasks-page');

		assert.deepStrictEqual({
			title: page?.querySelector('.nexus-tasks-detail-title')?.textContent,
			pill: page?.querySelector('.nexus-tasks-pill')?.textContent,
			model: page?.querySelector('.nexus-tasks-chip')?.textContent,
			asking: !page?.querySelector<HTMLElement>('.nexus-tasks-ask')?.hidden,
			what: page?.querySelector('.nexus-tasks-ask-what')?.textContent,
			because: page?.querySelector('.nexus-tasks-ask-because')?.textContent,
			answers: [...(page?.querySelectorAll('.nexus-tasks-ask-buttons button') ?? [])].map(one => one.textContent),
			welcome: container.querySelector<HTMLElement>('.nexus-tasks-hero')?.hidden,
		}, {
			title: 'Fix the flaky test',
			pill: 'Needs you',
			model: 'qwen2.5-coder:7b',
			asking: true,
			// The label stands in until the detail says it in full.
			what: 'Wants to run: npm test',
			because: 'To see whether the fix holds.',
			answers: ['Allow', 'Always Allow', 'Deny'],
			welcome: true,
		});
	});

	test('each state offers its own buttons, and only the ones the extension allows', async () => {
		const all = state({
			tasks: [
				row(),
				asking(),
				asking({ id: 't9', canAllowAlways: false }),
				finished(),
				finished({ id: 't4', state: 'applied', word: 'Applied' }),
				finished({ id: 't5', state: 'interrupted', word: 'Interrupted', canContinue: true }),
				finished({ id: 't6', state: 'kept', word: 'Kept', canReview: false, canApply: false, canKeep: false, canOpenWindow: false, canForget: true }),
				finished({ id: 't7', state: 'lost', word: 'Gone', canReview: false, canApply: false, canDiscard: false, canOpenWindow: false, canForget: true }),
				finished({ id: 't8', state: 'failed', word: 'Failed', canApply: false }),
			],
		});
		commands.answer = all;
		await window.show();
		const primary = (id: string) => {
			window.update({ ...all, selected: id });
			return detailButtons(id).filter(one => one.classList.contains('is-primary')).map(one => one.textContent);
		};

		assert.deepStrictEqual({
			running: labelsOf('t1', all),
			asking: labelsOf('t2', all),
			// "Always" only where the question takes it.
			askingOnce: labelsOf('t9', all),
			done: labelsOf('t3', all),
			applied: labelsOf('t4', all),
			interrupted: labelsOf('t5', all),
			kept: labelsOf('t6', all),
			lost: labelsOf('t7', all),
			failed: labelsOf('t8', all),
			primary: ['t2', 't3', 't4', 't5'].map(primary),
		}, {
			running: ['Stop', 'Open in Panel'],
			asking: ['Allow', 'Always Allow', 'Deny', 'Stop', 'Open in Panel'],
			askingOnce: ['Allow', 'Deny', 'Stop', 'Open in Panel'],
			done: ['Apply to Workspace', 'Review', 'Keep the Branch', 'Open in a New Window', 'Discard', 'Open in Panel'],
			applied: ['Apply to Workspace', 'Review', 'Keep the Branch', 'Open in a New Window', 'Discard', 'Open in Panel'],
			interrupted: ['Continue', 'Apply to Workspace', 'Review', 'Keep the Branch', 'Open in a New Window', 'Discard', 'Open in Panel'],
			kept: ['Delete Branch', 'Forget', 'Open in Panel'],
			lost: ['Keep the Branch', 'Forget', 'Open in Panel'],
			failed: ['Review', 'Keep the Branch', 'Open in a New Window', 'Discard', 'Open in Panel'],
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

	test('a click on a card selects it at once and asks for its detail, and a click on its mark counts as one', async () => {
		await window.show();
		rowFor('t3').querySelector<HTMLElement>('.nexus-tasks-mark')?.click();
		const first = {
			asked: commands.argsFor('nexusAi.tasks.select'),
			selected: rows().map(one => one.getAttribute('aria-selected')),
			title: container.querySelector('.nexus-tasks-detail-title')?.textContent,
			reading: container.querySelector('.nexus-tasks-body')?.classList.contains('is-reading'),
		};
		rowFor('t3').click();

		assert.deepStrictEqual({ first, again: commands.argsFor('nexusAi.tasks.select') }, {
			first: {
				asked: [['t3']],
				selected: ['false', 'false', 'true'],
				title: 'Rename the checkout helper',
				reading: true,
			},
			// Selecting what is selected asks for nothing.
			again: [['t3']],
		});
	});

	test('a selection made here outranks a push that crossed it, until a push agrees', async () => {
		await window.show();
		rowFor('t1').click();
		// Sent before the click reached the extension: it still names the old selection.
		window.update(state({ selected: 't2' }));
		const crossed = rows().find(one => one.getAttribute('aria-selected') === 'true')?.getAttribute('data-nexus-task');
		window.update(state({ selected: 't1' }));
		window.update(state({ selected: 't3' }));

		assert.deepStrictEqual({
			crossed,
			// Once a push agreed, the extension's word is the selection again.
			after: rows().find(one => one.getAttribute('aria-selected') === 'true')?.getAttribute('data-nexus-task'),
		}, {
			crossed: 't1',
			after: 't3',
		});
	});

	test('a pick of a task that is gone in the next push is not held against the pushes after it', async () => {
		await window.show();
		rowFor('t3').click();
		// Forgotten just before the click reached the extension, which turned the pick down.
		window.update(state({ selected: 't2', tasks: [row(), asking()] }));
		window.update(state({ selected: 't1', tasks: [row(), asking()] }));

		assert.strictEqual(rows().find(one => one.getAttribute('aria-selected') === 'true')?.getAttribute('data-nexus-task'), 't1');
	});

	test('the arrows walk the list and Enter goes into the task', async () => {
		await window.show();
		const list = container.querySelector<HTMLElement>('.nexus-tasks-list')!;
		rowFor('t2').focus();
		key(list, 'ArrowDown', 40);
		const down = mainWindow.document.activeElement?.getAttribute('data-nexus-task');
		key(list, 'End', 35);
		const end = mainWindow.document.activeElement?.getAttribute('data-nexus-task');
		key(list, 'Home', 36);
		const home = mainWindow.document.activeElement?.getAttribute('data-nexus-task');
		pressEnter(list);

		assert.deepStrictEqual({
			down,
			end,
			home,
			asked: commands.argsFor('nexusAi.tasks.select'),
			// Into the task: its first button, which on a task asking something is Allow.
			entered: mainWindow.document.activeElement?.getAttribute('data-nexus-action'),
		}, {
			down: 't1',
			end: 't3',
			home: 't2',
			asked: [['t1'], ['t3'], ['t2']],
			entered: 'allow',
		});
	});

	test('the detail draws each turn, rewrites a step in place, and appends what is new', async () => {
		commands.answer = state({ selected: 't1' });
		await window.show();
		window.updateDetail(detail());
		const step = container.querySelector<HTMLElement>('[data-nexus-step="q1:1"]');
		const first = {
			asked: container.querySelector('.nexus-tasks-asked')?.textContent,
			steps: [...container.querySelectorAll('.nexus-tasks-step')].map(one => `${classesOf(one)} ${one.querySelector('.nexus-tasks-step-label')?.textContent}`),
			answer: container.querySelector('.nexus-tasks-answer')?.textContent,
			live: container.querySelector('.nexus-tasks-turn')?.classList.contains('is-live'),
			files: [...container.querySelectorAll('.nexus-tasks-file')].map(one => one.getAttribute('aria-label')),
			filesTitle: container.querySelector('.nexus-tasks-files-section .nexus-tasks-section-title')?.textContent,
			where: container.querySelector('.nexus-tasks-detail-where')?.getAttribute('title'),
		};

		window.updateDetail(detail({
			rev: 2,
			turns: [turn({
				text: 'Adding retries with a backoff.',
				done: true,
				steps: [
					turn().steps[0],
					{ ...turn().steps[1], state: 'done', ms: 1200 },
					{ key: 'q1:2', kind: 'answer', label: 'Answered', detail: '', ms: 0, state: 'done' },
				],
				tests: 'Tests passed · `npm test`',
				testsTone: 'good',
			})],
		}));
		// Late, and about the same task: dropped.
		window.updateDetail(detail({ rev: 1, turns: [turn({ text: 'stale' })] }));
		// About a task that is not selected: dropped.
		window.updateDetail(detail({ id: 't3', rev: 9, turns: [turn({ text: 'other task' })] }));

		assert.deepStrictEqual({
			first,
			same: container.querySelector('[data-nexus-step="q1:1"]') === step,
			steps: [...container.querySelectorAll('.nexus-tasks-step')].map(one => `${classesOf(one)} ${one.querySelector('.nexus-tasks-step-ms')?.textContent}`),
			answer: container.querySelector('.nexus-tasks-answer')?.textContent,
			tests: container.querySelector('.nexus-tasks-tests')?.getAttribute('data-nexus-tone'),
			live: container.querySelector('.nexus-tasks-turn')?.classList.contains('is-live'),
		}, {
			first: {
				asked: 'Add retries to the fetch helper',
				steps: ['has-detail is-done Read src/net.ts', 'is-running Edit src/net.ts'],
				answer: 'Adding',
				live: true,
				files: ['src/net.ts, modified, +12 -3', 'src/retry.ts, added, +30'],
				filesTitle: '2 files changed',
				where: 'Started from your last commit at 14:12',
			},
			same: true,
			steps: ['has-detail is-done 40 ms', 'is-done 1.2 s', 'is-done '],
			answer: 'Adding retries with a backoff.',
			tests: 'good',
			live: false,
		});
	});

	test('a step with something behind it opens and closes, and stays open across a push', async () => {
		commands.answer = state({ selected: 't1' });
		await window.show();
		window.updateDetail(detail());
		container.querySelector<HTMLElement>('[data-nexus-step="q1:0"] .nexus-tasks-step-toggle')?.click();
		const opened = container.querySelector('[data-nexus-step="q1:0"] .nexus-tasks-step-detail')?.textContent;
		window.updateDetail(detail({ rev: 2 }));
		const kept = container.querySelector('[data-nexus-step="q1:0"] .nexus-tasks-step-detail')?.textContent;
		container.querySelector<HTMLElement>('[data-nexus-step="q1:0"] .nexus-tasks-step-toggle')?.click();

		assert.deepStrictEqual({
			opened,
			kept,
			closed: container.querySelector('[data-nexus-step="q1:0"] .nexus-tasks-step-detail')?.textContent,
		}, {
			opened: 'export function fetchJson() {}',
			kept: 'export function fetchJson() {}',
			closed: '',
		});
	});

	test('a changed file opens its own diff, as many times as it is clicked', async () => {
		commands.answer = state({ selected: 't1' });
		await window.show();
		window.updateDetail(detail());
		const file = container.querySelector<HTMLElement>('.nexus-tasks-file[data-nexus-path="src/retry.ts"]');
		file?.click();
		file?.click();

		assert.deepStrictEqual(commands.argsFor('nexusAi.tasks.openFile'), [['t1', 'src/retry.ts', 'A'], ['t1', 'src/retry.ts', 'A']]);
	});

	test('Back leaves the task for the list in a narrow window', async () => {
		await window.show();
		rowFor('t1').click();
		const reading = container.querySelector('.nexus-tasks-body')?.classList.contains('is-reading');
		container.querySelector<HTMLElement>('.nexus-tasks-back')?.click();

		assert.deepStrictEqual({
			reading,
			back: container.querySelector('.nexus-tasks-body')?.classList.contains('is-reading'),
			focused: mainWindow.document.activeElement?.getAttribute('data-nexus-task'),
		}, {
			reading: true,
			back: false,
			focused: 't1',
		});
	});

	test('the model of the next task is a menu of the models that can run one, the chosen one checked', async () => {
		await window.show();
		const picker = container.querySelector<HTMLButtonElement>('.nexus-tasks-model-picker')!;
		const shown = {
			label: picker.querySelector('.nexus-tasks-picker-label')?.textContent,
			aria: picker.getAttribute('aria-label'),
		};
		picker.click();
		const actions = await menus[0]?.getActions();
		const offered = actions?.map(one => [one.id, one.checked === true, one.enabled]);
		await actions?.[1].run();

		assert.deepStrictEqual({ shown, offered, chosen: commands.argsFor('nexusAi.tasks.chooseModel') }, {
			shown: { label: 'qwen2.5-coder:7b', aria: 'Model for the next task: qwen2.5-coder:7b' },
			// One that cannot drive a task is there and switched off, so the reader sees why.
			offered: [['qwen2.5-coder:7b', true, true], ['llama3.2:1b', false, true], ['claude-cli/haiku', false, false]],
			chosen: [['llama3.2:1b']],
		});
	});

	test('the routines are listed above the tasks, each with a switch, Run Now and Delete', async () => {
		const routine = { id: 'r1', title: 'Review the day\'s changes', trigger: 'Every weekday at 09:00', icon: 'clock', next: 'Next tomorrow at 09:00', last: 'Has not run yet', enabled: true, paused: false, agent: 'Reviewer', agentIcon: 'eye', model: 'qwen2.5-coder:7b' };
		commands.answer = state({ routines: [routine, { ...routine, id: 'r2', title: 'Fix what broke', trigger: 'After every commit', icon: 'git-commit', next: 'Paused: the agent changed', enabled: false, paused: true, agent: '' }] });
		await window.show();
		const rowsOf = () => [...container.querySelectorAll<HTMLElement>('.nexus-tasks-routine')];
		const drawn = rowsOf().map(one => ({
			title: one.querySelector('.nexus-tasks-routine-title')?.textContent,
			trigger: one.querySelector('.nexus-tasks-routine-trigger')?.textContent,
			next: one.querySelector('.nexus-tasks-routine-next')?.textContent,
			on: one.querySelector('.nexus-tasks-switch')?.getAttribute('aria-checked'),
			agent: one.querySelector<HTMLElement>('.nexus-tasks-agent')?.hidden ? '' : one.querySelector('.nexus-tasks-agent')?.textContent,
			classes: [one.classList.contains('is-off'), one.classList.contains('is-paused')],
		}));
		const toggle = rowsOf()[0].querySelector<HTMLElement>('.nexus-tasks-switch')!;
		toggle.click();
		rowsOf()[1].querySelector<HTMLElement>('[data-nexus-routine-action="run"]')?.click();
		rowsOf()[1].querySelector<HTMLElement>('[data-nexus-routine-action="delete"]')?.click();
		// The same element after a push, so the switch keeps the focus it had.
		toggle.focus();
		window.update(state({ routines: [{ ...routine, enabled: false }] }));

		assert.deepStrictEqual({
			drawn,
			asked: [commands.argsFor('nexusAi.tasks.routineToggle'), commands.argsFor('nexusAi.tasks.routineRun'), commands.argsFor('nexusAi.tasks.routineDelete')],
			kept: rowsOf()[0].querySelector('.nexus-tasks-switch') === toggle && mainWindow.document.activeElement === toggle,
			off: toggle.getAttribute('aria-checked'),
			left: rowsOf().length,
		}, {
			drawn: [
				{ title: 'Review the day\'s changes', trigger: 'Every weekday at 09:00', next: 'Next tomorrow at 09:00', on: 'true', agent: 'Reviewer', classes: [false, false] },
				{ title: 'Fix what broke', trigger: 'After every commit', next: 'Paused: the agent changed', on: 'false', agent: '', classes: [true, true] },
			],
			asked: [[['r1']], [['r2']], [['r2']]],
			kept: true,
			off: 'false',
			left: 1,
		});
	});

	test('a routine is saved from the field when "when" is not now, and the button says so', async () => {
		await window.show();
		const when = container.querySelector<HTMLButtonElement>('.nexus-tasks-when-picker')!;
		const before = [when.querySelector('.nexus-tasks-picker-label')?.textContent, container.querySelector('.nexus-tasks-new-go')?.textContent];
		when.click();
		const actions = await menus[0]?.getActions();
		await actions?.find(one => one.id === 'commit')?.run();
		window.update(state({ when: 'commit' }));

		assert.deepStrictEqual({
			before,
			offered: actions?.map(one => one.id === 'vs.actions.separator' ? '-' : `${one.id}${one.checked ? '*' : ''}`),
			chosen: commands.argsFor('nexusAi.tasks.chooseWhen'),
			after: [when.querySelector('.nexus-tasks-picker-label')?.textContent, container.querySelector('.nexus-tasks-new-go')?.textContent],
		}, {
			before: ['Now', 'Start'],
			offered: ['now*', '-', 'weekdays-9', 'commit'],
			chosen: [['commit']],
			after: ['After every commit', 'Save Routine'],
		});
	});

	test('a task a routine started says so on its card', async () => {
		commands.answer = state({ tasks: [finished({ routine: 'Review the day\'s changes' }), row()] });
		await window.show();

		assert.deepStrictEqual(rows().map(one => one.querySelector<HTMLElement>('.nexus-tasks-routine-badge')?.hidden), [true, false]);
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
		commands.answer = state({ selected: 't1' });
		await window.show();
		const stop = buttonFor('t1', 'stop');
		stop.focus();

		window.update(state({ selected: 't1', tasks: [finished(), row({ label: 'Running npm test' }), asking()] }));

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
		commands.answer = state({ selected: 't3' });
		await window.show();
		const review = buttonFor('t3', 'review');
		review.focus();

		window.update(state({ selected: 't3', tasks: [finished({ state: 'applied', word: 'Applied', label: 'Applied to the workspace at 14:12' }), row(), asking()] }));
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
			// Allow is gone with the question; the card of its task is the next best place.
			action: 'select',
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
		commands.answer = state({ selected: 't1', tasks: [row()] });
		await window.show();

		window.update(state({ selected: 't1', tasks: [row({ label: 'Running npm test' })] }));
		await timeout(80);
		const afterLabel = announcer();

		window.update(state({ selected: 't1', tasks: [row({ state: 'done', word: 'Finished', label: '2 files changed', endedAt: NOW, spoken: 'Add retries to the fetch helper. Finished.' })] }));
		await timeout(80);

		assert.deepStrictEqual({ afterLabel, afterState: announcer() }, {
			afterLabel: '',
			afterState: 'Add retries to the fetch helper. Finished.',
		});
	});

	test('starting is said once, whatever the task waited on first, and not again after an answer', async () => {
		const queued = row({ id: 't9', state: 'queued', word: 'Queued', label: 'Waiting for a slot', spoken: 'Write the changelog. Queued.' });
		commands.answer = state({ selected: 't9', tasks: [queued] });
		await window.show();

		window.update(state({ selected: 't9', tasks: [row({ ...queued, state: 'waiting', word: 'Waiting', spoken: 'Write the changelog. Waiting.' })] }));
		await timeout(80);
		const afterWaiting = announcer();
		window.update(state({ selected: 't9', tasks: [row({ ...queued, state: 'setting-up', word: 'Setting up', spoken: 'Write the changelog. Setting up.' })] }));
		await timeout(80);
		const afterSetup = announcer();
		window.update(state({ selected: 't9', tasks: [row({ ...queued, state: 'running', word: 'Running', spoken: 'Write the changelog. Running.' })] }));
		await timeout(80);
		const afterRunning = announcer();
		window.update(state({ selected: 't9', tasks: [row({ ...queued, state: 'needs-you', word: 'Needs you', spoken: 'Write the changelog. Needs you.', canAnswer: true })] }));
		await timeout(80);
		const afterQuestion = announcer();
		window.update(state({ selected: 't9', tasks: [row({ ...queued, state: 'running', word: 'Running', spoken: 'Write the changelog. Running again.' })] }));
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

	test('with nothing started it welcomes with the agents, and an agent\'s card starts with it', async () => {
		commands.answer = state({ selected: '', tasks: [], summary: '', footer: 'Nothing is running.', agentsNote: 'This project has agents of its own, which are not read until you trust the workspace.' });
		await window.show();
		const welcome = {
			rows: rows().length,
			empty: container.querySelector('.nexus-tasks')?.classList.contains('is-empty'),
			shown: !container.querySelector<HTMLElement>('.nexus-tasks-hero')?.hidden,
			said: container.querySelector('.nexus-tasks-hero-text')?.textContent,
			cards: [...container.querySelectorAll('.nexus-tasks-starter')].map(one => one.querySelector('.nexus-tasks-starter-title')?.textContent),
			note: container.querySelector('.nexus-tasks-hero-note')?.textContent,
			focused: mainWindow.document.activeElement === input(),
		};
		container.querySelectorAll<HTMLElement>('.nexus-tasks-starter')[1].click();

		assert.deepStrictEqual({
			welcome,
			chosen: commands.argsFor('nexusAi.tasks.chooseAgent'),
			filled: input().value,
			focused: mainWindow.document.activeElement === input(),
		}, {
			welcome: {
				rows: 0, empty: true, shown: true, said: 'No background task yet.',
				cards: ['Test fixerbuilt-in', 'Reviewerread-only'],
				note: 'This project has agents of its own, which are not read until you trust the workspace.',
				focused: true,
			},
			chosen: [['reviewer']],
			filled: 'Review the code for bugs',
			focused: true,
		});
	});

	test('the agent of the next task is a menu of the agents and none, and a task shows the agent it runs as', async () => {
		commands.answer = state({ agent: 'reviewer', tasks: [finished(), row({ agent: 'Reviewer (read-only)', agentIcon: 'eye' }), asking()] });
		await window.show();
		const picker = container.querySelector<HTMLButtonElement>('.nexus-tasks-agent-picker')!;
		const shown = picker.querySelector('.nexus-tasks-picker-label')?.textContent;
		picker.click();
		const actions = await menus[0]?.getActions();
		const offered = actions?.map(one => one.id === 'vs.actions.separator' ? '-' : `${one.id}${one.checked ? '*' : ''}`);
		await actions?.find(one => one.id === '')?.run();

		assert.deepStrictEqual({
			shown,
			offered,
			chosen: commands.argsFor('nexusAi.tasks.chooseAgent'),
			badges: rows().map(one => one.querySelector<HTMLElement>('.nexus-tasks-agent')?.hidden ? '' : one.querySelector('.nexus-tasks-agent')?.textContent),
		}, {
			shown: 'Reviewer',
			offered: ['', '-', 'test-fixer', 'reviewer*', '-', 'new'],
			chosen: [['']],
			badges: ['', 'Reviewer (read-only)', ''],
		});
	});

	test('the card whose conversation is in the panel is marked as the one', async () => {
		commands.answer = state({ tasks: [finished(), row({ current: true }), asking()] });
		await window.show();

		assert.deepStrictEqual(rows().map(one => one.classList.contains('is-current')), [false, true, false]);
	});

	test('every one of the twelve states is drawn as a class on the card and on the mark', async () => {
		commands.answer = state({ tasks: NEXUS_TASK_STATES.map((name, index) => row({ id: `s${index}`, state: name, startedAt: NOW - index })) });
		await window.show();

		assert.deepStrictEqual({
			count: NEXUS_TASK_STATES.length,
			rows: NEXUS_TASK_STATES.map(name => container.querySelectorAll(`.nexus-tasks-row.is-${name}`).length),
			marks: NEXUS_TASK_STATES.map(name => container.querySelectorAll(`.nexus-tasks-row.is-${name} .nexus-tasks-mark.is-${name}`).length),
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
