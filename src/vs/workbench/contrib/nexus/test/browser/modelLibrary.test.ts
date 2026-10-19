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
import {
	INexusLibraryEntry, INexusLibraryService, INexusLibraryState, modelNameOf, NexusModelLibrary,
	percentOf, pullsLabel, VARIANTS_HOVER_MS,
} from '../../browser/modelLibrary.js';

function entry(over: Partial<INexusLibraryEntry> = {}): INexusLibraryEntry {
	return {
		name: 'qwen2.5-coder',
		description: 'Code-specific Qwen models.',
		family: 'qwen',
		purpose: 'code',
		capabilities: ['tools'],
		sizes: ['0.5b', '7b'],
		pulls: 20300000,
		updated: '1 year ago',
		chats: true,
		recommended: '7b',
		suggested: false,
		installed: [],
		...over,
	};
}

function service(over: Partial<INexusLibraryService> = {}): INexusLibraryService {
	return {
		id: 'anthropic',
		title: 'Anthropic',
		family: 'anthropic',
		kind: 'key',
		blurb: 'Claude, billed to an Anthropic API account.',
		hint: 'sk-ant-…',
		where: 'https://console.anthropic.com/settings/keys',
		baseUrl: 'https://api.anthropic.com',
		openBaseUrl: true,
		connected: false,
		busy: false,
		detail: '',
		error: '',
		models: [{ name: 'anthropic/claude-opus-5', title: 'Claude Opus 5', blurb: 'The most capable Claude.', context: '200k', chosen: false }],
		...over,
	};
}

function state(over: Partial<INexusLibraryState> = {}): INexusLibraryState {
	return {
		loading: false,
		note: '2 models from ollama.com',
		query: '',
		filter: 'all',
		tab: 'local',
		total: 2,
		chosen: '',
		entries: [entry(), entry({ name: 'llama3.2', family: 'llama', recommended: '3b', sizes: ['1b', '3b'], purpose: 'general' })],
		services: [
			service(),
			service({ id: 'claude-cli', title: 'Claude Code', kind: 'cli', hint: 'claude', openBaseUrl: false, baseUrl: '', models: [{ name: 'claude-cli/sonnet', title: 'Claude Sonnet', blurb: '', context: '200k', chosen: false }] }),
		],
		...over,
	};
}

class RecordingCommands implements ICommandService {

	declare readonly _serviceBrand: undefined;
	readonly onWillExecuteCommand = Event.None;
	readonly onDidExecuteCommand = Event.None;
	readonly calls: { id: string; args: unknown[] }[] = [];
	answer: INexusLibraryState | undefined;

	async executeCommand<T>(id: string, ...args: unknown[]): Promise<T | undefined> {
		this.calls.push({ id, args });
		return (id === 'nexusAi.library.opened' ? this.answer : undefined) as T | undefined;
	}

	idsFor(prefix: string): string[] {
		return this.calls.filter(one => one.id.startsWith(prefix)).map(one => one.id);
	}
}

