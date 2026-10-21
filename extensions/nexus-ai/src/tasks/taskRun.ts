/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// One background task's turn, from the question to the commit.
//
// The loop itself is the panel's - `AgentSession`, unchanged - and everything different about a
// task is around it: where it stands, what it may reach for, and what happens when it stops.
//
// **It writes to a folder, not to an editor.** The panel's executor goes through `WorkspaceEdit`
// so a change lands in an open tab and one Ctrl+Z takes it back; there is no tab here and nobody
// watching, so `WorktreeTools` writes to disk and the way back is git. That is also why nothing in
// this file imports `vscode`: a task runs where the workbench is not, and the same code runs in a
// test against a real repository in a temporary folder.
//
// **Every turn ends in a commit.** Not for the history's sake - nobody will read `nexus: turn 3` -
// but because it is what makes the review mean one thing: a task's changes are always
// `baseCommit..HEAD`, whatever happened in between, however many turns ago it was, and whether or
// not the run was stopped halfway. The alternative, a diff of the working tree, shows the last
// turn's work in a task the reader has been away from for an hour and calls it the task's.
//
// **What it says while it works is one label.** The trail rows carry the detail; the record carries
// the sentence a row in the tasks window shows, which is the current step, or what it is waiting
// for, or how long until it tries the busy server again.

import { AgentSession, AgentStep } from '../agent/agentSession';
import { ChatMessage, ModelProvider } from '../providers/modelProvider';
import { namedFilesNote } from '../pure/tasks/taskPrompt';
import { TaskCounts, TaskRecord } from '../pure/tasks/taskState';
import { promptFor } from '../pure/modes';
import { answerStep, splitReasoning, Step, stoppedStep } from '../pure/reasoning';
import { describeTests, TestsHook, testsPrompt } from '../pure/testLoop';
import { HELPER_STEPS } from '../pure/tasks/delegation';
import { addUsage, UsageCounts } from '../pure/usage';
import { toolProtocol, ToolSpec } from '../pure/tools';
import { Read } from '../projectRules';
import { Turn } from '../turn';
import { WorktreeGit } from './worktreeGit';
import { TurnCommitter } from './turnCommit';
import { WorktreeTools } from './worktreeTools';

/** How often what the model is writing reaches whoever is drawing it. The panel's own rate. */
const FLUSH_MS = 60;

/** What an answer may run to. The panel's `MOST_REPLY_TOKENS`, kept apart so this file stands alone. */
const REPLY_TOKENS = 4096;

/**
 * What the model is told the shell is.
 *
 * Copied rather than imported from `agent/commandRunner.ts`: that file reaches for `vscode` to
 * make a terminal, and a task's loop has to run where there is none.
 */
function shellName(): string {
	return process.platform === 'win32' ? 'cmd.exe on Windows' : '/bin/sh';
}

/** What the caller has to be able to answer for a turn to be asked at all. */
export interface TaskRunDeps {
	readonly worktreePath: string;
	/** The name of the repository this is a copy of, for the paragraph that says so. */
	readonly repoName: string;
	readonly branch: string;
	readonly title: string;
	readonly model: string;
	/** The commit the review is against, and the commit the counts are measured from. */
	readonly baseCommit: string;
	readonly git: WorktreeGit;
	/** Already gated: one request at a time per local model, the panel first. */
	readonly provider: ModelProvider;
	readonly tools: WorktreeTools;
	/** Read at the moment of asking, so a setting changed between turns takes effect on the next one. */
	readonly limits: () => { readonly maxSteps: number; readonly contextWindow: number };
	/** The tools this run may call, built where the prompt is built so the parser reads back the same list. */
	readonly taught: () => Promise<readonly ToolSpec[]>;
	/** What the project says about itself, read again for every turn as the panel reads it. */
	readonly rules: () => Promise<Read>;
	/**
	 * How this turn checks itself, or nothing where nothing can.
	 *
	 * A task never asks anybody: the reader is not looking at this window, and a question that waits
	 * on somebody who has gone home is a task that never finishes. So the command is whatever the
	 * project's own `AGENTS.md`, the setting, or an answer the panel already remembers says - and
	 * where none of them says anything, the tests are simply not run and the row says so.
	 */
	readonly tests?: (rules: Read) => Promise<TestsHook | undefined>;
	/** The paragraph about the checkout, which setup composes once and every turn repeats. */
	readonly checkout: () => string;
	readonly contextLimit?: (model: string) => Promise<number | undefined>;
	/** The rows setup wrote, drawn above the first turn's own. */
	readonly setupSteps: readonly Step[];
}

/** What the run tells the manager while it works. */
export interface TaskRunHooks {
	/** Fields of the record the run owns. The manager writes them down and redraws. */
	readonly patch: (fields: Partial<TaskRecord>) => void;
	/** The live conversation changed; already throttled to `FLUSH_MS` by the run. */
	readonly turns: () => void;
}

