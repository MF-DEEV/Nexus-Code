/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { mainWindow } from '../../../../../base/browser/window.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { NexusTerminalPromptWidget, TerminalPromptHandlers } from '../../browser/terminalPromptWidget.js';

// What the box over a terminal draws, held against a real DOM.
//
// The reason this is worth a browser test rather than a source-text one: **the buttons are the
// safety argument.** "Run is withheld from a command the safety check refuses" is a claim about
// what is on screen, and a drift test that greps for `if (this.runnable)` passes just as happily
// when the branch is drawn in the wrong phase, or when a late answer redraws over it.

function widgetIn(handlers: Partial<TerminalPromptHandlers> = {}, history: string[] = []): {
	widget: NexusTerminalPromptWidget;
	parent: HTMLElement;
} {
	const parent = document.createElement('div');
	mainWindow.document.body.appendChild(parent);
	const widget = new NexusTerminalPromptWidget(parent, {
		onSubmit: () => { },
		onCancel: () => { },
		onInsert: () => { },
		onRun: () => { },
		onClose: () => { },
		onGetModel: () => { },
		...handlers,
	}, history);
	return { widget, parent };
}

function buttons(parent: HTMLElement): string[] {
	return [...parent.querySelectorAll('.nexus-terminal-prompt-button')]
		.map(one => one.firstChild?.textContent ?? '');
}

function status(parent: HTMLElement): string {
	return parent.querySelector('.nexus-terminal-prompt-status')?.textContent ?? '';
}

