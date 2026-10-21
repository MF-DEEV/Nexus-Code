/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// One background task's turn answered by Claude Code, from the question to the commit.
//
// The panel's own tasks run its tool loop in a worktree (`taskRun.ts`). Claude Code is an agent in
// its own right and does the work itself, so a task on it is Claude Code run headless with the
// worktree as its folder - exactly as Agent mode runs it in the panel - and everything around that is
// the task's: the same commit at the end of every turn, so Review and Apply mean the same thing for
// either; the same session resumed by the next turn, so "Continue" carries on where it stopped; and
// the same row in the window for anything that needs the reader, answered there or on a toast,
// never on a modal. What it may do without asking is `judgeClaudeAction`.
//
// Nothing here imports `vscode`, for the reason nothing in a task's run does.

import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import { ApprovalServer, RunTools } from '../agent/approvalServer';
import { runClaudeAgent } from '../agent/claudeAgentRun';
import { Approval } from '../agent/toolRunner';
import { promptFrom } from '../providers/cliProvider';
import { approvalReply, claudeStepLabel, ClaudeToolUse, sessionGone } from '../pure/claudeAgent';
import { splitModel } from '../pure/cloud';
import { answerStep, Step, stoppedStep } from '../pure/reasoning';
import { judgeClaudeAction, linesTakenOut, pathOf, WriteFacts, writes } from '../pure/tasks/cliPolicy';
import { claudeTaskNote, namedFilesNote } from '../pure/tasks/taskPrompt';
import { QuestionKind } from '../pure/tasks/taskState';
import { CompletionStats } from '../providers/modelProvider';
import { agentMessage, TaskAgent } from '../pure/agents';
import { DELEGATE_TOOL, delegateBody, delegateLabel, delegateSpec, whyNotDelegate } from '../pure/tasks/delegation';
import { addUsage } from '../pure/usage';
import { Turn } from '../turn';
import { historyOf, TaskRunHooks, TurnOutcome } from './taskRun';
import { TurnCommitter } from './turnCommit';
import { WorktreeGit } from './worktreeGit';

/** How often what Claude Code is writing reaches whoever is drawing it. */
const FLUSH_MS = 60;

export interface ClaudeTaskRunDeps {
	readonly worktreePath: string;
	readonly branch: string;
	readonly title: string;
	/** As the panel names it: `claude-cli/haiku`. */
	readonly model: string;
	readonly baseCommit: string;
	readonly git: WorktreeGit;
	readonly server: ApprovalServer;
	/** The paragraph about the checkout the task's own loop is given, said to Claude Code too. */
	readonly checkout: () => string;
	/** Read at the moment of asking, so a list changed in the settings holds from the next action. */
	readonly allowedCommands: () => readonly string[];
	/** Started as an agent whose tools that write were taken away. */
	readonly readOnly: boolean;
	/** The agents it may hand work to; none where it runs as no agent or one that lists none. */
	readonly helpers: readonly TaskAgent[];
	/** Puts a question on the task's row and waits for the reader. */
	readonly ask: (kind: QuestionKind, what: string, because: string, offerAlways: boolean) => Promise<Approval>;
	/** The rows setup wrote, drawn above the first turn's own. */
	readonly setupSteps: readonly Step[];
}

export class ClaudeTaskRun {

	/** The live conversation. The panel draws from this while the task's conversation is on screen. */
	readonly turns: Turn[] = [];

	private aborter: AbortController | undefined;
	private readonly committer: TurnCommitter;
	/** What the reader said "Always" to, for the rest of this task. */
	private readonly allowed = new Set<string>();

	constructor(
		private readonly deps: ClaudeTaskRunDeps,
		private readonly hooks: TaskRunHooks,
	) {
		this.committer = new TurnCommitter(deps);
	}

	get running(): boolean {
		return this.aborter !== undefined;
	}

	get turnCount(): number {
		return this.committer.count;
	}

	set turnCount(value: number) {
		this.committer.count = value;
	}

	stop(): void {
		this.aborter?.abort();
	}

