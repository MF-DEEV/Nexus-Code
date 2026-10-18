/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { HoverPosition } from '../../../../../base/browser/ui/hover/hoverWidget.js';
import { mainWindow } from '../../../../../base/browser/window.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IHoverService } from '../../../../../platform/hover/browser/hover.js';
import { TestInstantiationService } from '../../../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { ILayoutService } from '../../../../../platform/layout/browser/layoutService.js';
import { IViewsService } from '../../../../services/views/common/viewsService.js';
import { NexusWebviewTip } from '../../browser/webviewTip.js';

interface IShown {
	readonly content: unknown;
	readonly position: unknown;
	readonly classes: unknown;
	readonly anchor: { left: string; top: string; height: string };
}

suite('Nexus - a webview menu\'s tooltip beside the panel', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	let container: HTMLElement;
	let shown: IShown[];
	let disposed: number;
	let tips: NexusWebviewTip;
	let pane: HTMLElement;

	setup(() => {
		container = mainWindow.document.createElement('div');
		mainWindow.document.body.appendChild(container);
		// The pane as the views service hands it over: its header, then the body the webview is laid over.
		pane = container.appendChild(mainWindow.document.createElement('div'));
		pane.appendChild(mainWindow.document.createElement('div')).style.height = '22px';
		const body = pane.appendChild(mainWindow.document.createElement('div'));
		body.className = 'pane-body';
		pane.style.position = 'fixed';
		pane.style.left = '600px';
		pane.style.top = '40px';
		pane.style.width = '280px';
		body.style.height = '400px';
		shown = [];
		disposed = 0;

		const services = store.add(new TestInstantiationService());
		services.stub(IViewsService, { getViewWithId: (id: string) => id === 'nexusAi.chat' ? { element: pane } : null } as unknown as IViewsService);
		services.stub(ILayoutService, { getContainer: () => container } as unknown as ILayoutService);
		services.stub(IHoverService, {
			showInstantHover: (options: { content: unknown; position: { hoverPosition: unknown; forcePosition: unknown }; additionalClasses: unknown; target: { targetElements: HTMLElement[] } }) => {
				const anchor = options.target.targetElements[0];
				assert.strictEqual(options.position.forcePosition, true, 'a hover left to choose its side flips back over the panel');
				shown.push({ content: options.content, position: options.position.hoverPosition, classes: options.additionalClasses, anchor: { left: anchor.style.left, top: anchor.style.top, height: anchor.style.height } });
				return { dispose: () => disposed++ };
			},
		} as unknown as IHoverService);
		tips = store.add(services.createInstance(NexusWebviewTip));
	});

	teardown(() => {
		container.remove();
	});

	// The row's edges arrive in the webview's own coordinates, which start at the pane's body: the
	// header above it is not part of the webview.
	test('the tip opens to the left of the panel, level with the row, as a block', () => {
		const drawn = tips.show({ view: 'nexusAi.chat', top: 100, bottom: 126, text: 'Read the errors and warnings the editor is showing' });
		assert.deepStrictEqual({ drawn, shown }, {
			drawn: true,
			shown: [{
				content: 'Read the errors and warnings the editor is showing',
				position: HoverPosition.LEFT,
				classes: ['nexus-webview-tip'],
				anchor: { left: '600px', top: '162px', height: '26px' },
			}],
		});
	});

	// Over the webview the workbench hears nothing, so a move it does hear means the pointer left.
	test('a mouse move in the workbench takes it away, and so does the next tip', () => {
		tips.show({ view: 'nexusAi.chat', top: 0, bottom: 20, text: 'one' });
		tips.show({ view: 'nexusAi.chat', top: 20, bottom: 40, text: 'two' });
		const afterSecond = disposed;
		mainWindow.document.dispatchEvent(new MouseEvent('mousemove'));
		assert.deepStrictEqual({
			afterSecond,
			afterMove: disposed,
			anchorsLeft: container.getElementsByClassName('nexus-webview-tip-anchor').length,
		}, { afterSecond: 1, afterMove: 2, anchorsLeft: 0 });
	});

	// Docked on the left of the window, the panel has nothing to its left: the tip goes to its right,
	// from the panel's right edge, rather than being flipped back over the rows by the hover.
	test('a panel on the left of the window gets its tip on the right', () => {
		pane.style.left = '0px';
		tips.show({ view: 'nexusAi.chat', top: 0, bottom: 20, text: 'tip' });
		assert.deepStrictEqual(shown.map(one => ({ position: one.position, left: one.anchor.left })), [{ position: HoverPosition.RIGHT, left: '279px' }]);
	});

	test('with no room at either side nothing is drawn, so the panel places it itself', () => {
		pane.style.left = '0px';
		pane.style.width = `${mainWindow.innerWidth}px`;
		assert.deepStrictEqual({ drawn: tips.show({ view: 'nexusAi.chat', top: 0, bottom: 20, text: 'tip' }), shown }, { drawn: false, shown: [] });
	});

	test('a view that is not on screen draws nothing', () => {
		assert.deepStrictEqual({ drawn: tips.show({ view: 'elsewhere', top: 0, bottom: 10, text: 'x' }), shown }, { drawn: false, shown: [] });
	});
});