suite('Nexus - the model library', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	let container: HTMLElement;
	let commands: RecordingCommands;
	let library: NexusModelLibrary;

	setup(() => {
		container = mainWindow.document.createElement('div');
		mainWindow.document.body.appendChild(container);
		commands = new RecordingCommands();
		commands.answer = state();
		const services = store.add(new TestInstantiationService());
		services.stub(ILayoutService, { activeContainer: container } as ILayoutService);
		services.stub(ICommandService, commands);
		library = store.add(services.createInstance(NexusModelLibrary));
	});

	teardown(() => {
		library.hide();
		container.remove();
	});

	function cards(): HTMLElement[] {
		return [...container.querySelectorAll<HTMLElement>('.nexus-library-card')];
	}

	function buttonFor(attribute: string): HTMLElement | null {
		return container.querySelector<HTMLElement>(`[${attribute}]`);
	}

	test('a number a person reads, not the one the site stores', () => {
		assert.deepStrictEqual({
			pulls: [118500000, 2300000000, 996000, 20300000, 940, 1200, 5000000].map(pullsLabel),
			percent: [
				percentOf({ model: 'a', status: 'x', completed: 50, total: 200 }),
				percentOf({ model: 'a', status: 'x', completed: 5, total: 0 }),
				percentOf({ model: 'a', status: 'x' }),
				percentOf({ model: 'a', status: 'x', completed: 500, total: 200 }),
			],
			names: ['qwen2.5-coder:7b', 'mistral', 'hf.co/user/repo:q4'].map(modelNameOf),
		}, {
			pulls: ['118.5M', '2.3B', '996K', '20.3M', '940', '1K', '5M'],
			percent: [25, undefined, undefined, 100],
			names: ['qwen2.5-coder', 'mistral', 'hf.co/user/repo'],
		});
	});

	test('opening draws one card per model over a dimmed workbench, and asks the extension for the list', async () => {
		await library.show();

		assert.deepStrictEqual({
			dimmed: !!container.querySelector('.nexus-library-block'),
			modal: container.querySelector('.nexus-library')?.getAttribute('aria-modal'),
			drawn: cards().map(card => card.getAttribute('data-nexus-model')),
			asked: commands.idsFor('nexusAi'),
			note: container.querySelector('.nexus-library-note')?.textContent,
		}, {
			dimmed: true,
			modal: 'true',
			drawn: ['qwen2.5-coder', 'llama3.2'],
			asked: ['nexusAi.library.opened'],
			note: '2 models from ollama.com',
		});
	});

	test('a model a newcomer is pointed at is framed and says so on the frame, and no other is', async () => {
		commands.answer = state({ entries: [entry({ suggested: true }), entry({ name: 'llama3.2', family: 'llama', recommended: '3b', sizes: ['1b', '3b'] })] });
		await library.show();

		assert.deepStrictEqual(cards().map(card => ({
			model: card.getAttribute('data-nexus-model'),
			framed: card.classList.contains('is-suggested'),
			label: card.firstElementChild?.classList.contains('nexus-library-suggested') ? card.firstElementChild.textContent : undefined,
			why: card.querySelector('.nexus-library-suggested')?.getAttribute('title') ?? undefined,
		})), [
			{ model: 'qwen2.5-coder', framed: true, label: 'Recommended', why: 'A good first model. The 7b size runs on most laptops.' },
			{ model: 'llama3.2', framed: false, label: undefined, why: undefined },
		]);
	});

	// The model Tab's next-edit predictions run on is not in the catalogue - it lives on Hugging Face -
	// and nobody would search for it by name, so it is a card of its own, first, on the unfiltered list.
	test('the next-edit card comes first, installs the model exactly as named, then says it is on and can be turned off', async () => {
		const model = 'hf.co/sweepai/sweep-next-edit-1.5B';
		const read = () => {
			const card = cards()[0];
			return {
				model: card.getAttribute('data-nexus-model'),
				label: card.querySelector('.nexus-library-suggested')?.textContent,
				name: card.querySelector('.nexus-library-name')?.textContent,
				meta: card.querySelector('.nexus-library-meta')?.textContent,
				side: [...card.querySelector('.nexus-library-side')?.children ?? []].map(one => one.textContent),
			};
		};
		commands.answer = state({ nextEdit: { model, size: '1.5 GB', installed: false, on: false } });
		await library.show();
		const before = read();
		container.querySelector<HTMLElement>('.nexus-library-next-edit .nexus-library-primary')?.click();
		library.progress({ model, status: 'pulling', completed: 50, total: 100 });
		const pulling = read().side;
		library.update(state({ nextEdit: { model, size: '1.5 GB', installed: true, on: true } }));
		const on = read();
		container.querySelector<HTMLElement>('[data-nexus-next-edit="off"]')?.click();
		library.update(state({ nextEdit: { model, size: '1.5 GB', installed: true, on: false } }));
		const off = read().side;
		container.querySelector<HTMLElement>('[data-nexus-next-edit="on"]')?.click();
		library.update(state({ query: 'llama', nextEdit: { model, size: '1.5 GB', installed: true, on: true } }));
		const searched = cards().map(card => card.getAttribute('data-nexus-model'));

		assert.deepStrictEqual({
			before, pulling, on: on.side, off, searched,
			sent: commands.calls.filter(one => one.id === 'nexusAi.library.install' || one.id.startsWith('nexusAi.nextEdit.')),
		}, {
			before: { model, label: 'For Tab', name: 'Next Edit Predictions', meta: 'Sweep Next-Edit 1.5B · 1.5 GB download · runs on this machine', side: ['Install'] },
			pulling: ['', 'pulling 50%', 'Cancel'],
			on: ['On', 'Turn Off'],
			off: ['Turn On'],
			searched: ['qwen2.5-coder', 'llama3.2'],
			sent: [
				{ id: 'nexusAi.library.install', args: [model] },
				{ id: 'nexusAi.nextEdit.turnOff', args: [] },
				{ id: 'nexusAi.nextEdit.turnOn', args: [] },
			],
		});
	});

	// Turn Off and Turn On replace each other on the click that redraws the card, and a button thrown
	// away while focused leaves the focus on the body, outside the window's Escape and Tab trap.
	test('the next-edit card keeps the focus on its button when Turn Off becomes Turn On', async () => {
		const model = 'hf.co/sweepai/sweep-next-edit-1.5B';
		commands.answer = state({ nextEdit: { model, size: '1.5 GB', installed: true, on: true } });
		await library.show();
		container.querySelector<HTMLElement>('[data-nexus-next-edit="off"]')?.focus();
		library.update(state({ nextEdit: { model, size: '1.5 GB', installed: true, on: false } }));
		const active = mainWindow.document.activeElement;
		assert.deepStrictEqual(active instanceof HTMLElement ? active.getAttribute('data-nexus-next-edit') : undefined, 'on');
	});

	test('one click installs the size the card offers', async () => {
		await library.show();
		const primary = container.querySelector<HTMLElement>('.nexus-library-primary');
		primary?.click();

		assert.deepStrictEqual({
			label: primary?.textContent,
			installed: commands.calls.filter(one => one.id === 'nexusAi.library.install'),
		}, {
			label: 'Install 7b',
			installed: [{ id: 'nexusAi.library.install', args: ['qwen2.5-coder:7b'] }],
		});
	});

	test('every size on a card is a click that installs exactly that size', async () => {
		await library.show();
		const sizes = [...container.querySelectorAll<HTMLElement>('.nexus-library-card .nexus-library-size')];

		assert.deepStrictEqual(sizes.slice(0, 2).map(one => one.getAttribute('data-nexus-install')), [
			'qwen2.5-coder:0.5b',
			'qwen2.5-coder:7b',
		]);
	});

	test('an installed model is offered for use rather than for downloading again', async () => {
		commands.answer = state({ entries: [entry({ installed: ['qwen2.5-coder:7b'] })] });
		await library.show();

		const primary = container.querySelector<HTMLElement>('.nexus-library-primary');
		primary?.click();

		assert.deepStrictEqual({
			label: primary?.textContent,
			held: !!container.querySelector('.nexus-library-held'),
			used: commands.calls.filter(one => one.id === 'nexusAi.library.use').map(one => one.args),
		}, {
			label: 'Use',
			held: true,
			used: [['qwen2.5-coder:7b']],
		});
	});

	test('the model answering questions says so, and is not offered again', async () => {
		commands.answer = state({ entries: [entry({ installed: ['qwen2.5-coder:7b'] })], chosen: 'qwen2.5-coder:7b' });
		await library.show();

		assert.deepStrictEqual({
			inUse: container.querySelector('.nexus-library-inuse')?.textContent,
			primary: container.querySelector('.nexus-library-primary'),
		}, { inUse: 'In use', primary: null });
	});

	test('a download draws where it has got to, on its own card only', async () => {
		await library.show();
		library.progress({ model: 'qwen2.5-coder:7b', status: 'pulling', completed: 30, total: 120 });

		const [first, second] = cards();

		assert.deepStrictEqual({
			status: first.querySelector('.nexus-library-status')?.textContent,
			width: first.querySelector<HTMLElement>('.nexus-library-bar-fill')?.style.width,
			cancellable: !!first.querySelector('[data-nexus-cancel]'),
			untouched: second.querySelector<HTMLElement>('.nexus-library-primary')?.textContent,
		}, {
			status: 'pulling 25%',
			width: '25%',
			cancellable: true,
			untouched: 'Install 3b',
		});
	});

	test('a download whose size is not yet known says so rather than showing a made-up bar', async () => {
		await library.show();
		library.progress({ model: 'qwen2.5-coder:7b', status: 'pulling manifest' });

		assert.deepStrictEqual({
			status: cards()[0].querySelector('.nexus-library-status')?.textContent,
			indeterminate: !!cards()[0].querySelector('.nexus-library-bar.indeterminate'),
		}, { status: 'pulling manifest', indeterminate: true });
	});

	// The bar reaches each new figure on a spring, which it can only do if it is the same bar: one
	// built afresh on every report is born at the figure and never moves.
	test('a download reported again moves the bar it drew, rather than drawing another', async () => {
		await library.show();
		library.progress({ model: 'qwen2.5-coder:7b', status: 'pulling manifest' });
		const bar = cards()[0].querySelector('.nexus-library-bar');
		const cancel = cards()[0].querySelector('[data-nexus-cancel]');
		library.progress({ model: 'qwen2.5-coder:7b', status: 'pulling', completed: 30, total: 120 });
		library.progress({ model: 'qwen2.5-coder:7b', status: 'pulling', completed: 60, total: 120 });
		const card = cards()[0];

		assert.deepStrictEqual({
			theSameBar: card.querySelector('.nexus-library-bar') === bar,
			theSameCancel: card.querySelector('[data-nexus-cancel]') === cancel,
			bars: card.querySelectorAll('.nexus-library-bar').length,
			indeterminate: !!bar?.classList.contains('indeterminate'),
			width: card.querySelector<HTMLElement>('.nexus-library-bar-fill')?.style.width,
			status: card.querySelector('.nexus-library-status')?.textContent,
		}, {
			theSameBar: true,
			theSameCancel: true,
			bars: 1,
			indeterminate: false,
			width: '50%',
			status: 'pulling 50%',
		});
	});

	test('cancelling asks the extension to stop, and nothing else', async () => {
		await library.show();
		library.progress({ model: 'qwen2.5-coder:7b', status: 'pulling', completed: 1, total: 2 });
		buttonFor('data-nexus-cancel')?.click();

		assert.deepStrictEqual(commands.idsFor('nexusAi.library.'), ['nexusAi.library.opened', 'nexusAi.library.cancel']);
	});

	test('nothing matching says so, and says what was looked for', async () => {
		await library.show();
		library.update(state({ entries: [], query: 'nothing-like-this' }));

		assert.deepStrictEqual({
			empty: container.querySelector('.nexus-library-empty')?.textContent,
			cards: cards().length,
		}, {
			empty: 'Nothing here matches "nothing-like-this".',
			cards: 0,
		});
	});

	test('a failed install is reported where the list came from is otherwise written', async () => {
		await library.show();
		library.update(state({ settled: { model: 'llama3.2:3b', error: 'no space left on device' } }));

		assert.deepStrictEqual({
			note: container.querySelector('.nexus-library-note')?.textContent,
			failed: container.querySelector('.nexus-library-note')?.classList.contains('failed'),
		}, {
			note: 'llama3.2:3b could not be installed — no space left on device',
			failed: true,
		});
	});

	test('closing takes the modal off the workbench and says so', async () => {
		await library.show();
		container.querySelector<HTMLElement>('.nexus-library-close')?.click();

		assert.deepStrictEqual({
			gone: container.querySelector('.nexus-library-block'),
			open: library.isOpen,
			told: commands.idsFor('nexusAi.library.closed'),
		}, {
			gone: null,
			open: false,
			told: ['nexusAi.library.closed'],
		});
	});

	// Where the workbench allows motion, the window leaves the way Animate UI's dialog does. What
	// leaves is a copy nobody can reach: the window itself is gone at once, as it always was.
	test('with motion on, closing leaves only an inert copy, which goes when its exit is done', async () => {
		container.classList.add('monaco-enable-motion');
		await library.show();
		container.querySelector<HTMLElement>('.nexus-library-close')?.click();

		const copy = container.querySelector<HTMLElement>('.nexus-motion-exiting');
		// The exit's own, not the stylesheet's: the copy also carries the footer's spinner.
		const exits = () => copy?.getAnimations({ subtree: true }).filter(animation => !(animation instanceof CSSAnimation)) ?? [];
		assert.deepStrictEqual({
			window: container.querySelector('.nexus-library-block:not(.nexus-motion-exiting)'),
			open: library.isOpen,
			copyIsInert: copy?.inert,
			copyIsHidden: copy?.getAttribute('aria-hidden'),
			exits: exits().length,
		}, { window: null, open: false, copyIsInert: true, copyIsHidden: 'true', exits: 2 });

		for (const animation of exits()) {
			animation.finish();
		}
		await new Promise(resolve => setTimeout(resolve, 0));
		assert.strictEqual(copy!.isConnected, false);
	});

	test('a click on the dimmed workbench behind closes it; a click inside does not', async () => {
		await library.show();
		container.querySelector<HTMLElement>('.nexus-library')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
		const stillOpen = library.isOpen;
		container.querySelector<HTMLElement>('.nexus-library-block')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));

		assert.deepStrictEqual({ stillOpen, afterBackdrop: library.isOpen }, { stillOpen: true, afterBackdrop: false });
	});

	// Sizes are read when a card is hovered, so without this the card silently rewrites itself a
	// moment after you scrolled past it: chips that said `7b` now say `7b · 4.7 GB`, from nothing.
	test('a card being read for its sizes says so until they arrive', async () => {
		await library.show();
		const card = cards()[0];
		const sizes = card.querySelector<HTMLElement>('.nexus-library-sizes');
		card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
		await new Promise(resolve => setTimeout(resolve, VARIANTS_HOVER_MS + 60));

		const asking = {
			marked: sizes?.classList.contains('is-asking'),
			busy: sizes?.getAttribute('aria-busy'),
			spinner: !!sizes?.querySelector('.nexus-library-asking'),
			asked: commands.calls.filter(one => one.id === 'nexusAi.library.variants').map(one => one.args),
		};

		library.update(state({ entries: [entry({ variants: [{ tag: '7b', size: '4.7 GB' }] }), entry({ name: 'llama3.2', family: 'llama' })] }));
		const settled = container.querySelector<HTMLElement>('.nexus-library-sizes');

		assert.deepStrictEqual({ asking, after: { marked: settled?.classList.contains('is-asking'), spinner: !!settled?.querySelector('.nexus-library-asking') } }, {
			asking: {
				marked: true,
				busy: 'true',
				spinner: true,
				asked: [['qwen2.5-coder']],
			},
			after: { marked: false, spinner: false },
		});
	});

	// A model whose tags cannot be read comes back with an empty list rather than nothing at all,
	// and the card has to stop claiming it is still reading them or it spins for ever.
	test('a card stops saying it is reading when there was nothing to read', async () => {
		await library.show();
		cards()[0].dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
		await new Promise(resolve => setTimeout(resolve, VARIANTS_HOVER_MS + 60));
		library.update(state({ entries: [entry({ variants: [] })] }));

		assert.deepStrictEqual({
			marked: container.querySelector('.nexus-library-sizes')?.classList.contains('is-asking'),
			spinner: !!container.querySelector('.nexus-library-asking'),
		}, { marked: false, spinner: false });
	});

	test('the footer says when the list itself is being fetched, and stops when it is not', async () => {
		await library.show();
		const busy = container.querySelector<HTMLElement>('.nexus-library-busy');
		const atRest = busy?.classList.contains('is-idle');
		library.update(state({ loading: true }));
		const whileLoading = busy?.classList.contains('is-idle');
		library.update(state({ loading: false }));

		assert.deepStrictEqual({ atRest, whileLoading, after: busy?.classList.contains('is-idle') }, {
			atRest: true,
			whileLoading: false,
			after: true,
		});
	});

	// Reopening a chooser that is still narrowed by a search nobody remembers making shows two
	// models and a footer claiming two hundred, with no sign of why.
	test('it opens on everything, whatever it was narrowed to last time', async () => {
		await library.show();
		[...container.querySelectorAll<HTMLElement>('.nexus-library-filter')].find(one => one.textContent === 'Code')?.click();
		const narrowed = container.querySelector('.nexus-library-filter.checked')?.textContent;
		library.hide();
		await library.show();

		assert.deepStrictEqual({
			narrowed,
			reopened: container.querySelector('.nexus-library-filter.checked')?.textContent,
			search: container.querySelector<HTMLInputElement>('.nexus-library-search')?.value,
			asked: commands.calls.filter(one => one.id === 'nexusAi.library.search').map(one => one.args),
		}, {
			narrowed: 'Code',
			reopened: 'All',
			search: '',
			asked: [['', 'code']],
		});
	});

	// --- the cloud tab ---------------------------------------------------------------------------

	function tab(label: string): HTMLElement | undefined {
		return [...container.querySelectorAll<HTMLElement>('.nexus-library-tab')].find(one => one.textContent === label);
	}

	/** Moves to the Cloud tab the way a reader does, and answers the push the click asks for. */
	async function toCloud(over: Partial<INexusLibraryState> = {}): Promise<void> {
		await library.show();
		tab('Cloud')?.click();
		library.update(state({ tab: 'cloud', ...over }));
	}

	test('the window opens on what is on this machine, and says so', async () => {
		await library.show();

		assert.deepStrictEqual({
			tabs: [...container.querySelectorAll<HTMLElement>('.nexus-library-tab')].map(one => one.textContent),
			checked: container.querySelector('.nexus-library-tab.checked')?.textContent,
			services: container.querySelectorAll('.nexus-library-service').length,
		}, {
			tabs: ['On This Machine', 'Cloud'],
			checked: 'On This Machine',
			services: 0,
		});
	});

	// When choosing a tab drew the tabs afresh, the one that was clicked went with the old drawing:
	// the focus fell to the page behind the window, where Escape and Tab never reached it again. The
	// tabs are kept now, so their label can take its colour over time, and so the focus stays put.
	test('the focus stays on the tab that was chosen, where Escape still reaches the window', async () => {
		await library.show();
		const clicked = tab('Cloud')!;
		clicked.focus();
		clicked.click();
		const active = container.ownerDocument.activeElement;

		assert.deepStrictEqual({
			label: active?.textContent,
			isTheCurrentTab: !!active?.matches('.nexus-library-tab.checked'),
			theSameButton: active === clicked,
		}, { label: 'Cloud', isTheCurrentTab: true, theSameButton: true });
	});

	// The filter chips were drawn afresh on every pick in the same way, with the same loss of focus.
	test('the chosen filter keeps the focus, and is the one the mark sits under', async () => {
		await library.show();
		const code = [...container.querySelectorAll<HTMLElement>('.nexus-library-filter')].find(one => one.textContent === 'Code')!;
		code.focus();
		code.click();
		const active = container.ownerDocument.activeElement;

		assert.deepStrictEqual({
			theSameChip: active === code,
			pressed: code.getAttribute('aria-pressed'),
			chips: container.querySelectorAll('.nexus-library-filter').length,
			marks: container.querySelectorAll('.nexus-library-filters > .nexus-library-filter-indicator').length,
		}, { theSameChip: true, pressed: 'true', chips: 6, marks: 1 });
	});

	// NEXUS PATCH: the panel's model picker has the same two halves, and its cloud half offers one
	// thing - connecting a service - which lands here. Opening on the local tab and making somebody
	// press Cloud themselves is the one place that offer could go wrong, so which half the window
	// opens on is the extension's to say and is read off the state it answers with.
	test('it opens on the half the extension names, and does not tell it what it just said', async () => {
		commands.answer = state({ tab: 'cloud' });
		await library.show();

		assert.deepStrictEqual({
			checked: container.querySelector('.nexus-library-tab.checked')?.textContent,
			services: container.querySelectorAll('.nexus-library-service').length,
			downloadCards: [...container.querySelectorAll<HTMLElement>('.nexus-library-card')].filter(one => one.hasAttribute('data-nexus-model')).length,
			filtersHidden: container.querySelector('.nexus-library-filters')?.classList.contains('is-hidden'),
			told: commands.calls.filter(one => one.id === 'nexusAi.library.tab').length,
		}, {
			checked: 'Cloud',
			services: 2,
			downloadCards: 0,
			filtersHidden: true,
			told: 0,
		});
	});

	test('the Cloud tab draws one card per service and tells the extension where it is', async () => {
		await toCloud();

		assert.deepStrictEqual({
			checked: container.querySelector('.nexus-library-tab.checked')?.textContent,
			drawn: [...container.querySelectorAll<HTMLElement>('.nexus-library-service')].map(one => one.getAttribute('data-nexus-service')),
			told: commands.calls.filter(one => one.id === 'nexusAi.library.tab').map(one => one.args),
			// The catalogue's chips belong to the catalogue and have nothing to narrow here.
			filtersHidden: container.querySelector('.nexus-library-filters')?.classList.contains('is-hidden'),
			downloadCards: [...container.querySelectorAll<HTMLElement>('.nexus-library-card')].filter(one => one.hasAttribute('data-nexus-model')).length,
		}, {
			checked: 'Cloud',
			drawn: ['anthropic', 'claude-cli'],
			told: [['cloud']],
			filtersHidden: true,
			downloadCards: 0,
		});
	});

	test('a key service asks for a key; a subscription one asks for nothing', async () => {
		await toCloud();
		const [withKey, withCommand] = [...container.querySelectorAll<HTMLElement>('.nexus-library-service')];

		assert.deepStrictEqual({
			keyField: withKey.querySelector<HTMLInputElement>('[data-nexus-field="key"]')?.type,
			addressField: !!withKey.querySelector('[data-nexus-field="address"]'),
			commandHasNoKeyField: !withCommand.querySelector('[data-nexus-field="key"]'),
			commandSaysWhatItLooksFor: withCommand.querySelector('.nexus-library-service-detail')?.textContent,
		}, {
			// Never a text field: a key typed in front of somebody is a key they now have.
			keyField: 'password',
			addressField: true,
			commandHasNoKeyField: true,
			commandSaysWhatItLooksFor: 'Looks for claude on your PATH and answers through it, using the sign-in it already has.',
		});
	});

	test('typing a key and pressing Connect sends exactly that, and nothing is stored on the way', async () => {
		await toCloud();
		const field = container.querySelector<HTMLInputElement>('[data-nexus-field="key"]');
		field!.value = 'sk-ant-typed';
		field!.dispatchEvent(new InputEvent('input', { bubbles: true }));
		container.querySelector<HTMLElement>('.nexus-library-service .nexus-library-primary')?.click();

		assert.deepStrictEqual(commands.calls.filter(one => one.id === 'nexusAi.library.connect').map(one => one.args), [
			['anthropic', 'sk-ant-typed', 'https://api.anthropic.com'],
		]);
	});

	// Any connection changing pushes a fresh state, which rebuilds every card. Without the typed
	// value being held here, connecting one service empties the key being pasted into another.
	test('a key half typed survives another service connecting underneath it', async () => {
		await toCloud();
		const field = container.querySelector<HTMLInputElement>('[data-nexus-field="key"]');
		field!.value = 'sk-ant-half';
		field!.dispatchEvent(new InputEvent('input', { bubbles: true }));
		field!.focus();
		field!.setSelectionRange(5, 5);

		library.update(state({ tab: 'cloud', services: [service(), service({ id: 'claude-cli', title: 'Claude Code', kind: 'cli', connected: true, openBaseUrl: false, models: [] })] }));
		const after = container.querySelector<HTMLInputElement>('[data-nexus-field="key"]');

		assert.deepStrictEqual({
			kept: after?.value,
			stillFocused: container.ownerDocument.activeElement === after,
			caret: after?.selectionStart,
		}, { kept: 'sk-ant-half', stillFocused: true, caret: 5 });
	});

	test('a connected service offers its models, and clicking one is the same Use the local cards send', async () => {
		await toCloud({ services: [service({ connected: true, detail: 'https://api.anthropic.com' })] });
		container.querySelector<HTMLElement>('.nexus-library-service .nexus-library-size')?.click();

		assert.deepStrictEqual({
			connected: !!container.querySelector('.nexus-library-service .nexus-library-held'),
			chip: container.querySelector('.nexus-library-service .nexus-library-size')?.textContent,
			action: container.querySelector('.nexus-library-service .nexus-library-secondary')?.textContent,
			used: commands.calls.filter(one => one.id === 'nexusAi.library.use').map(one => one.args),
			noKeyField: !container.querySelector('[data-nexus-field="key"]'),
		}, {
			connected: true,
			chip: 'Claude Opus 5 · 200k',
			action: 'Disconnect',
			used: [['anthropic/claude-opus-5']],
			noKeyField: true,
		});
	});

	test('disconnecting asks the extension to, and nothing else', async () => {
		await toCloud({ services: [service({ connected: true })] });
		container.querySelector<HTMLElement>('.nexus-library-service .nexus-library-secondary')?.click();

		assert.deepStrictEqual(commands.calls.filter(one => one.id.startsWith('nexusAi.library.dis')).map(one => one.args), [['anthropic']]);
	});

	test('a service that refused says what it said, on its own card', async () => {
		await toCloud({ services: [service({ error: 'invalid x-api-key' }), service({ id: 'claude-cli', kind: 'cli' })] });

		assert.deepStrictEqual({
			said: container.querySelector('.nexus-library-service-error')?.textContent,
			onlyOne: container.querySelectorAll('.nexus-library-service-error').length,
		}, { said: 'invalid x-api-key', onlyOne: 1 });
	});

	test('a service being connected says so instead of offering to connect again', async () => {
		await toCloud({ services: [service({ busy: true })] });

		assert.deepStrictEqual({
			status: container.querySelector('.nexus-library-service .nexus-library-status')?.textContent,
			connect: container.querySelector('.nexus-library-service .nexus-library-primary'),
		}, { status: 'Connecting…', connect: null });
	});

	// A gateway can offer hundreds. All of them at once is a wall nobody reads, and the first eight
	// with no way to reach the rest is a model somebody connected for and cannot select.
	test('a long model list is cut down, and the rest is one click away', async () => {
		const many = Array.from({ length: 12 }, (_, at) => ({ name: `openrouter/model-${at}`, title: `Model ${at}`, blurb: '', context: '', chosen: false }));
		await toCloud({ services: [service({ id: 'openrouter', connected: true, models: many })] });
		const before = container.querySelectorAll('.nexus-library-service .nexus-library-size').length;
		container.querySelector<HTMLElement>('.nexus-library-more')?.click();

		assert.deepStrictEqual({
			before,
			more: container.querySelector('.nexus-library-more')?.textContent,
			after: container.querySelectorAll('.nexus-library-service .nexus-library-size').length,
		}, { before: 8, more: 'Show fewer', after: 12 });
	});

	// The box is shared between the tabs and its text is not: a word typed against two hundred
	// downloadable models narrows a dozen services down to nothing, for no visible reason.
	test('the search box narrows the cards here, and never carries a word across the tabs', async () => {
		await toCloud();
		const search = container.querySelector<HTMLInputElement>('.nexus-library-search');
		search!.value = 'claude code';
		search!.dispatchEvent(new InputEvent('input', { bubbles: true }));
		await new Promise(resolve => setTimeout(resolve, 220));
		const narrowed = [...container.querySelectorAll<HTMLElement>('.nexus-library-service')].map(one => one.getAttribute('data-nexus-service'));

		tab('On This Machine')?.click();

		assert.deepStrictEqual({
			narrowed,
			placeholder: search?.placeholder,
			clearedOnTheWayBack: search?.value,
			// Narrowing here is done here: there is nothing to fetch and nobody to ask.
			neverAsked: commands.calls.filter(one => one.id === 'nexusAi.library.search' && one.args[0] === 'claude code').length,
		}, {
			narrowed: ['claude-cli'],
			placeholder: 'Search models',
			clearedOnTheWayBack: '',
			neverAsked: 0,
		});
	});

	test('a key typed but never sent does not survive the window closing', async () => {
		await toCloud();
		const field = container.querySelector<HTMLInputElement>('[data-nexus-field="key"]');
		field!.value = 'sk-ant-typed';
		field!.dispatchEvent(new InputEvent('input', { bubbles: true }));
		library.hide();

		await toCloud();

		assert.deepStrictEqual({
			field: container.querySelector<HTMLInputElement>('[data-nexus-field="key"]')?.value,
			reopenedOn: container.querySelector('.nexus-library-tab.checked')?.textContent,
		}, { field: '', reopenedOn: 'Cloud' });
	});

	test('opening it twice does not draw it twice', async () => {
		await library.show();
		await library.show();

		assert.deepStrictEqual({
			blocks: container.querySelectorAll('.nexus-library-block').length,
			asked: commands.idsFor('nexusAi.library.opened').length,
		}, { blocks: 1, asked: 1 });
	});
});
