/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/nodeCode.css';
import './media/inlineEdit.css';
import './media/modelLibrary.css';
import './media/sessionChanges.css';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { ICodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { EditorAction, EditorContributionInstantiation, registerEditorAction, registerEditorContribution, ServicesAccessor } from '../../../../editor/browser/editorExtensions.js';
import { EditorContextKeys } from '../../../../editor/common/editorContextKeys.js';
import { KeybindingWeight } from '../../../../platform/keybinding/common/keybindingsRegistry.js';
import { localize2 } from '../../../../nls.js';
import { NodeCodeController } from './nodeCodeController.js';
import { NexusInlineEditController, NEXUS_INLINE_EDIT_VISIBLE } from './inlineEditController.js';
import { CommandsRegistry } from '../../../../platform/commands/common/commands.js';
import { ICodeEditorService } from '../../../../editor/browser/services/codeEditorService.js';
import { URI } from '../../../../base/common/uri.js';
import { Range } from '../../../../editor/common/core/range.js';
import { ContextKeyExpr } from '../../../../platform/contextkey/common/contextkey.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { INexusLibraryProgress, INexusLibraryState, NexusModelLibrary } from './modelLibrary.js';
import { INexusMcpWindowState, NexusMcpWindow } from './mcpWindow.js';
import { INexusSessionState, NexusSessionChanges } from './sessionChanges.js';
import './nodeCodeCommands.js';
import './mcpBridge.js';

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

/**
 * A change proposed by Nexus AI, shown where it lands. NEXUS PATCH: the panel used to draw the
 * proposal in a webview and leave the file untouched, which tells you what a model wants to do but
 * not what it looks like between the lines already there.
 */
class AcceptInlineEditAction extends EditorAction {

	constructor() {
		super({
			id: 'nexus.inlineEdit.accept',
			label: localize2('nexus.inlineEdit.accept', "Accept Nexus AI Change"),
			precondition: ContextKeyExpr.and(NEXUS_INLINE_EDIT_VISIBLE),
			kbOpts: {
				kbExpr: EditorContextKeys.editorTextFocus,
				primary: KeyMod.Alt | KeyCode.Enter,
				weight: KeybindingWeight.EditorContrib + 10,
			},
		});
	}

	run(_accessor: ServicesAccessor, editor: ICodeEditor): void {
		NexusInlineEditController.get(editor)?.accept();
	}
}

class RejectInlineEditAction extends EditorAction {

	constructor() {
		super({
			id: 'nexus.inlineEdit.reject',
			label: localize2('nexus.inlineEdit.reject', "Reject Nexus AI Change"),
			precondition: ContextKeyExpr.and(NEXUS_INLINE_EDIT_VISIBLE),
			kbOpts: {
				kbExpr: EditorContextKeys.editorTextFocus,
				primary: KeyMod.Shift | KeyMod.Alt | KeyCode.Backspace,
				weight: KeybindingWeight.EditorContrib + 10,
			},
		});
	}

	run(_accessor: ServicesAccessor, editor: ICodeEditor): void {
		NexusInlineEditController.get(editor)?.reject();
	}
}

/**
 * How the extension asks for one. The range is worked out there, against the document as it is at
 * that moment, so nothing here has to search for anything.
 */
CommandsRegistry.registerCommand('nexus.inlineEdit.propose', async (accessor, resource: string, range: [number, number, number, number], replacement: string, id?: string) => {
	const editorService = accessor.get(ICodeEditorService);
	const uri = URI.parse(resource);
	const editor = editorService.listCodeEditors().find(one => one.getModel()?.uri.toString() === uri.toString());
	const controller = editor ? NexusInlineEditController.get(editor) : undefined;
	if (!controller) {
		return false;
	}
	controller.propose(new Range(range[0], range[1], range[2], range[3]), replacement, id);
	return true;
});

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

let modelLibrary: NexusModelLibrary | undefined;

function libraryFor(accessor: ServicesAccessor): NexusModelLibrary {
	modelLibrary ??= accessor.get(IInstantiationService).createInstance(NexusModelLibrary);
	return modelLibrary;
}

CommandsRegistry.registerCommand('nexus.modelLibrary.open', async accessor => {
	await libraryFor(accessor).show();
});

CommandsRegistry.registerCommand('nexus.modelLibrary.update', (accessor, state: INexusLibraryState) => {
	if (modelLibrary?.isOpen) {
		modelLibrary.update(state);
	}
});

CommandsRegistry.registerCommand('nexus.modelLibrary.progress', (accessor, progress: INexusLibraryProgress) => {
	if (modelLibrary?.isOpen) {
		modelLibrary.progress(progress);
	}
});

let mcpWindow: NexusMcpWindow | undefined;

CommandsRegistry.registerCommand('nexus.mcpServers.open', async accessor => {
	mcpWindow ??= accessor.get(IInstantiationService).createInstance(NexusMcpWindow);
	await mcpWindow.show();
	return true;
});

CommandsRegistry.registerCommand('nexus.mcpServers.update', (accessor, state: INexusMcpWindowState) => {
	if (mcpWindow?.isOpen) {
		mcpWindow.update(state);
	}
});

CommandsRegistry.registerCommand('nexus.mcpServers.close', () => {
	mcpWindow?.hide();
});

let sessionChanges: NexusSessionChanges | undefined;

function sessionFor(accessor: ServicesAccessor): NexusSessionChanges {
	sessionChanges ??= accessor.get(IInstantiationService).createInstance(NexusSessionChanges);
	return sessionChanges;
}

CommandsRegistry.registerCommand('nexus.sessionChanges.open', async accessor => {
	await sessionFor(accessor).show();
});

CommandsRegistry.registerCommand('nexus.sessionChanges.update', (accessor, state: INexusSessionState) => {
	if (sessionChanges?.isOpen) {
		sessionChanges.update(state);
	}
});

CommandsRegistry.registerCommand('nexus.sessionChanges.close', () => {
	sessionChanges?.hide();
});

registerEditorContribution(NodeCodeController.ID, NodeCodeController, EditorContributionInstantiation.AfterFirstRender);
registerEditorContribution(NexusInlineEditController.ID, NexusInlineEditController, EditorContributionInstantiation.Lazy);
registerEditorAction(TurnSelectionIntoNodeAction);
registerEditorAction(ToggleNodeAction);
registerEditorAction(AcceptInlineEditAction);
registerEditorAction(RejectInlineEditAction);
