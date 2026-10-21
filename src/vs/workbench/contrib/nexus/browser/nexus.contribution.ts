/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/nodeCode.css';
import './media/inlineEdit.css';
import './media/inlinePrompt.css';
import './media/modelLibrary.css';
import './media/nexusMotion.css';
import './media/sessionChanges.css';
import './media/tasksWindow.css';
import './media/tasksDetail.css';
import './media/terminalPrompt.css';
import './media/webviewTip.css';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { getCodeEditor, ICodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { EditorAction, EditorContributionInstantiation, registerEditorAction, registerEditorContribution, ServicesAccessor } from '../../../../editor/browser/editorExtensions.js';
import { EditorContextKeys } from '../../../../editor/common/editorContextKeys.js';
import { KeybindingsRegistry, KeybindingWeight } from '../../../../platform/keybinding/common/keybindingsRegistry.js';
import { localize, localize2 } from '../../../../nls.js';
import { NodeCodeController } from './nodeCodeController.js';
import { NexusInlineEditController, NEXUS_INLINE_EDIT_VISIBLE } from './inlineEditController.js';
import { deliver, INexusPromptAsk, NexusInlinePromptController } from './inlinePrompt.js';
import { CommandsRegistry } from '../../../../platform/commands/common/commands.js';
import { ICodeEditorService } from '../../../../editor/browser/services/codeEditorService.js';
import { URI } from '../../../../base/common/uri.js';
import { Range } from '../../../../editor/common/core/range.js';
import { ContextKeyExpr } from '../../../../platform/contextkey/common/contextkey.js';
import { ConfigurationScope, Extensions as ConfigurationExtensions, IConfigurationRegistry } from '../../../../platform/configuration/common/configurationRegistry.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { INexusLibraryProgress, INexusLibraryState, NexusModelLibrary } from './modelLibrary.js';
import { INexusMcpWindowState, NexusMcpWindow } from './mcpWindow.js';
import { INexusSessionState, NexusSessionChanges } from './sessionChanges.js';
import { INexusTaskDetail } from './tasksDetail.js';
import { INexusTasksState, NexusTasks } from './tasksWindow.js';
import { registerTerminalContribution } from '../../terminal/browser/terminalExtensions.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { INotificationService, Severity } from '../../../../platform/notification/common/notification.js';
import { NexusTerminalPromptController } from './terminalPrompt.js';
import './nodeCodeCommands.js';
import './mcpBridge.js';
import './terminalPromptActions.js';
import './profileTransfer.js';
import './webviewTip.js';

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

	async run(_accessor: ServicesAccessor, editor: ICodeEditor): Promise<void> {
		await NodeCodeController.get(editor)?.createFromSelection();
	}
}

/**
 * NEXUS PATCH: the prompt bar - a sentence about the lines in front of you, and the change in them.
 *
 * The keys are the two every editor in this class has taken, and they are not equal. Ctrl+I is
 * free and is always bound. Ctrl+K is the one people reach for, and it is also the key every Ctrl+K
 * chord in this editor starts with: bound as a key of its own it wins over all of them while the
 * editor has focus, which is the trade Cursor makes and the reason `nexus.inlinePrompt.useCtrlK`
 * exists. Turned off, the chords come back and Ctrl+I still opens the bar.
 */
class StartInlinePromptAction extends EditorAction {

	constructor() {
		super({
			id: 'nexus.inlinePrompt.start',
			label: localize2('nexus.inlinePrompt.start', "Edit with Nexus AI…"),
			precondition: EditorContextKeys.writable,
			kbOpts: {
				kbExpr: EditorContextKeys.editorTextFocus,
				primary: KeyMod.CtrlCmd | KeyCode.KeyI,
				weight: KeybindingWeight.EditorContrib,
			},
			contextMenuOpts: {
				group: '1_modification',
				order: 9,
			},
		});
	}

	run(_accessor: ServicesAccessor, editor: ICodeEditor): void {
		NexusInlinePromptController.get(editor)?.start();
	}
}

/**
 * Ctrl+K, and the one number in this file that had to be measured rather than reasoned about.
 *
 * Ctrl+K is the first half of every Ctrl+K chord this editor has, and the resolver takes the
 * highest-weighted binding whose first chord matches - so a single-key binding only ever fires if
 * it outweighs all of them. At `EditorContrib` and again at `WorkbenchContrib + 50` the key did
 * nothing at all in a running window, and the keybinding log said why: "From 104 keybinding
 * entries, awaiting 1 more chord(s) ... source: built-in extension vscode.git". A built-in
 * extension's keybindings weigh `BuiltinExtension`, which is more than either. Above
 * `ExternalExtension` no default outweighs this one; a keybinding the reader writes themselves
 * still does, since those are applied after the defaults whatever their weight.
 */
KeybindingsRegistry.registerKeybindingRule({
	id: 'nexus.inlinePrompt.start',
	weight: KeybindingWeight.ExternalExtension + 10,
	when: ContextKeyExpr.and(
		EditorContextKeys.editorTextFocus,
		EditorContextKeys.writable,
		// The setting itself, read as a context key. Off, this rule stops matching and the chords
		// underneath it come back - which is the whole reason the setting exists, since taking
		// Ctrl+K takes `Ctrl+K Ctrl+C`, `Ctrl+K Ctrl+F` and the rest with it.
		ContextKeyExpr.notEquals('config.nexusAi.inlinePrompt.useCtrlK', false)),
	primary: KeyMod.CtrlCmd | KeyCode.KeyK,
});

