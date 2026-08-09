/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $ } from '../../../../base/browser/dom.js';
import { Disposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { ICodeEditor, IOverlayWidget, IViewZone } from '../../../../editor/browser/editorBrowser.js';
import { INodeCodeBlock } from './nodeCodeBlock.js';

let zoneCounter = 0;

/**
 * Parks a node block in the editor's overlay layer and keeps it aligned with an empty view
 * zone that only reserves the height. DOM handed straight to a view zone sits underneath
 * `.view-lines`, which swallows every click, so the block would not be operable there.
 */
export class NodeCodeZone extends Disposable {

	readonly viewZone: IViewZone;

	constructor(editor: ICodeEditor, afterLineNumber: number, block: INodeCodeBlock) {
		super();
		this._register(block);

		const element = block.domNode;
		element.style.position = 'absolute';

		const id = `nexus.nodeCode.zone.${zoneCounter++}`;
		const overlay: IOverlayWidget = {
			getId: () => id,
			getDomNode: () => element,
			getPosition: () => null,
		};
		editor.addOverlayWidget(overlay);
		this._register(toDisposable(() => editor.removeOverlayWidget(overlay)));

		const layout = () => {
			const info = editor.getLayoutInfo();
			element.style.left = `${info.contentLeft}px`;
			element.style.width = `${Math.max(0, info.width - info.contentLeft - info.verticalScrollbarWidth)}px`;
		};
		this._register(editor.onDidLayoutChange(layout));
		layout();

		this.viewZone = {
			afterLineNumber,
			showInHiddenAreas: true,
			heightInLines: block.heightInLines,
			domNode: $('.nexus-node-code-placeholder'),
			ordinal: 10000,
			onDomNodeTop: top => { element.style.top = `${top}px`; },
			onComputedHeight: height => { element.style.height = `${height}px`; },
		};
	}
}