/** How a turn ended, in the words the manager needs to move the record on. */
export interface TurnOutcome {
	readonly status: 'done' | 'failed' | 'stopped';
	readonly error?: string;
	readonly outOfSteps: boolean;
	readonly stoppedBy?: 'you' | 'steps';
	/** `baseCommit..HEAD` after the turn's own commit, which is what the row and the review show. */
	readonly counts: TaskCounts;
	readonly wrote: readonly string[];
}

/**
 * What the model is told about the turns before this one.
 *
 * The tool transcript is deliberately not kept - it is enormous, and everything in it that still
 * matters is either in the answer or in the files, which the agent can read again for the price of
 * one step. What must not be lost is which files each turn changed: a follow-up asking to undo
 * something has to know what there is to undo, and after a reload the only copy of that is here.
 *
 * Pure and exported so the manager can rebuild it from a conversation read back off disk.
 */
export function historyOf(turns: readonly Turn[]): ChatMessage[] {
	const history: ChatMessage[] = [];
	for (const turn of turns) {
		if (turn.role === 'user') {
			history.push({ role: 'user', content: turn.said ?? turn.text });
			continue;
		}
		const answer = splitReasoning(turn.text, true).answer.trim();
		const wrote = turn.wrote?.length ? `(Files I changed while answering: ${turn.wrote.join(', ')}.)` : '';
		// And what became of the tests, for the same reason: a task picks itself up from these turns,
		// and one that does not know its last change left the tests red starts by believing it passed.
		const proved = turn.tests ? `(${describeTests(turn.tests).text}.)` : '';
		const said = [answer, wrote, proved].filter(Boolean).join('\n\n');
		if (said.length > 0) {
			history.push({ role: 'assistant', content: said });
		}
	}
	return history;
}

export class TaskRun {

	/** The live conversation. The panel draws from this while the task's conversation is on screen. */
	readonly turns: Turn[] = [];

	private readonly agent: AgentSession;
	private aborter: AbortController | undefined;
	private timer: ReturnType<typeof setInterval> | undefined;
	private readonly committer: TurnCommitter;
	/** What helpers this turn handed work to spent, and the files they wrote. */
	private asideUsage: UsageCounts | undefined;
	private readonly asideWrote = new Set<string>();

	constructor(
		private readonly deps: TaskRunDeps,
		private readonly hooks: TaskRunHooks,
	) {
		this.agent = new AgentSession(deps.provider, deps.tools);
		this.committer = new TurnCommitter(deps);
	}

	/** True while a turn is being answered, which is the only time `stop` means anything. */
	get running(): boolean {
		return this.aborter !== undefined;
	}

	/** How many turns this task has run, for the commit messages and the row. */
	get turnCount(): number {
		return this.committer.count;
	}

	/** Set when a conversation is put back after a reload, so the numbering carries on. */
	set turnCount(value: number) {
		this.committer.count = value;
	}

	stop(): void {
		this.aborter?.abort();
	}

