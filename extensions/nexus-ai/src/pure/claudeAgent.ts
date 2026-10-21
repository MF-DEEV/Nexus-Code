/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { claudeCounts, IClaudeEvent } from '../providers/cliProvider';
import { CompletionStats } from '../providers/modelProvider';
import { DELEGATE_TOOL } from './tasks/delegation';

/**
 * Agent mode on a Claude Code subscription, answered in the panel.
 *
 * Claude Code is an agent of its own, so it cannot drive the panel's tool loop - but it does not
 * need to. Run headless (`-p`) it does the work itself and says what it is doing on stream-json,
 * which the panel draws as it draws its own agent; and every action that needs the reader's leave
 * it asks for through `--permission-prompt-tool`, a tool on an MCP server the extension serves,
 * which the panel answers with the same Allow / Deny card it shows for any other tool. Measured on
 * claude 2.1.306: the tool is called with `{ tool_name, input, tool_use_id }` before the action
 * runs, `allow` lets it run, `deny` comes back to the model as that tool's error, and a run resumed
 * with `--resume` remembers what the last one was told.
 */

/** The MCP server's name as Claude Code is given it, and the tool on it, as Claude Code spells it. */
export const APPROVAL_SERVER = 'nexus';
export const APPROVAL_TOOL = 'approve';

export interface ClaudeAgentLaunch {
	readonly model: string;
	/** The session's id: made up for the first question of a conversation, resumed for the rest. */
	readonly session: string;
	readonly resume: boolean;
	/** Where the MCP config naming the approval server was written. */
	readonly mcpConfig: string;
}

/**
 * The arguments, the question going on stdin as a stream-json user message (`claudeInput`), which
 * is the one way to hand Claude Code the bytes of a picture. `--permission-mode default` is said out loud rather
 * than left to the reader's own settings, where `auto` or `bypassPermissions` would mean no action
 * ever reached the card - and so no checkpoint was ever taken before a file was changed. Their own
 * allow rules still hold; those are decisions the reader already made.
 *
 * A resumed session is forked, so each answer has a session of its own and the one it grew from is
 * left as it was. Without it, asking again resumed a session that still held the answer the reader
 * had just rejected (measured: a fork told "apple" left its parent knowing only "banana").
 */
export function claudeAgentArgs(launch: ClaudeAgentLaunch): string[] {
	return [
		'-p',
		'--input-format', 'stream-json',
		'--output-format', 'stream-json',
		'--include-partial-messages',
		'--verbose',
		'--permission-mode', 'default',
		'--mcp-config', launch.mcpConfig,
		'--permission-prompt-tool', `mcp__${APPROVAL_SERVER}__${APPROVAL_TOOL}`,
		'--model', launch.model,
		...(launch.resume ? ['--resume', launch.session, '--fork-session'] : ['--session-id', launch.session]),
	];
}

/**
 * Markers a Claude Code session leaves in the environment of what it starts. An editor launched from
 * inside one hands them on, and Claude Code run with them takes itself for that session's child:
 * measured, it said "Transcript saving is off - inherited CLAUDE_CODE_CHILD_SESSION marker", and a
 * session not saved cannot be resumed. The reader's own settings (`CLAUDE_CODE_USE_BEDROCK` and the
 * like) are not markers and are kept.
 */
const SESSION_MARKERS = ['CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_EXECPATH'];

/**
 * The environment Claude Code is run in: this one without another session's markers, and with an
 * MCP tool allowed to take a day. The approval tool returns when the reader answers, and Claude Code
 * otherwise gives up on a tool after about a minute - measured, a card left for two and a half was
 * a write that "timed out" and a model trying again.
 */
export function claudeAgentEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
	const kept: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (value !== undefined && !SESSION_MARKERS.includes(key)) {
			kept[key] = value;
		}
	}
	kept['MCP_TOOL_TIMEOUT'] = String(24 * 60 * 60 * 1000);
	return kept;
}

