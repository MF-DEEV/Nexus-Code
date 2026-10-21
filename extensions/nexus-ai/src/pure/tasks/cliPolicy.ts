/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'path';
import { judgeCommand } from '../commandSafety';
import { judgeAgentWrite } from '../safety';
import { APPROVAL_SERVER } from '../claudeAgent';
import { DELEGATE_TOOL } from './delegation';
import { QuestionKind } from './taskState';

// What a background task lets Claude Code do without asking.
//
// In the panel every action Claude Code asks about goes to a card, because the reader is there to
// answer it. A task runs while the reader is doing something else, so a card for every Read and
// every edit would be a task that waits all afternoon for nothing. The task's own loop already has
// rules for exactly this (`WorktreeTools`): a write inside the copy that the write guard passes goes
// ahead, a command on the reader's allowed list runs, anything else is a row with Allow / Deny on
// it, and something that would reach outside the copy is refused. These are the same rules, put to
// Claude Code's tool names.
//
// The copy is a worktree, so nothing here touches the reader's own files whatever is allowed: git is
// the way back, and Apply is still a separate decision. What must still be asked about is what
// reaches past the copy - a command, the network, a file outside it.

/** What becomes of one action Claude Code asked to take. */
export type ClaudeVerdict =
	| { readonly verdict: 'allow' }
	| { readonly verdict: 'deny'; readonly because: string }
	| {
		readonly verdict: 'ask';
		readonly kind: QuestionKind;
		/** What it wants to do, as the row says it after "wants to". */
		readonly what: string;
		readonly because: string;
		readonly offerAlways: boolean;
		/** What an "Always" is remembered under for the rest of the task. */
		readonly key: string;
	};

/** What the caller knows about the file a write would change, which this module cannot look at. */
export interface WriteFacts {
	/** The path relative to the copy, or undefined where it is outside it. */
	readonly inside: string | undefined;
	readonly creating: boolean;
	/** How many lines the write takes out: an edit's `old_string`, or the file it replaces. */
	readonly removed: number;
}

/** The tools that only read. Inside the copy they need nobody's leave; outside it they are asked about. */
const READS: Readonly<Record<string, string>> = { Read: 'file_path', NotebookRead: 'notebook_path', Grep: 'path', Glob: 'path', LS: 'path' };

/** The tools that change a file, and the argument naming it. */
const WRITES: Readonly<Record<string, string>> = { Edit: 'file_path', MultiEdit: 'file_path', Write: 'file_path', NotebookEdit: 'notebook_path' };

/** What Claude Code does inside itself: planning, and helpers whose every action is asked about in turn. */
const OWN = new Set(['TodoWrite', 'Task', 'Agent', 'ExitPlanMode', 'BashOutput', 'KillShell', 'KillBash']);

function text(input: Record<string, unknown>, key: string): string {
	const value = input[key];
	return typeof value === 'string' ? value : '';
}

/**
 * Where `file` falls, relative to the copy, or undefined outside it. The copy is named by every path
 * it is known by - its real one first, since Claude Code names files by that, and the one it was
 * reached through - and the copy itself is inside it (`.`): a search of the whole worktree is a
 * search of the copy, not a read outside it.
 */
export function insideRoot(roots: readonly string[], file: string): string | undefined {
	for (const base of new Set(roots)) {
		const relative = path.relative(base, path.resolve(base, file));
		if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
			return relative ? relative.split(path.sep).join('/') : '.';
		}
	}
	return undefined;
}

/** The file a tool names, where it names one. */
export function pathOf(name: string, input: Record<string, unknown>): string | undefined {
	const own = (table: Readonly<Record<string, string>>) => Object.prototype.hasOwnProperty.call(table, name) ? table[name] : undefined;
	const key = own(READS) ?? own(WRITES);
	const value = key ? text(input, key) : '';
	return value || undefined;
}

/** Whether a tool changes a file. */
export function writes(name: string): boolean {
	return Object.prototype.hasOwnProperty.call(WRITES, name);
}

