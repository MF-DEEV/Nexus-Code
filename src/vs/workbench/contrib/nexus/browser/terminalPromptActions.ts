/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { localize2 } from '../../../../nls.js';
import { MenuId } from '../../../../platform/actions/common/actions.js';
import { CommandsRegistry } from '../../../../platform/commands/common/commands.js';
import { ContextKeyExpr } from '../../../../platform/contextkey/common/contextkey.js';
import { KeybindingsRegistry, KeybindingWeight } from '../../../../platform/keybinding/common/keybindingsRegistry.js';
import { CONTEXT_ACCESSIBILITY_MODE_ENABLED } from '../../../../platform/accessibility/common/accessibility.js';
import { registerActiveInstanceAction } from '../../terminal/browser/terminalActions.js';
import { TerminalContextKeys } from '../../terminal/common/terminalContextKey.js';
import { TerminalContextMenuGroup } from '../../terminal/browser/terminalMenus.js';
import { deliverCommand, NEXUS_TERMINAL_PROMPT_FOCUS, NexusTerminalPromptController } from './terminalPrompt.js';

// NEXUS PATCH: how the box over a terminal is opened.
//
// **Ctrl+I is free and Ctrl+K is not, and the two are bound differently because of it.**
//
// Ctrl+I is upstream's own key for this gesture, and in this fork nothing answers to it: the action
// that has it is preconditioned on `ChatContextKeys.enabled` and `hasChatAgent`, both of which are
// false in a build with the chat agent removed. So it is bound plainly.
//
// Ctrl+K is the key people reach for, and in a terminal it is already spoken for twice. On macOS
// `Cmd+K` is **Clear**, registered at `WorkbenchContrib + 1` with a comment in upstream saying the
// weight is deliberately above workbench so that chords registered later cannot take it. And
// **everywhere**, on every platform, `Ctrl+K Ctrl+I` is Focus Hover. Taking the key outweighs both,
// so it costs Clear on macOS *and* the hover chord on all three - which is why the setting exists
// and why its description names both. Off, they come back and Ctrl+I still opens the box.
//
// The weight is `ExternalExtension + 10`, which is what the bar in a file already uses and was
// measured there: above it no default outweighs this one, and a keybinding the reader writes
// themselves still does, since those are applied after the defaults whatever their weight. Measured
// again here rather than assumed: in a running build the command palette showed this action
// carrying ⌘K, and pressing it in a focused terminal opened the box and cleared nothing.
//
// **Accessibility mode is carved out, and that carve-out is copied from upstream rather than
// invented.** Upstream's own Clear excludes `CONTEXT_ACCESSIBILITY_MODE_ENABLED` from its Cmd+K
// binding with the comment "chords include important screen reader keybindings such as cmd+k,
// cmd+i to show the hover". Taking the key back in exactly the mode upstream freed it for would
// undo that for the readers who need it most, and they have no way to know why the hover stopped
// working. Ctrl+I still opens the box there.

/** Where a terminal can answer at all: focused, and not with the box's own text field focused. */
const IN_A_TERMINAL = ContextKeyExpr.and(TerminalContextKeys.focus, NEXUS_TERMINAL_PROMPT_FOCUS.negate());

registerActiveInstanceAction({
	id: 'nexus.terminalPrompt.start',
	title: localize2('nexus.terminalPrompt.start', "Write a Command with Nexus AI…"),
	// Said rather than defaulted: `registerTerminalAction` fills in the Terminal category, and in
	// the palette that read "Terminal: Write a Command with Nexus AI…" while every other command in
	// this product reads "Nexus AI: …". Found by looking at the palette in a running window.
	category: localize2('nexus.category', "Nexus AI"),
	f1: true,
	keybinding: {
		primary: KeyMod.CtrlCmd | KeyCode.KeyI,
		when: IN_A_TERMINAL,
		// Above upstream's own inline chat binding on the same key, which is dead in this fork but
		// still registered - and a dead binding still wins a tie.
		weight: KeybindingWeight.ExternalExtension + 10,
	},
	menu: {
		id: MenuId.TerminalInstanceContext,
		group: TerminalContextMenuGroup.Chat,
		// The extension contributes two more items into this same group from its manifest, at `@2`
		// and `@3`. Two registries writing the same group and the same order leaves the order
		// between them unspecified, which is a menu that reshuffles itself between builds.
		order: 1,
	},
	run: instance => NexusTerminalPromptController.get(instance)?.start(),
});

KeybindingsRegistry.registerKeybindingRule({
	id: 'nexus.terminalPrompt.start',
	weight: KeybindingWeight.ExternalExtension + 10,
	when: ContextKeyExpr.and(
		IN_A_TERMINAL,
		// The setting itself, read as a context key: a keybinding's `when` is resolved in the
		// workbench, long before an extension is asked anything. Off, this rule stops matching and
		// Clear and the hover chord come back.
		ContextKeyExpr.notEquals('config.nexusAi.terminalPrompt.useCtrlK', false),
		CONTEXT_ACCESSIBILITY_MODE_ENABLED.negate()),
	primary: KeyMod.CtrlCmd | KeyCode.KeyK,
});

/**
 * How the extension hands over what it has written so far.
 *
 * One command per request rather than a stream, because a command is the only channel there is -
 * and the request's own id is what says which terminal it belongs to, since two of them being
 * worked in at once is ordinary.
 */
CommandsRegistry.registerCommand('nexus.terminalPrompt.progress', (_accessor, id: string, command: string, runnable: boolean) => {
	deliverCommand(id, command, runnable === true);
});