/** The MCP config that names the approval server: on this machine, behind a token made per window. */
export function approvalConfig(port: number, token: string): string {
	return JSON.stringify({ mcpServers: { [APPROVAL_SERVER]: { type: 'http', url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: `Bearer ${token}` } } } });
}

/** What the approval tool answers, as Claude Code reads it: JSON in the tool's text. */
export function approvalReply(allowed: boolean, input: Record<string, unknown>): string {
	return JSON.stringify(allowed
		? { behavior: 'allow', updatedInput: input }
		: { behavior: 'deny', message: 'The reader declined this in the Nexus panel. Do not try it another way; say what you would have done and ask how to go on.' });
}

/** One action Claude Code took, from the moment it asked to the moment it was told how it went. */
export interface ClaudeToolUse {
	readonly id: string;
	readonly name: string;
	readonly input: Record<string, unknown>;
}

export interface ClaudeAgentHooks {
	text(delta: string): void;
	thought(delta: string): void;
	started(use: ClaudeToolUse): void;
	ended(id: string, ok: boolean, output: string): void;
}

interface IAgentEvent extends Omit<IClaudeEvent, 'message'> {
	readonly session_id?: string;
	/** On a `result` that failed before the model was asked, such as a session that is gone. */
	readonly errors?: readonly unknown[];
	readonly message?: {
		readonly content?: ReadonlyArray<{
			readonly type?: string;
			readonly text?: string;
			readonly id?: string;
			readonly name?: string;
			readonly input?: Record<string, unknown>;
			readonly tool_use_id?: string;
			readonly is_error?: boolean;
			readonly content?: string | ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
		}> | string;
	};
}

/**
 * Claude Code's stream-json, read for an agent run rather than for one answer.
 *
 * Text arrives as `text_delta`s and is passed on as it comes. A run is several messages - words,
 * a tool, more words - so a message's first words after earlier ones are set off by a blank line,
 * or the paragraphs either side of a tool run together. The finished `assistant` message is read
 * only for its `tool_use` parts (its words were the deltas already), and the `user` message that
 * follows for the `tool_result` that says how each went. The `result` envelope ends it: the
 * session's id, what it cost, and - with `is_error` - why it failed, which this tool says here and
 * never on stderr.
 */
export class ClaudeAgentReader {
	session: string | undefined;
	failure = '';
	stats: CompletionStats | undefined;
	private wrote = false;
	private parted = false;
	/** The last line that was not JSON, which is where some failures are said (a missing session). */
	private plain = '';

	constructor(private readonly hooks: ClaudeAgentHooks) { }

	line(text: string): void {
		const trimmed = text.trim();
		if (!trimmed.startsWith('{')) {
			this.plain = trimmed || this.plain;
			return;
		}
		let event: IAgentEvent;
		try {
			event = JSON.parse(trimmed) as IAgentEvent;
		} catch {
			return;
		}
		if (event.session_id) {
			this.session = event.session_id;
		}
		if (event.type === 'stream_event') {
			const inner = event.event;
			if (inner?.type === 'message_start') {
				this.parted = this.wrote;
			} else if (inner?.type === 'content_block_delta' && inner.delta?.type === 'text_delta' && inner.delta.text) {
				this.hooks.text(`${this.parted ? '\n\n' : ''}${inner.delta.text}`);
				this.parted = false;
				this.wrote = true;
			} else if (inner?.type === 'content_block_delta' && inner.delta?.type === 'thinking_delta' && inner.delta.thinking) {
				this.hooks.thought(inner.delta.thinking);
			}
			return;
		}
		const parts = Array.isArray(event.message?.content) ? event.message.content : [];
		if (event.type === 'assistant') {
			for (const part of parts) {
				if (part.type === 'tool_use' && part.id && part.name) {
					this.hooks.started({ id: part.id, name: part.name, input: part.input ?? {} });
				}
			}
			return;
		}
		if (event.type === 'user') {
			for (const part of parts) {
				if (part.type === 'tool_result' && part.tool_use_id) {
					const said = typeof part.content === 'string' ? part.content : (part.content ?? []).map((one: { readonly text?: string }) => one.text ?? '').join('\n');
					this.hooks.ended(part.tool_use_id, part.is_error !== true, said);
				}
			}
			return;
		}
		if (event.type === 'result') {
			this.stats = claudeCounts({ usage: event.usage, total_cost_usd: event.total_cost_usd, modelUsage: event.modelUsage }) ?? this.stats;
			if (event.is_error) {
				const listed = (event.errors ?? []).filter((one): one is string => typeof one === 'string' && one.trim().length > 0).join(' ');
				this.failure = typeof event.result === 'string' && event.result.trim() ? event.result : listed || this.plain || 'Claude Code stopped without saying why.';
			}
		}
	}
}

