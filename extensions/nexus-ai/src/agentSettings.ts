/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What the agent is allowed and how far it may go, read from Settings.
//
// These reads used to live in the panel, which was the only thing that ran an agent. A task in
// the background runs one too, against the same settings, and a second copy of eight `get` calls
// is a second set of fallbacks to drift from the manifest - `settings.test.ts` explains why a
// fallback beside a read is a lie the moment it disagrees with the declared default. So the reads
// are here once, and both callers are handed the same object.
//
// Read at the moment they are needed rather than held: letting a command through by remembering
// its prefix has to take effect on the next command, not the next window.

import * as vscode from 'vscode';
import type { ToolSettings } from './agent/toolRunner';
import { DEFAULT_ALLOWED, prefixOf } from './pure/commandSafety';

/** What the tools read, plus the two numbers the loop around them reads. */
export interface AgentSettings extends ToolSettings {
	/** How many rounds a run may take before it is told to stop and say where it got to. */
	readonly maxSteps: number;
	/** Whether the loop runs the project's tests after a series of changes and reads the result. */
	readonly runTests: boolean;
	/** Whether it asks once for a test of a change that has none. */
	readonly writeTests: boolean;
	/**
	 * The command somebody typed into settings, which wins over anything a file says. Empty is the
	 * ordinary case: the command is then the project's own `AGENTS.md`, or what they were asked.
	 */
	readonly testCommand: string;
	/**
	 * How much the model is asked to hold at once. A ceiling the model's own limit still applies
	 * to, and a correctness setting rather than a tuning knob: Ollama's default drops everything
	 * past it without a word, which for an edit means quoting a file the model was never shown.
	 */
	readonly contextWindow: number;
}

/** The agent settings as they are now. Every fallback here is the default the manifest declares. */
export function readAgentSettings(): AgentSettings {
	const settings = vscode.workspace.getConfiguration('nexusAi');
	return {
		allowedCommands: settings.get<string[]>('agent.allowedCommands', [...DEFAULT_ALLOWED]),
		commandTimeoutMs: settings.get<number>('agent.commandTimeoutMs', 180000),
		searchLimit: settings.get<number>('agent.searchLimit', 4000),
		// The same setting the composer's `@codebase` spends, because it is the same search
		// answering the same kind of question. A second knob would be a second thing to get wrong,
		// and no reason has turned up to set them apart.
		codebaseHits: settings.get<number>('index.hits', 8),
		problems: settings.get<boolean>('agent.problems', true),
		runTests: settings.get<boolean>('agent.runTests', true),
		writeTests: settings.get<boolean>('agent.writeTests', false),
		testCommand: settings.get<string>('agent.testCommand', ''),
		problemsWaitMs: settings.get<number>('agent.problemsWaitMs', 1500),
		maxSteps: settings.get<number>('agent.maxSteps', 25),
		contextWindow: settings.get<number>('contextWindow', 16384),
	};
}

/**
 * Remembers a command's prefix so the same kind of command runs by itself next time. Written to
 * the workspace, not the machine: `npm test` being safe here says nothing about anywhere else.
 */
export async function allowCommandPrefix(command: string): Promise<void> {
	const prefix = prefixOf(command);
	if (!prefix) {
		return;
	}
	const settings = vscode.workspace.getConfiguration('nexusAi');
	const allowed = settings.get<string[]>('agent.allowedCommands', [...DEFAULT_ALLOWED]);
	if (allowed.includes(prefix)) {
		return;
	}
	const target = vscode.workspace.workspaceFolders?.length
		? vscode.ConfigurationTarget.Workspace
		: vscode.ConfigurationTarget.Global;
	await settings.update('agent.allowedCommands', [...allowed, prefix], target);
}
