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
	INexusLibraryEntry, INexusLibraryState, modelNameOf, NexusModelLibrary, percentOf, pullsLabel,
	VARIANTS_HOVER_MS,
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
		installed: [],
		...over,
	};
}

function state(over: Partial<INexusLibraryState> = {}): INexusLibraryState {
	return {
		loading: false,
		note: '2 models from ollama.com',
		query: '',
		filter: 'all',
		total: 2,
		chosen: '',
		entries: [entry(), entry({ name: 'llama3.2', family: 'llama', recommended: '3b', sizes: ['1b', '3b'], purpose: 'general' })],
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

	test('opening it twice does not draw it twice', async () => {
		await library.show();
		await library.show();

		assert.deepStrictEqual({
			blocks: container.querySelectorAll('.nexus-library-block').length,
			asked: commands.idsFor('nexusAi.library.opened').length,
		}, { blocks: 1, asked: 1 });
	});
});