/** How many lines an edit says it takes out, where it says. */
export function linesTakenOut(name: string, input: Record<string, unknown>): number | undefined {
	const count = (value: string) => value ? value.split('\n').length : 0;
	if (name === 'Edit') {
		return count(text(input, 'old_string'));
	}
	if (name === 'MultiEdit' && Array.isArray(input['edits'])) {
		return (input['edits'] as ReadonlyArray<Record<string, unknown>>).reduce((sum, one) => sum + count(text(one, 'old_string')), 0);
	}
	return undefined;
}

/**
 * The verdict on one action. `inside` says where a named path falls, relative to the copy, or
 * undefined outside it; `write` is asked only for a tool that changes a file.
 */
export function judgeClaudeAction(
	request: { readonly tool_name: string; readonly input: Record<string, unknown> },
	facts: {
		readonly allowedCommands: readonly string[];
		readonly inside: (path: string) => string | undefined;
		readonly write: () => WriteFacts;
		/** Started as an agent whose tools that write were taken away. */
		readonly readOnly?: boolean;
	},
): ClaudeVerdict {
	const name = request.tool_name;
	const input = request.input;

	// Claude Code's own planning, and the task's own delegation tool, which is served by this task
	// and holds its helper to the same rules.
	if (OWN.has(name) || name === `mcp__${APPROVAL_SERVER}__${DELEGATE_TOOL}`) {
		return { verdict: 'allow' };
	}

	if (Object.prototype.hasOwnProperty.call(READS, name)) {
		const named = pathOf(name, input);
		if (named === undefined || facts.inside(named) !== undefined) {
			return { verdict: 'allow' };
		}
		return { verdict: 'ask', kind: 'read', what: named, because: 'it is outside the copy of the repository this task works in', offerAlways: false, key: `${name}:${named}` };
	}

	if (writes(name)) {
		if (facts.readOnly) {
			return { verdict: 'deny', because: 'This agent is read-only: it may read and run commands, and it changes no file.' };
		}
		const write = facts.write();
		if (write.inside === undefined) {
			return { verdict: 'deny', because: 'A background task changes files only inside its own copy of the repository.' };
		}
		const guard = judgeAgentWrite(write.inside, write.removed, write.creating);
		if (guard.verdict === 'apply') {
			return { verdict: 'allow' };
		}
		if (guard.verdict === 'refuse') {
			return { verdict: 'deny', because: guard.because };
		}
		const kind: QuestionKind = write.creating ? 'create' : name === 'Write' ? 'replace' : 'change';
		return { verdict: 'ask', kind, what: write.inside, because: guard.because, offerAlways: false, key: `${name}:${write.inside}` };
	}

	if (name === 'Bash') {
		const command = text(input, 'command');
		const judged = judgeCommand(command, facts.allowedCommands);
		if (judged.verdict === 'run') {
			return { verdict: 'allow' };
		}
		if (judged.verdict === 'refuse') {
			return { verdict: 'deny', because: `That command was refused and did not run: ${judged.because}.` };
		}
		return { verdict: 'ask', kind: 'command', what: command, because: judged.because, offerAlways: true, key: `Bash:${command}` };
	}

	if (name === 'WebFetch') {
		const url = text(input, 'url');
		return { verdict: 'ask', kind: 'fetch', what: url, because: 'it reaches the network', offerAlways: true, key: `WebFetch:${hostOf(url)}` };
	}
	if (name === 'WebSearch') {
		return { verdict: 'ask', kind: 'use', what: `a web search for "${text(input, 'query')}"`, because: 'it reaches the network', offerAlways: true, key: 'WebSearch' };
	}
	return { verdict: 'ask', kind: 'use', what: name, because: 'it is a tool this task has no rule for', offerAlways: true, key: name };
}

function hostOf(url: string): string {
	return /^[a-z][a-z0-9+.-]*:\/\/(?<host>[^/?#]+)/i.exec(url)?.groups?.host ?? url;
}
