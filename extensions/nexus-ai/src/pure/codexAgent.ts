/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CompletionStats } from '../providers/modelProvider';
import { addUsage } from './usage';

/**
 * A background task on a Codex subscription: `codex exec` headless in the task's worktree.
 *
 * Codex is an agent of its own, as Claude Code is, and says what it is doing on `--json`: one
 * `item.started` and one `item.completed` per action (`command_execution` with its command, output
 * and exit code; `file_change` with the paths), `agent_message` for its words and `turn.completed`
 * for the tokens. Measured on codex-cli 0.163.0.
 *
 * What it cannot do is ask. `exec` has no permission-prompt tool, so a task on it cannot put a
 * question on its row; instead it runs in Codex's own sandbox, said out loud on every run rather
 * than left to the reader's config: `workspace-write` (the worktree and the temporary folders, and
 * nothing else - measured, `echo x > ~/file` was "operation not permitted", and `.git` of the
 * repository the worktree belongs to is outside it, so it cannot commit, which is the task's to do)
 * or `read-only` for an agent whose tools that write were taken away; no network; never an approval
 * to wait for. Whatever the sandbox refuses comes back to the model as that command's failure.
 */

export interface CodexLaunch {
	/** As Codex names it: `gpt-5.6-luna`. */
	readonly model: string;
	/** The thread the next question resumes; a new one where absent. */
	readonly thread?: string;
	readonly readOnly: boolean;
	/**
	 * The repository the worktree belongs to, by its real path. A `workspace-write` run otherwise
	 * writes `[projects."<it>"] trust_level = "trusted"` into the reader's own `~/.codex/config.toml`,
	 * even with that file not read (measured, once per repository: a worktree is filed under its main
	 * checkout); said trusted for this run instead, the file is left alone.
	 */
	readonly trustRoot?: string;
}

/**
 * Codex's own ways off the machine besides a command, each measured reaching PyPI from a sandbox
 * whose commands had no network: `codex_apps` (the ChatGPT connectors, with a web search of their
 * own), the reader's plugins, and the browser and computer it can drive. Its `web_search` tool is
 * the fifth, turned off by `web_search=disabled`; the reader's MCP servers the sixth, which no `-c`
 * empties (`mcp_servers={}` left them running), so the reader's config is not read at all.
 */
const OFF = ['apps', 'plugins', 'browser_use', 'browser_use_external', 'computer_use', 'in_app_browser'];

/**
 * The arguments, the question going on stdin (`-`). The sandbox is set with `-c` rather than
 * `--sandbox` because `exec resume` takes no `--sandbox`, and the same words on both keep a resumed
 * turn exactly as fenced in as the first. The values are bare words, which Codex reads as the
 * string they are where they are not TOML: a `"` is what cmd.exe would act on, and on Windows the
 * npm shim is started through it.
 */
export function codexAgentArgs(launch: CodexLaunch): string[] {
	const fenced = [
		'--json',
		'--ignore-user-config',
		...OFF.flatMap(feature => ['--disable', feature]),
		'--model', launch.model,
		'-c', `sandbox_mode=${launch.readOnly ? 'read-only' : 'workspace-write'}`,
		'-c', 'sandbox_workspace_write.network_access=false',
		'-c', 'web_search=disabled',
		'-c', 'approval_policy=never',
		// A TOML literal string, single-quoted because a `"` is what cmd.exe acts on; one that holds a
		// `'` cannot be written so and is left to Codex.
		...(launch.trustRoot && !launch.trustRoot.includes('\'') ? ['-c', `projects={'${launch.trustRoot}'={trust_level='trusted'}}`] : []),
	];
	return launch.thread ? ['exec', 'resume', ...fenced, launch.thread, '-'] : ['exec', ...fenced, '-'];
}

/** One action as Codex reports it. */
export interface CodexItem {
	readonly id: string;
	readonly type: string;
	readonly text?: string;
	readonly command?: string;
	readonly aggregated_output?: string;
	readonly exit_code?: number | null;
	readonly status?: string;
	readonly changes?: readonly { readonly path: string; readonly kind?: string }[];
	readonly query?: string;
	readonly server?: string;
	readonly tool?: string;
	readonly message?: string;
}

export interface CodexAgentHooks {
	started(item: CodexItem): void;
	ended(item: CodexItem): void;
	/** A whole message: Codex prints its words once each, finished, and no deltas. */
	text(said: string): void;
}