	/**
	 * Asks one question and commits whatever it changed.
	 *
	 * The commit happens on every ending - answered, failed, stopped - because the review is
	 * `baseCommit..HEAD` and a turn whose work is still in the working tree is a turn the reader
	 * cannot see. A commit that fails is a row and not an exception: the work is still there, and
	 * saying so is more use than throwing the answer away.
	 */
	async runTurn(question: Turn, named: readonly string[] = []): Promise<TurnOutcome> {
		const history = historyOf(this.turns);
		const answer: Turn = { role: 'assistant', text: '', model: this.deps.model, of: question.id };
		this.turns.push(question, answer);
		const first = this.committer.count === 0;
		const setupSteps = first ? [...this.deps.setupSteps] : [];
		answer.steps = setupSteps;
		this.hooks.patch({ stepsTaken: 0 });
		this.hooks.turns();

		this.asideUsage = undefined;
		this.asideWrote.clear();
		const taught = await this.deps.taught();
		const read = await this.deps.rules();
		const tests = await this.deps.tests?.(read);
		const limits = this.deps.limits();
		const capable = await this.deps.contextLimit?.(this.deps.model);
		const messages: ChatMessage[] = [
			await this.systemFor(taught, read, tests),
			...history,
			{ role: 'user', content: `${question.said ?? question.text}${namedFilesNote(named)}` },
		];

		const aborter = new AbortController();
		this.aborter = aborter;
		let raw = '';
		let steps: readonly AgentStep[] = [];
		const draw = () => {
			answer.text = splitReasoning(raw, true).answer;
			answer.steps = [...setupSteps, ...steps.map(one => ({ kind: 'tool' as const, ...one })), answerStep('running')];
			this.hooks.turns();
		};
		this.timer = setInterval(draw, FLUSH_MS);

		let outcome;
		try {
			outcome = await this.agent.run(this.deps.model, messages, {
				maxSteps: limits.maxSteps,
				contextWindow: capable ? Math.min(capable, limits.contextWindow) : limits.contextWindow,
				replyTokens: REPLY_TOKENS,
				tools: taught,
			}, {
				onText: text => { raw = text; },
				onThought: () => { /* A task's thinking is its own; the trail shows what it did. */ },
				onSteps: next => {
					steps = next;
					const label = [...next].reverse().find(one => one.state === 'running')?.label;
					this.hooks.patch({ ...(label ? { lastLabel: label } : {}), stepsTaken: next.length });
				},
				onUsage: usage => { answer.stats = usage; },
			}, aborter.signal, tests);
		} finally {
			clearInterval(this.timer);
			this.timer = undefined;
			this.aborter = undefined;
		}

		// Told by the loop's own last row rather than by counting steps here: `maxSteps` is read in
		// two places otherwise, and they drift.
		const outOfSteps = outcome.steps.some(one => one.state === 'failed' && one.label.startsWith('Used all '));
		const status = outcome.error ? 'failed' : outcome.stopped ? 'stopped' : 'done';
		answer.text = outcome.text;
		// What a helper this turn handed work to spent and wrote is this turn's too.
		answer.stats = this.asideUsage ? addUsage(outcome.stats, this.asideUsage) : outcome.stats;
		answer.error = outcome.error;
		answer.stopped = outcome.stopped;
		answer.wrote = [...new Set([...outcome.wrote, ...this.asideWrote])];
		answer.tests = outcome.tests;
		const ending = outcome.stopped ? 'stopped' : undefined;
		const ended: Step = outcome.error
			? answerStep('failed', undefined, outcome.error)
			: outcome.stopped ? stoppedStep(0) : answerStep('done');
		const rows: Step[] = [...setupSteps, ...outcome.steps.map(one => ({ kind: 'tool' as const, ...one })), ended];

		const counts = await this.committer.commit(rows, ending);
		answer.steps = rows;
		this.hooks.turns();
		return {
			status,
			...(outcome.error ? { error: outcome.error } : {}),
			outOfSteps,
			...(outcome.stopped ? { stoppedBy: outOfSteps ? 'steps' as const : 'you' as const } : {}),
			counts,
			wrote: answer.wrote,
		};
	}

	/** The system message of a run in this worktree, taught `taught`. */
	private async systemFor(taught: readonly ToolSpec[], read?: Read, tests?: TestsHook): Promise<ChatMessage> {
		const rules = (read ?? await this.deps.rules()).prompt;
		const listing = (await this.deps.tools.listing('', 2, 200)).join('\n');
		return {
			role: 'system',
			content: promptFor('agent', {
				shell: shellName(),
				root: this.deps.repoName,
				checkout: this.deps.checkout(),
				...(listing ? { listing } : {}),
				...(rules ? { rules } : {}),
				...(tests?.known ? { tests: testsPrompt(tests.known) } : {}),
				// `false`: nothing in a worktree is in a tab, so no language server looks at it and
				// no errors arrive after a change. Promised and then silent, the model reads the
				// silence as the change having been clean.
			}, toolProtocol(taught, false)),
		};
	}

	/**
	 * Another agent's answer to one question, in this same worktree, while this turn waits in the
	 * tool call that asked for it (`pure/tasks/delegation.ts`). A run of its own - a session of its
	 * own and `HELPER_STEPS` steps - on the same provider and the same tools, so it takes turns at
	 * the gate and asks on the row like the task does. Nothing is committed here: what it changed
	 * goes into this turn's commit.
	 */
	async aside(asked: string, taught: readonly ToolSpec[], signal: AbortSignal, onLabel: (label: string) => void): Promise<{ readonly text: string; readonly steps: readonly AgentStep[]; readonly wrote: readonly string[]; readonly failure?: string }> {
		const limits = this.deps.limits();
		const capable = await this.deps.contextLimit?.(this.deps.model);
		const session = new AgentSession(this.deps.provider, this.deps.tools);
		let usage: UsageCounts | undefined;
		const outcome = await session.run(this.deps.model, [await this.systemFor(taught), { role: 'user', content: asked }], {
			maxSteps: HELPER_STEPS,
			contextWindow: capable ? Math.min(capable, limits.contextWindow) : limits.contextWindow,
			replyTokens: REPLY_TOKENS,
			tools: taught,
		}, {
			onText: () => { /* The helper's words come back whole, as the tool's result. */ },
			onThought: () => { /* Its own. */ },
			onSteps: next => {
				const label = [...next].reverse().find(one => one.state === 'running')?.label;
				if (label) {
					onLabel(label);
				}
			},
			onUsage: counted => { usage = counted; },
		}, signal);
		this.asideUsage = addUsage(this.asideUsage, outcome.stats ?? usage);
		for (const one of outcome.wrote) {
			this.asideWrote.add(one);
		}
		return {
			text: outcome.text,
			steps: outcome.steps,
			wrote: outcome.wrote,
			...(outcome.error ? { failure: outcome.error } : outcome.stopped ? { failure: 'it was stopped' } : {}),
		};
	}
}