// Registered here rather than in the extension's package.json because a keybinding's `when` is
// resolved in the workbench, long before an extension is asked anything - but under the same
// `nexusAi` heading as every other setting in this product, so it is where a reader looks for it.
Registry.as<IConfigurationRegistry>(ConfigurationExtensions.Configuration).registerConfiguration({
	id: 'nexusAi',
	order: 100,
	title: localize('nexus.configuration', "Nexus AI"),
	type: 'object',
	properties: {
		'nexusAi.inlinePrompt.useCtrlK': {
			type: 'boolean',
			default: true,
			scope: ConfigurationScope.APPLICATION,
			description: localize('nexusAi.inlinePrompt.useCtrlK', "Open the Nexus AI prompt bar with Ctrl+K (Cmd+K on macOS) while the editor has focus. Ctrl+K is also the key every Ctrl+K chord starts with, so while this is on those chords do not fire in the editor. Ctrl+I opens the bar either way."),
		},
		'nexusAi.terminalPrompt.useCtrlK': {
			type: 'boolean',
			default: true,
			scope: ConfigurationScope.APPLICATION,
			description: localize('nexusAi.terminalPrompt.useCtrlK', "Open the Nexus AI command box with Ctrl+K (Cmd+K on macOS) while a terminal has focus. That key is not free: on macOS it is Clear the terminal, and on every platform it is the first key of the Ctrl+K Ctrl+I chord that focuses the hover. While this is on, neither of those fires in a terminal. Screen-reader mode is left alone either way, and Ctrl+I opens the box whatever this is set to."),
		},
	},
});

/**
 * How the extension hands over what it has written so far. One command per request rather than a
 * stream, because a command is the only channel there is - and the request's own id is what says
 * which editor it belongs to, since two files being worked on at once is ordinary.
 */
CommandsRegistry.registerCommand('nexus.inlinePrompt.progress', (_accessor, id: string, code: string) => {
	deliver(id, code);
});

/**
 * The bar opened over lines the extension chose, with a sentence it wrote, and sent: how a quick fix
 * on a problem reaches it. The file is opened - or brought forward where it already is - through
 * the editor service rather than looked for among the editors on screen, because a quick fix run
 * from the Problems panel is about a file that may be in a background tab or in none at all.
 * Answers whether the bar opened; where it did not, the bar or a notification has already said why.
 */
CommandsRegistry.registerCommand('nexus.inlinePrompt.ask', async (accessor, ask: INexusPromptAsk | undefined) => {
	if (!ask || typeof ask.resource !== 'string' || typeof ask.instruction !== 'string'
		|| typeof ask.startLine !== 'number' || typeof ask.endLine !== 'number') {
		return false;
	}
	// Taken before the await: an accessor is only good while the command is being invoked.
	const editorService = accessor.get(IEditorService);
	const notificationService = accessor.get(INotificationService);
	let resource: URI;
	try {
		resource = URI.parse(ask.resource, true);
	} catch {
		return false;
	}
	const pane = await editorService.openEditor({ resource, options: { revealIfOpened: true } });
	const editor = getCodeEditor(pane?.getControl());
	if (!editor || editor.getModel()?.uri.toString() !== resource.toString()) {
		// Gone, binary, or opened as something that is not a text editor: said rather than a click
		// that does nothing.
		notificationService.notify({
			severity: Severity.Info,
			message: localize('nexus.inlinePrompt.cannotOpen', "Nexus AI could not open {0} in a text editor to fix it.", resource.path.split('/').pop() ?? resource.toString()),
		});
		return false;
	}
	return NexusInlinePromptController.get(editor)?.ask(ask.startLine, ask.endLine, ask.instruction) ?? false;
});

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

let tasksWindow: NexusTasks | undefined;

// Answers `true` so the extension can tell a build with this window from one without and fall
// back to a quick pick there, the way the MCP window's open does.
CommandsRegistry.registerCommand('nexus.tasks.open', async accessor => {
	tasksWindow ??= accessor.get(IInstantiationService).createInstance(NexusTasks);
	await tasksWindow.show();
	return true;
});

CommandsRegistry.registerCommand('nexus.tasks.update', (accessor, state: INexusTasksState) => {
	if (tasksWindow?.isOpen) {
		tasksWindow.update(state);
	}
});

// The selected task in full, pushed beside the list on the same throttle as the list itself.
CommandsRegistry.registerCommand('nexus.tasks.detail', (accessor, detail: INexusTaskDetail) => {
	if (tasksWindow?.isOpen) {
		tasksWindow.updateDetail(detail);
	}
});

CommandsRegistry.registerCommand('nexus.tasks.close', () => {
	tasksWindow?.hide();
});

registerEditorContribution(NodeCodeController.ID, NodeCodeController, EditorContributionInstantiation.AfterFirstRender);
registerEditorContribution(NexusInlineEditController.ID, NexusInlineEditController, EditorContributionInstantiation.Lazy);
registerEditorContribution(NexusInlinePromptController.ID, NexusInlinePromptController, EditorContributionInstantiation.Lazy);
registerEditorAction(TurnSelectionIntoNodeAction);
registerEditorAction(ToggleNodeAction);
registerEditorAction(AcceptInlineEditAction);
registerEditorAction(RejectInlineEditAction);
registerEditorAction(StartInlinePromptAction);
registerTerminalContribution(NexusTerminalPromptController.ID, NexusTerminalPromptController, false);