interface ICodexAgentEvent {
	readonly type?: string;
	readonly thread_id?: string;
	readonly item?: Partial<CodexItem>;
	readonly message?: string;
	readonly error?: { readonly message?: string };
	readonly usage?: {
		readonly input_tokens?: number;
		readonly output_tokens?: number;
		readonly cached_input_tokens?: number;
		readonly cache_write_input_tokens?: number;
	};
}

/** Items that are not actions: the words, the thinking, and the warnings Codex files as items. */
const NOT_ACTIONS = new Set(['agent_message', 'reasoning', 'error']);

/**
 * The service's own sentence out of what Codex prints for a failed request, which is that request's
 * whole JSON body as a string: `{"type":"error","status":400,"error":{"message":"…"}}`.
 */
export function codexFailureOf(message: string): string {
	try {
		const body = JSON.parse(message) as { readonly error?: { readonly message?: string }; readonly message?: string };
		return body.error?.message || body.message || message;
	} catch {
		return message;
	}
}

/**
 * `codex exec --json`, read into actions, words, the thread's id, tokens and why it failed.
 *
 * Two things it prints are not what they look like. `turn.completed` carries the **thread's**
 * running total, not the turn's (codex 0.163.0, `usage_from_last_total`; measured, a resumed turn
 * reported 36725 input tokens after a first turn of 18354) - `turnUsage` takes the turn's own out of
 * it. And a top-level `error` is also what a request that is about to be retried prints
 * ("Reconnecting... 1/5"), after which the turn goes on and completes: it is the failure only of a
 * turn that never completed.
 */
export class CodexAgentReader {
	thread: string | undefined;
	stats: CompletionStats | undefined;
	private failed = '';
	private warned = '';
	private completed = false;

	get failure(): string {
		return this.failed || (this.completed ? '' : this.warned);
	}

	constructor(private readonly hooks: CodexAgentHooks) { }

	line(text: string): void {
		const trimmed = text.trim();
		if (!trimmed.startsWith('{')) {
			return;
		}
		let event: ICodexAgentEvent;
		try {
			event = JSON.parse(trimmed) as ICodexAgentEvent;
		} catch {
			return;
		}
		if (event.type === 'thread.started' && event.thread_id) {
			this.thread = event.thread_id;
			return;
		}
		const item = event.item;
		if ((event.type === 'item.started' || event.type === 'item.completed') && item?.id && item.type) {
			const whole = item as CodexItem;
			if (item.type === 'agent_message') {
				if (event.type === 'item.completed' && item.text?.trim()) {
					this.hooks.text(item.text);
				}
			} else if (!NOT_ACTIONS.has(item.type)) {
				if (event.type === 'item.started') {
					this.hooks.started(whole);
				} else {
					this.hooks.ended(whole);
				}
			}
			return;
		}
		// One per turn, tokens and no price: what it cost the plan is not something Codex says.
		if (event.type === 'turn.completed') {
			this.completed = true;
		}
		if (event.type === 'turn.completed' && event.usage) {
			this.stats = addUsage(this.stats, {
				promptTokens: event.usage.input_tokens,
				replyTokens: event.usage.output_tokens,
				...(event.usage.cached_input_tokens ? { cachedPromptTokens: event.usage.cached_input_tokens } : {}),
				...(event.usage.cache_write_input_tokens ? { cacheWriteTokens: event.usage.cache_write_input_tokens } : {}),
				requests: 0,
			});
			return;
		}
		if (event.type === 'turn.failed' && event.error?.message) {
			this.failed = codexFailureOf(event.error.message);
			return;
		}
		if (event.type === 'error' && event.message) {
			this.warned = codexFailureOf(event.message);
		}
	}
}

/**
 * A turn's own tokens, out of the thread's total its `turn.completed` reported and the total the
 * turns before it on the same thread came to. A turn that was stopped before it completed reported
 * nothing, so what it used is counted with the next one - spent all the same.
 */
export function turnUsage(total: CompletionStats | undefined, before: CompletionStats | undefined): CompletionStats | undefined {
	if (!total || !before) {
		return total;
	}
	const keys = ['promptTokens', 'cachedPromptTokens', 'cacheWriteTokens', 'replyTokens'] as const;
	const own: { -readonly [K in keyof CompletionStats]: CompletionStats[K] } = { ...total };
	for (const key of keys) {
		if (total[key] !== undefined) {
			own[key] = Math.max(0, total[key]! - (before[key] ?? 0));
		}
	}
	return own;
}

/**
 * What Codex says on stderr where it fails before printing an event - a thread that is gone, a flag
 * it does not know - out of everything else it writes there: its MCP servers' sign-in complaints,
 * "Reading additional input from stdin...". Its own `Error:` line where there is one, else the end.
 */
