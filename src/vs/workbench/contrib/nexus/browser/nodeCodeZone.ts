/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $ } from '../../../../base/browser/dom.js';
import { Disposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { ICodeEditor, IOverlayWidget, IViewZone } from '../../../../editor/browser/editorBrowser.js';
import { EditorOption } from '../../../../editor/common/config/editorOptions.js';
import { NodeCodeBlock } from './nodeCodeBlock.js';

let zoneCounter = 0;

/**
 * Parks a node block in the editor's overlay layer and keeps it aligned with an empty view
 * zone that only reserves the height. DOM handed straight to a view zone sits underneath
 * `.view-lines`, which swallows every click, so the block would not be operable there.
 */
export class NodeCodeZone extends Disposable {

	readonly viewZone: IViewZone;
	/** The id the editor gave the view zone, once it is added. */
	zoneId: string | undefined;
	private indent = 0;

	constructor(private readonly editor: ICodeEditor, afterLineNumber: number, readonly block: NodeCodeBlock, heightInPx: number, ordinal: number) {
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

		this._register(editor.onDidLayoutChange(() => this.layout()));
		this._register(editor.onDidScrollChange(event => {
			if (event.scrollLeftChanged) {
				this.layout();
			}
		}));

		this.viewZone = {
			afterLineNumber,
			showInHiddenAreas: true,
			heightInPx,
			domNode: $('.nexus-node-code-placeholder'),
			ordinal,
			onDomNodeTop: top => { element.style.top = `${top}px`; },
			onComputedHeight: height => { element.style.height = `${height}px`; },
		};
		this.layout();
	}

	/** Lines the block up with the code it stands for: indented as far as that code is. */
	setIndent(indentInPx: number): void {
		if (indentInPx !== this.indent) {
			this.indent = indentInPx;
			this.layout();
		}
	}

	layout(): void {
		const info = this.editor.getLayoutInfo();
		const element = this.block.domNode;
		const right = info.width - info.verticalScrollbarWidth;
		const left = info.contentLeft + Math.max(0, this.indent - this.editor.getScrollLeft());
		// Names in a block are the code's names, so they are set in the code's font.
		element.style.setProperty('--nexus-node-code-font', this.editor.getOption(EditorOption.fontInfo).fontFamily);
		element.style.left = `${left}px`;
		element.style.width = `${Math.max(0, right - left)}px`;
	}
}