/**
 * Whether a run failed because the session it resumed is gone - a `~/.claude` cleared, a conversation
 * carried to another machine. Measured: Claude Code says so on stderr and in the `errors` of an
 * `is_error` envelope that has no `result`, and that is where the reader takes it from. Such a conversation starts a session of its own rather
 * than failing the same way on every question after.
 */
export function sessionGone(failure: string | undefined): boolean {
	return /No conversation found with session ID/i.test(failure ?? '');
}

/** The tools that change a file, and the argument that names it. */
const WRITES: Readonly<Record<string, string>> = { Edit: 'file_path', MultiEdit: 'file_path', Write: 'file_path', NotebookEdit: 'notebook_path' };

/** The file a tool is about to change, where it is one that changes a file. */
export function fileChangedBy(use: { readonly name: string; readonly input: Record<string, unknown> }): string | undefined {
	const key = WRITES[use.name];
	const value = key ? use.input[key] : undefined;
	return typeof value === 'string' && value ? value : undefined;
}

/**
 * What a step in the trail says about one of Claude Code's tools, in the words the panel's own agent
 * uses for the same thing. A path inside the workspace is shown relative to it.
 */
export function claudeStepLabel(use: { readonly name: string; readonly input: Record<string, unknown> }, root: string, done: boolean): string {
	const text = (key: string) => {
		const value = use.input[key];
		return typeof value === 'string' ? value : '';
	};
	// Compared with forward slashes, so a Windows path is shown relative to its folder as well.
	const base = root.replace(/\\/g, '/');
	const shown = (path: string) => {
		const forward = path.replace(/\\/g, '/');
		return base && forward.toLowerCase().startsWith(`${base.toLowerCase()}/`) ? forward.slice(base.length + 1) : path;
	};
	const line = (value: string) => value.split('\n')[0].slice(0, 80);
	switch (use.name) {
		case 'Read': return `${done ? 'Read' : 'Reading'} ${shown(text('file_path'))}`;
		case 'Edit': case 'MultiEdit': case 'Write': case 'NotebookEdit':
			return `${done ? 'Changed' : 'Changing'} ${shown(fileChangedBy(use) ?? '')}`;
		case 'Bash': return `${done ? 'Ran' : 'Running'} \`${line(text('command'))}\``;
		case 'Grep': return `${done ? 'Searched for' : 'Searching for'} \`${line(text('pattern'))}\``;
		case 'Glob': return `${done ? 'Listed' : 'Listing'} ${line(text('pattern'))}`;
		case 'WebFetch': return `${done ? 'Fetched' : 'Fetching'} ${line(text('url'))}`;
		case 'WebSearch': return `${done ? 'Searched the web for' : 'Searching the web for'} ${line(text('query'))}`;
		case 'TodoWrite': return done ? 'Updated its plan' : 'Updating its plan';
		case 'Task': case 'Agent': return `${done ? 'Asked a helper' : 'Asking a helper'}: ${line(text('description'))}`;
		// A background task's own delegation tool, served to it on the approval server.
		case `mcp__${APPROVAL_SERVER}__${DELEGATE_TOOL}`: return `${done ? 'Handed work to' : 'Handing work to'} ${line(text('agent'))}`;
		default: return `${done ? 'Used' : 'Using'} ${use.name}`;
	}
}
