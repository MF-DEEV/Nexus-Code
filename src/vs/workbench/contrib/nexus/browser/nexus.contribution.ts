/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/nodeCode.css';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { ICodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { EditorAction, EditorContributionInstantiation, registerEditorAction, registerEditorContribution, ServicesAccessor } from '../../../../editor/browser/editorExtensions.js';
import { EditorContextKeys } from '../../../../editor/common/editorContextKeys.js';
import { KeybindingWeight } from '../../../../platform/keybinding/common/keybindingsRegistry.js';
import { localize2 } from '../../../../nls.js';
import { NodeCodeController } from './nodeCodeController.js';
import './nodeCodeCommands.js';

class TurnSelectionIntoNodeAction extends EditorAction {

	constructor() {
		super({
			id: 'nexus.nodeCode.createFromSelection',
			label: localize2('nexus.nodeCode.createFromSelection', "Turn Selection into Node"),
			precondition: EditorContextKeys.hasNonEmptySelection,
			kbOpts: {
				kbExpr: EditorContextKeys.editorTextFocus,
				primary: KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.KeyN,
				weight: KeybindingWeight.EditorContrib,
			},
			contextMenuOpts: {
				group: '1_modification',
				order: 10,
			},
		});
	}

	run(_accessor: ServicesAccessor, editor: ICodeEditor): void {
		NodeCodeController.get(editor)?.createFromSelection();
	}
}

class ToggleNodeAction extends EditorAction {

	constructor() {
		super({
			id: 'nexus.nodeCode.toggleAtCursor',
			label: localize2('nexus.nodeCode.toggleAtCursor', "Expand or Collapse Node at Cursor"),
			precondition: undefined,
			kbOpts: {
				kbExpr: EditorContextKeys.editorTextFocus,
				primary: KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.KeyM,
				weight: KeybindingWeight.EditorContrib,
			},
		});
	}

	run(_accessor: ServicesAccessor, editor: ICodeEditor): void {
		const position = editor.getPosition();
		if (position) {
			NodeCodeController.get(editor)?.toggleAtLine(position.lineNumber);
		}
	}
}

registerEditorContribution(NodeCodeController.ID, NodeCodeController, EditorContributionInstantiation.AfterFirstRender);
registerEditorAction(TurnSelectionIntoNodeAction);
registerEditorAction(ToggleNodeAction);