export function codexStderrFailure(lines: readonly string[]): string {
	const said = lines.join('').split('\n').map(one => one.trim()).filter(Boolean);
	const error = [...said].reverse().find(one => one.startsWith('Error:'));
	return error ? error.slice('Error:'.length).trim() : said.slice(-3).join(' ');
}

/**
 * Whether a run failed because the thread it resumed is gone - a `~/.codex` cleared, a task carried
 * to another machine. Measured: "thread/resume failed: no rollout found for thread id …". Such a
 * task starts a thread of its own rather than failing the same way on every turn after.
 */
export function threadGone(failure: string | undefined): boolean {
	return /no rollout found for thread id/i.test(failure ?? '');
}

/**
 * The command a shell was asked to run, out of the wrapper Codex runs every command in:
 * `/bin/zsh -lc "git status"` is `git status`.
 */
export function unwrapShell(command: string): string {
	const wrapped = /^\S*?(?:ba|z)?sh(?:\.exe)?\s+-l?c\s+(?<quote>['"])(?<inner>[\s\S]*)\k<quote>$/.exec(command.trim());
	const inner = wrapped?.groups?.['inner'];
	if (inner === undefined) {
		return command.trim();
	}
	return wrapped?.groups?.['quote'] === '"' ? inner.replace(/\\(["\\$`])/g, '$1') : inner;
}

/** A path Codex names, shown relative to the worktree where it is inside it. */
function shownIn(root: string, file: string): string {
	const base = root.replace(/\\/g, '/').replace(/\/$/, '');
	const forward = file.replace(/\\/g, '/');
	return base && forward.toLowerCase().startsWith(`${base.toLowerCase()}/`) ? forward.slice(base.length + 1) : file;
}

/** The trail's words for one action, in the same voice as Claude Code's (`claudeStepLabel`). */
export function codexStepLabel(item: CodexItem, root: string, done: boolean): string {
	const line = (value: string) => value.split('\n')[0].slice(0, 80);
	switch (item.type) {
		case 'command_execution':
			return `${done ? 'Ran' : 'Running'} \`${line(unwrapShell(item.command ?? ''))}\``;
		case 'file_change': {
			const changes = item.changes ?? [];
			const files = changes.map(one => shownIn(root, one.path)).join(', ');
			const every = (kind: string) => changes.length > 0 && changes.every(one => one.kind === kind);
			const verb = every('add') ? (done ? 'Created' : 'Creating') : every('delete') ? (done ? 'Deleted' : 'Deleting') : done ? 'Changed' : 'Changing';
			return `${verb} ${files || 'files'}`;
		}
		case 'web_search':
			return `${done ? 'Searched the web for' : 'Searching the web for'} ${line(item.query ?? '')}`;
		case 'mcp_tool_call':
			return `${done ? 'Used' : 'Using'} ${[item.server, item.tool].filter(Boolean).join('.')}`;
		case 'todo_list':
			return done ? 'Updated its plan' : 'Updating its plan';
		default:
			return `${done ? 'Used' : 'Using'} ${item.type.replace(/_/g, ' ')}`;
	}
}

/** Whether an action went the way it was meant to: a command that exited 0, a change that was made. */
export function codexItemOk(item: CodexItem): boolean {
	if (item.status === 'failed' || item.status === 'declined') {
		return false;
	}
	return item.type !== 'command_execution' || item.exit_code === 0 || item.exit_code === undefined;
}

/**
 * The models this Codex sign-in can reach, out of the table Codex itself keeps of them
 * (`$CODEX_HOME/models_cache.json`, fetched from the service for the account that is signed in), in
 * the order Codex lists them. The ones it hides - its own approval reviewer among them - are left
 * out. Measured: the table the binary shipped with named models a ChatGPT sign-in was refused
 * ("The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account"), and this one
 * named the ones it answered on.
 */
export function codexListed(raw: string): string[] {
	let table: { readonly models?: readonly { readonly slug?: unknown; readonly visibility?: unknown; readonly priority?: unknown }[] };
	try {
		table = JSON.parse(raw) as typeof table;
	} catch {
		return [];
	}
	return (table !== null && typeof table === 'object' && Array.isArray(table.models) ? table.models : [])
		.filter(one => one !== null && typeof one === 'object' && typeof one.slug === 'string' && one.slug.length > 0 && (one.visibility === undefined || one.visibility === 'list'))
		.map((one, index) => ({ slug: one.slug as string, rank: typeof one.priority === 'number' ? one.priority : 1000 + index }))
		.sort((a, b) => a.rank - b.rank)
		.map(one => one.slug);
}