	async runTurn(question: Turn, named: readonly string[] = []): Promise<TurnOutcome> {
		const earlier = [...this.turns].reverse().find(one => one.role === 'assistant' && one.claudeSession);
		const history = historyOf(this.turns);
		const answer: Turn = { role: 'assistant', text: '', model: this.deps.model, of: question.id };
		this.turns.push(question, answer);
		const setupSteps = this.committer.count === 0 ? [...this.deps.setupSteps] : [];
		answer.steps = setupSteps;
		this.hooks.patch({ stepsTaken: 0 });
		this.hooks.turns();

		// Claude Code names files by the folder's real path, so a worktree reached through a symlink -
		// `/tmp` on macOS - is compared by its real one too, or every write looks to be outside it.
		const root = await fs.realpath(this.deps.worktreePath).catch(() => this.deps.worktreePath);
		const inside = (file: string) => {
			for (const base of new Set([root, this.deps.worktreePath])) {
				const relative = path.relative(base, path.resolve(base, file));
				if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
					return relative.split(path.sep).join('/');
				}
			}
			return undefined;
		};

		const aborter = new AbortController();
		this.aborter = aborter;
		const steps: Step[] = [];
		const uses = new Map<string, { readonly use: ClaudeToolUse; readonly step: number; readonly at: number }>();
		const wrote = new Set<string>();
		let dirty = false;
		const draw = () => {
			if (dirty) {
				dirty = false;
				answer.steps = [...setupSteps, ...steps, answerStep('running')];
				this.hooks.turns();
			}
		};
		const timer = setInterval(draw, FLUSH_MS);

		// What may happen unasked, for the task and - narrower where it is read-only - for a helper.
		const askAs = (readOnly: boolean) => async (request: { readonly tool_name: string; readonly input: Record<string, unknown> }) => {
			const writeFacts = async (): Promise<WriteFacts> => {
				const named = pathOf(request.tool_name, request.input);
				const relative = named ? inside(named) : undefined;
				const existing = relative ? await fs.readFile(path.join(root, relative), 'utf8').catch(() => undefined) : undefined;
				return {
					inside: relative,
					creating: existing === undefined,
					removed: linesTakenOut(request.tool_name, request.input) ?? (existing === undefined ? 0 : existing.split('\n').length),
				};
			};
			const changing = writes(request.tool_name);
			const write: WriteFacts = changing ? await writeFacts() : { inside: undefined, creating: false, removed: 0 };
			const verdict = judgeClaudeAction(request, { allowedCommands: this.deps.allowedCommands(), inside, write: () => write, readOnly });
			if (verdict.verdict === 'deny') {
				return approvalReply(false, request.input);
			}
			if (verdict.verdict === 'ask' && !this.allowed.has(verdict.key)) {
				const decision = await this.deps.ask(verdict.kind, verdict.what, verdict.because, verdict.offerAlways);
				if (aborter.signal.aborted || decision === 'skip') {
					return approvalReply(false, request.input);
				}
				if (decision === 'always') {
					this.allowed.add(verdict.key);
				}
			}
			if (changing && write.inside) {
				wrote.add(write.inside);
			}
			return approvalReply(true, request.input);
		};

		const ask = askAs(this.deps.readOnly);
		// One trail row per action; a helper's are prefixed with its name, under the row that asked it.
		const stepHooks = (prefix: string) => ({
			started: (use: ClaudeToolUse) => {
				uses.set(use.id, { use, step: steps.length, at: Date.now() });
				const label = `${prefix}${claudeStepLabel(use, root, false)}`;
				steps.push({ kind: 'tool', label, state: 'running' });
				this.hooks.patch({ lastLabel: label, stepsTaken: steps.length });
				dirty = true;
			},
			ended: (id: string, ok: boolean, output: string) => {
				const known = uses.get(id);
				if (known) {
					steps[known.step] = {
						kind: 'tool',
						label: `${prefix}${claudeStepLabel(known.use, root, true)}`,
						...(output.trim() ? { detail: output.slice(0, 4000) } : {}),
						ms: Date.now() - known.at,
						state: ok ? 'done' : 'failed',
					};
					dirty = true;
				}
			},
		});

		const said = [...history, { role: 'user' as const, content: `${question.said ?? question.text}${namedFilesNote(named)}` }];
		const frame = `${this.deps.checkout()} ${claudeTaskNote()}`;
		const model = splitModel(this.deps.model)?.model ?? this.deps.model;

