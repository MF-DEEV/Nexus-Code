/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// One background task's turn answered by Codex, from the question to the commit.
//
// Codex is run the way Claude Code is (`claudeTaskRun.ts`): headless, with the task's worktree as
// its folder, its thread resumed by the next turn, and the same commit at the end of every turn so
// Review and Apply mean the same thing for each. The one difference is that it never asks: `exec`
// has nothing to ask through, so instead of a question on the row it runs inside Codex's own sandbox
// (`pure/codexAgent.ts`), and whatever the sandbox refuses is that command's failure.
//
// Nothing here imports `vscode`, for the reason nothing in a task's run does.

import { promises as fs } from 'fs';
import { runCodexAgent } from '../agent/codexAgentRun';
import { promptFrom } from '../providers/cliProvider';
import { CompletionStats } from '../providers/modelProvider';
import { splitModel } from '../pure/cloud';
import { CodexItem, codexItemOk, codexStepLabel, threadGone, turnUsage } from '../pure/codexAgent';
import { addUsage } from '../pure/usage';
import { answerStep, Step, stoppedStep } from '../pure/reasoning';
import { insideRoot } from '../pure/tasks/cliPolicy';
import { codexTaskNote, namedFilesNote } from '../pure/tasks/taskPrompt';
import { Turn } from '../turn';
import { historyOf, TaskRunHooks, TurnOutcome } from './taskRun';
import { TurnCommitter } from './turnCommit';
import { WorktreeGit } from './worktreeGit';

/** How often what Codex is doing reaches whoever is drawing it. */
const FLUSH_MS = 60;

export interface CodexTaskRunDeps {
	readonly worktreePath: string;
	readonly branch: string;
	readonly title: string;
	/** As the panel names it: `codex-cli/gpt-5.6-luna`. */
	readonly model: string;
	readonly baseCommit: string;
	readonly git: WorktreeGit;
	/** The paragraph about the checkout the task's own loop is given, said to Codex too. */
	readonly checkout: () => string;
	/** The repository the worktree was made from, which Codex is told is trusted (`CodexLaunch`). */
	readonly repoRoot: string;
	/** Started as an agent whose tools that write were taken away: Codex's read-only sandbox. */
	readonly readOnly: boolean;
	/** Whether the agent's brief names agents to hand work to, which nothing here can reach. */
	readonly briefNamesHelpers: boolean;
	/** The rows setup wrote, drawn above the first turn's own. */
	readonly setupSteps: readonly Step[];
}

export class CodexTaskRun {

	/** The live conversation. The panel draws from this while the task's conversation is on screen. */
	readonly turns: Turn[] = [];

	private aborter: AbortController | undefined;
	private readonly committer: TurnCommitter;

	constructor(
		private readonly deps: CodexTaskRunDeps,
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
		const earlier = [...this.turns].reverse().find(one => one.role === 'assistant' && one.codexThread);
		const history = historyOf(this.turns);
		const answer: Turn = { role: 'assistant', text: '', model: this.deps.model, of: question.id };
		this.turns.push(question, answer);
		const setupSteps = this.committer.count === 0 ? [...this.deps.setupSteps] : [];
		answer.steps = setupSteps;
		this.hooks.patch({ stepsTaken: 0 });
		this.hooks.turns();

		// Made before the first await, so a Stop pressed at once is not lost.
		const aborter = new AbortController();
		this.aborter = aborter;

		// Codex names files by the folder's real path, `/private/tmp/…` for a `/tmp/…` worktree.
		const root = await fs.realpath(this.deps.worktreePath).catch(() => this.deps.worktreePath);
		const trustRoot = await fs.realpath(this.deps.repoRoot).catch(() => this.deps.repoRoot);
		const inside = (file: string) => insideRoot([root, this.deps.worktreePath], file);
		const steps: Step[] = [];
		const started = new Map<string, { readonly step: number; readonly at: number }>();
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

		const hooks = {
			started: (item: CodexItem) => {
				started.set(item.id, { step: steps.length, at: Date.now() });
				const label = codexStepLabel(item, root, false);
				steps.push({ kind: 'tool', label, state: 'running' });
				this.hooks.patch({ lastLabel: label, stepsTaken: steps.length });
				dirty = true;
			},
			ended: (item: CodexItem) => {
				const known = started.get(item.id);
				const ok = codexItemOk(item);
				const output = item.aggregated_output ?? '';
				const step: Step = {
					kind: 'tool',
					label: codexStepLabel(item, root, true),
					...(output.trim() ? { detail: output.slice(0, 4000) } : {}),
					...(known ? { ms: Date.now() - known.at } : {}),
					state: ok ? 'done' : 'failed',
				};
				// Some actions arrive finished, with no start before them.
				if (known) {
					steps[known.step] = step;
				} else {
					steps.push(step);
					this.hooks.patch({ lastLabel: step.label, stepsTaken: steps.length });
				}
				if (item.type === 'file_change' && ok) {
					for (const change of item.changes ?? []) {
						const relative = inside(change.path);
						if (relative && relative !== '.') {
							wrote.add(relative);
						}
					}
				}
				dirty = true;
			},
			text: (said: string) => {
				answer.text += `${answer.text ? '\n\n' : ''}${said}`;
				dirty = true;
			},
		};

		const said = [...history, { role: 'user' as const, content: `${question.said ?? question.text}${namedFilesNote(named)}` }];
		const frame = `${this.deps.checkout()} ${codexTaskNote(this.deps.briefNamesHelpers)}`;
		const model = splitModel(this.deps.model)?.model ?? this.deps.model;
		// A resumed thread already holds the earlier turns; only the new one goes. A new one - the
		// first, or the one started because the old is gone - is sent the whole of it.
		const attempt = (thread: string | undefined) => runCodexAgent({
			model,
			...(thread ? { thread } : {}),
			cwd: root,
			prompt: thread ? promptFrom(said.slice(-1)).stdin : promptFrom([{ role: 'system', content: frame }, ...said]).stdin,
			readOnly: this.deps.readOnly,
			trustRoot,
			signal: aborter.signal,
			hooks,
		});

		let outcome;
		try {
			outcome = await attempt(earlier?.codexThread);
			if (earlier && threadGone(outcome.failure) && !aborter.signal.aborted) {
				outcome = await attempt(undefined);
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
		// What the turns before this one on the same thread came to, which the thread's total includes.
		const before = outcome.thread === undefined ? undefined : this.turns
			.filter(one => one !== answer && one.role === 'assistant' && one.codexThread === outcome.thread)
			.reduce<CompletionStats | undefined>((sum, one) => one.stats ? addUsage(sum, one.stats) : sum, undefined);
		answer.stats = turnUsage(outcome.stats, before);
		answer.error = error;
		answer.stopped = stopped || undefined;
		answer.wrote = [...wrote];
		if (outcome.thread && !threadGone(outcome.failure)) {
			answer.codexThread = outcome.thread;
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