suite('Nexus - the box over a terminal', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function open(handlers: Partial<TerminalPromptHandlers> = {}, history: string[] = []) {
		const made = widgetIn(handlers, history);
		store.add(made.widget);
		store.add({ dispose: () => made.parent.remove() });
		return made;
	}

	test('it is built hidden and shows on demand, so most terminals never draw one', () => {
		const { widget, parent } = open();
		assert.strictEqual(widget.visible, false);
		widget.show();
		assert.deepStrictEqual({ visible: widget.visible, hint: parent.textContent?.includes('Enter to send') }, {
			visible: true, hint: true,
		});
	});

	// Closing is instant for everything that asks - `visible`, the typed text, the focus - and where
	// the workbench allows motion what the reader sees go is an inert copy, as Animate UI's menus leave.
	test('closing hides the box at once, and with motion on leaves only an inert copy that then goes', async () => {
		const { widget, parent } = open();
		parent.classList.add('monaco-enable-motion');
		widget.show();
		widget.hide();

		const copies = () => [...parent.querySelectorAll<HTMLElement>('.nexus-terminal-prompt.nexus-motion-exiting')];
		const copy = copies()[0];
		assert.deepStrictEqual({
			visible: widget.visible,
			copies: copies().length,
			inert: copy?.inert,
			hidden: copy?.getAttribute('aria-hidden'),
		}, { visible: false, copies: 1, inert: true, hidden: 'true' });

		for (const animation of copy.getAnimations()) {
			animation.finish();
		}
		await new Promise(resolve => setTimeout(resolve, 0));
		widget.hide();
		assert.deepStrictEqual({ copies: copies().length }, { copies: 0 });
	});

	// The whole safety argument, as a fact about the DOM: a command the extension marked
	// unrunnable is drawn with no Run button anywhere, not with one that refuses when pressed.
	test('Run is drawn only for a command that may be run', () => {
		const { widget, parent } = open();
		widget.show();
		widget.setPhase('settled');
		widget.setCommand('rm -rf /', false);
		const withheld = buttons(parent);
		widget.setCommand('ls -la', true);
		const offered = buttons(parent);
		assert.deepStrictEqual({ withheld, offered }, {
			withheld: ['Insert', 'Discard'],
			offered: ['Insert', 'Run', 'Discard'],
		});
	});

	// Insert is the primary and Run is not, which is that same argument expressed as which button
	// is which colour. A test rather than a comment, because swapping them is one word.
	test('Insert is the primary action and Run is not', () => {
		const { widget, parent } = open();
		widget.show();
		widget.setPhase('settled');
		widget.setCommand('ls -la', true);
		const primary = [...parent.querySelectorAll('.nexus-terminal-prompt-button.is-primary')]
			.map(one => one.firstChild?.textContent);
		assert.deepStrictEqual(primary, ['Insert']);
	});

	test('while an answer is arriving the only thing on offer is Stop', () => {
		const { widget, parent } = open();
		widget.show();
		widget.setPhase('running', 'Asking the model…');
		assert.deepStrictEqual({ buttons: buttons(parent), status: status(parent) }, {
			buttons: ['Stop'], status: 'Asking the model…',
		});
	});

	// `describe` is fired when the box opens and answers whenever it answers. Unconditionally it
	// replaced the line under a run already going, and the "Insert only" note under a command
	// already on screen.
	test('a late answer about the model does not overwrite the line under a run', () => {
		const { widget, parent } = open();
		widget.show();
		widget.setPhase('running', 'Asking the model…');
		widget.setModel('', false, 'No model is installed yet.');
		const duringRun = status(parent);

		widget.setPhase('settled', 'Insert only - Nexus will not offer to run this.');
		widget.setCommand('sudo rm -rf /', false);
		widget.setModel('', false, 'No model is installed yet.');
		const duringAnswer = status(parent);

		assert.deepStrictEqual({ duringRun, duringAnswer }, {
			duringRun: 'Asking the model…',
			duringAnswer: 'Insert only - Nexus will not offer to run this.',
		});
	});

	test('a box that is asking still takes the reason it cannot answer', () => {
		const { widget, parent } = open();
		widget.show();
		widget.setModel('', false, 'No model is installed yet.');
		assert.deepStrictEqual({ status: status(parent), buttons: buttons(parent) }, {
			status: 'No model is installed yet.', buttons: ['Get a Model'],
		});
	});

	// A command is drawn while it is still being written - a local model takes about a second, and
	// a box that shows nothing for that second reads as one that swallowed the question.
	test('the command is drawn as it arrives and taken away when the box is reused', () => {
		const { widget, parent } = open();
		widget.show();
		widget.setCommand('du -a', false);
		const arriving = parent.querySelector('.nexus-terminal-prompt-command')?.textContent;
		widget.setPhase('asking');
		const afterReuse = parent.querySelector('.nexus-terminal-prompt-command')?.textContent;
		assert.deepStrictEqual({ arriving, afterReuse, proposed: widget.proposed }, {
			arriving: 'du -a', afterReuse: '', proposed: '',
		});
	});

	// Hidden and shown again is the same box, so anything it was carrying has to go with it -
	// otherwise Enter on a freshly opened box inserts the command from the last one.
	test('hiding takes the command and the sentence with it', () => {
		const { widget } = open();
		widget.show();
		widget.setPhase('settled');
		widget.setCommand('ls -la', true);
		widget.hide();
		widget.show();
		assert.deepStrictEqual({ proposed: widget.proposed, instruction: widget.instruction }, {
			proposed: '', instruction: '',
		});
	});

	// The sentences asked before, newest first and without repeats, so asking the same thing twice
	// does not push everything else down the list.
	test('what was asked before is remembered newest first, without repeats', () => {
		const history: string[] = [];
		const { widget } = open({}, history);
		widget.remember('list the big files');
		widget.remember('and the small ones');
		widget.remember('list the big files');
		assert.deepStrictEqual(history, ['list the big files', 'and the small ones']);
	});

	// Disposal removes the node. The parent is the terminal's own dom node and usually outlives a
	// contribution, and a text box left over a live terminal takes clicks meant for the shell.
	test('disposal takes the box out of the terminal', () => {
		const parent = document.createElement('div');
		mainWindow.document.body.appendChild(parent);
		const widget = new NexusTerminalPromptWidget(parent, {
			onSubmit: () => { }, onCancel: () => { }, onInsert: () => { },
			onRun: () => { }, onClose: () => { }, onGetModel: () => { },
		}, []);
		widget.show();
		assert.strictEqual(parent.querySelectorAll('.nexus-terminal-prompt').length, 1);
		widget.dispose();
		assert.strictEqual(parent.querySelectorAll('.nexus-terminal-prompt').length, 0);
		parent.remove();
	});
});