		// Handing work to another agent (`pure/tasks/delegation.ts`): a session of its own in this same
		// worktree, on the same model, while this one waits in the tool call. Never offered to the
		// helper itself, so it goes one level deep and no further.
		const helpers = this.deps.helpers;
		let delegated = 0;
		let helperStats: CompletionStats | undefined;
		const tools: RunTools | undefined = helpers.length === 0 ? undefined : {
			tools: [{
				name: DELEGATE_TOOL,
				description: delegateSpec(helpers).summary,
				inputSchema: {
					type: 'object',
					properties: {
						agent: { type: 'string', enum: helpers.map(one => one.id), description: 'the id of the agent to ask' },
						task: { type: 'string', description: 'what you want it to do, as a sentence it can act on alone' },
					},
					required: ['agent', 'task'],
				},
			}],
			call: async (_name, args) => {
				const asked = typeof args['agent'] === 'string' ? args['agent'] : '';
				const task = typeof args['task'] === 'string' ? args['task'] : '';
				const refused = whyNotDelegate(asked, task, helpers, delegated);
				if (refused) {
					return { text: refused, isError: true };
				}
				delegated++;
				const helper = helpers.find(one => one.id === asked.trim().toLowerCase())!;
				const at = steps.length;
				steps.push({ kind: 'tool', label: delegateLabel(helper.name, task, 'running'), state: 'running' });
				dirty = true;
				const started = Date.now();
				let text = '';
				const done = await runClaudeAgent(this.deps.server, {
					model,
					session: randomUUID(),
					resume: false,
					cwd: root,
					prompt: promptFrom([{ role: 'system', content: frame }, { role: 'user', content: agentMessage(helper, task) }]).stdin,
					images: [],
					signal: aborter.signal,
					ask: askAs(this.deps.readOnly || helper.readOnly),
					hooks: { text: delta => { text += delta; }, thought: () => { /* its own */ }, ...stepHooks(`${helper.name} · `) },
				});
				helperStats = addUsage(helperStats, done.stats);
				const failure = done.cancelled ? 'it was stopped' : done.failure;
				steps[at] = {
					kind: 'tool',
					label: delegateLabel(helper.name, task, failure ? 'failed' : 'done'),
					...(text.trim() ? { detail: text.slice(0, 4000) } : {}),
					ms: Date.now() - started,
					state: failure ? 'failed' : 'done',
				};
				dirty = true;
				return { text: delegateBody(helper.name, text, [], failure), ...(failure ? { isError: true } : {}) };
			},
		};
		// A resumed session already holds the earlier turns; only the new one goes. A new one - the
		// first, or the one started because the old is gone - is sent the whole of it.
		const attempt = (session: string, resume: boolean) => {
			const asked = resume ? promptFrom(said.slice(-1)) : promptFrom([{ role: 'system', content: frame }, ...said]);
			return runClaudeAgent(this.deps.server, {
				model,
				session,
				resume,
				cwd: root,
				prompt: asked.stdin,
				images: [],
				signal: aborter.signal,
				ask,
				...(tools ? { tools } : {}),
				hooks: {
					text: delta => {
						answer.text += delta;
						dirty = true;
					},
					thought: () => { /* A task's thinking is its own; the trail shows what it did. */ },
					...stepHooks(''),
				},
			});
		};

		let outcome;
		try {
			outcome = await attempt(earlier?.claudeSession ?? randomUUID(), earlier !== undefined);
			if (earlier && sessionGone(outcome.failure) && !aborter.signal.aborted) {
				outcome = await attempt(randomUUID(), false);
			}
		} finally {
			clearInterval(timer);
			this.aborter = undefined;
		}

		// A run that ended - stopped, failed - with steps still going leaves none of them spinning.
		for (const [index, step] of steps.entries()) {
			if (step.state === 'running') {
				steps[index] = { ...step, state: 'failed' };
			}
		}
		const stopped = outcome.cancelled;
		const error = stopped ? undefined : outcome.failure;
		const status = error ? 'failed' : stopped ? 'stopped' : 'done';
		answer.stats = helperStats ? addUsage(outcome.stats, helperStats) : outcome.stats;
		answer.error = error;
		answer.stopped = stopped || undefined;
		answer.wrote = [...wrote];
		if (outcome.session && !sessionGone(outcome.failure)) {
			answer.claudeSession = outcome.session;
		}
		const ended: Step = error ? answerStep('failed', undefined, error) : stopped ? stoppedStep(0) : answerStep('done');
		const rows: Step[] = [...setupSteps, ...steps, ended];
		const counts = await this.committer.commit(rows, stopped ? 'stopped' : undefined);
		answer.steps = rows;
		this.hooks.turns();
		return {
			status,
			...(error ? { error } : {}),
			outOfSteps: false,
			...(stopped ? { stoppedBy: 'you' as const } : {}),
			counts,
			wrote: [...wrote],
		};
	}
}
