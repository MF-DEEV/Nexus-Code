/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Every background task there is, and everything that can be done to one.
//
// The panel answers one question at a time because it is a conversation somebody is watching. A
// task is the other thing: it is given a sentence and left alone, in a copy of the repository that
// is not the one the reader has open, and it is finished when they come back to it. So this owns
// what the panel's single `stream` field cannot - several runs at once, a ledger that survives the
// window being closed, and the four ways a finished task's work comes home.
//
// **A task is a conversation.** It has its own id in the panel's own history, its own transcript
// and its own checkpoint chain, and typing into it again is what continues it. That is what makes
// a task readable a week later without a second transcript format, and it is why the conversation
// is pinned past the thirty-conversation cap while the task is alive.
//
// **The worktree is the isolation, and git is the record.** Every turn commits, so the review is
// always `baseCommit..HEAD`; the base is the reader's own files as they were when the task started,
// carried in and committed, never `origin/main` - which is the mistake the editors that shipped
// this first are still fixing, because a diff against the remote calls the reader's own unpushed
// work the task's.
//
// **Nothing is ever deleted to make room.** The worktree cap refuses a new task and names the ones
// to keep or discard; a worktree carrying work nobody applied is not swept, ever; and a worktree
// without this extension's own marker in its admin dir is not even listed, because it belongs to
// somebody else's tool.

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { AgentCodebaseSearch, Approval } from '../agent/toolRunner';
import { CommandRunner } from '../agent/commandRunner';
import { readAgentSettings, allowCommandPrefix } from '../agentSettings';
import { chooseTestCommand, KeptTestCommand, noTests, rememberedTestCommand, TestsHook, TEST_COMMAND_KEY } from '../pure/testLoop';
import { CheckpointStore } from '../checkpointStore';
import { ConversationStore } from '../conversationStore';
import { ProjectRules, Read } from '../projectRules';
import { ModelProvider } from '../providers/modelProvider';
import { drivesAgentHere, splitModel } from '../pure/cloud';
import { titleOf } from '../pure/history';
import { countsOf, NameStatusRow, NumstatRow, planApply, TouchedFile } from '../pure/tasks/gitPlan';
import { ModelGate, planNext } from '../pure/tasks/scheduler';
import {
	applyTurnId, BASE_MESSAGE, branchNameFor, fallbackWorktreeFolderFor, markerText,
	shortId, slugOf, terminalNameFor, turnMessageFor, worktreeFolderFor,
} from '../pure/tasks/naming';
import { checkoutParagraph, setupNote } from '../pure/tasks/taskPrompt';
import { backgroundTools } from '../pure/tasks/taskTools';
import {
	hasWorktree, isLive, reconcile as reconcileRecords, TaskAgentRef, TaskEvent, TaskQuestion,
	TaskRecord, TASKS_KEY, transition, verbsFor,
} from '../pure/tasks/taskState';
import {
	alreadyAppliedSentence, applyReport, carryQuestion, discardQuestion, interruptedSentence,
	keptSentence, nothingToReviewSentence, OPEN_FOLDER, parallelismSentence, RUN_IN_PANEL,
	setupLabel, setupDone, whyNotBackground,
} from '../pure/tasks/words';
import { Step } from '../pure/reasoning';
import { newId, Turn } from '../turn';
import { GatedProvider } from './gatedProvider';
import { refusedSentence, setUpWorktree, tearDownLinks } from './taskSetup';
import { ApprovalServer } from '../agent/approvalServer';
import { ClaudeTaskRun } from './claudeTaskRun';
import { CodexTaskRun } from './codexTaskRun';
import { TaskRun, TaskRunHooks } from './taskRun';
import { agentMessage, TaskAgent } from '../pure/agents';
import { DELEGATE_TOOL, delegateBody, delegateDetail, delegateLabel, delegatesOf, delegateSpec, whyNotDelegate } from '../pure/tasks/delegation';
import { ToolCall } from '../pure/tools';
import { ToolOutcome } from '../pure/agentLoop';
import { TaskReview } from './taskReview';
import { WorktreeGit } from './worktreeGit';
import { WorktreeTools } from './worktreeTools';

/** How long the model server gets to answer before a start decides it is not there. */
const STATUS_TIMEOUT_MS = 3000;

/** Above either of these, the untracked files are a question rather than a copy. */
const MOST_CARRIED_FILES = 200;
const MOST_CARRIED_BYTES = 50 * 1024 * 1024;

/** How often a running task's conversation is written down. The panel draws from memory, not this. */
const WRITE_EVERY_MS = 5000;

/**
 * What a start was answered with.
 *
 * Both halves declare both fields so a caller can read `outcome.refused` without narrowing on a
 * key: a union told apart by which key is present is one every caller has to test the same way,
 * and getting that test wrong reads a refusal as a start.
 */
export type StartOutcome =
	| { readonly started: TaskRecord; readonly refused?: undefined; readonly offerPanel?: undefined }
	| { readonly started?: undefined; readonly refused: string; readonly offerPanel: boolean };

/**
 * The whole-workspace search, as much of it as a task needs.
 *
 * The same index the panel uses, root and all: its hits name files by paths relative to a root it
 * does not carry, so the passages behind them are read out of the worktree instead. A second index
 * per task would cost minutes of embedding for a copy of the same files.
 */
export interface TaskIndex extends AgentCodebaseSearch {
	searchable(): boolean;
	hold(): vscode.Disposable;
}

export interface TaskManagerDeps {
	readonly context: vscode.ExtensionContext;
	/** The raw provider. Every run wraps it in a gate of its own so the waiting can be named. */
	readonly provider: ModelProvider;
	readonly gate: ModelGate;
	readonly git: WorktreeGit;
	readonly conversations: ConversationStore;
	readonly checkpoints: CheckpointStore;
	readonly rules: ProjectRules;
	readonly review: TaskReview;
	readonly index?: TaskIndex;
	/** The model the panel is on, which is what a task started without one is given. */
	readonly panelModel: () => string;
	/** Where the local backend is, for the sentence a start writes when nothing answers there. */
	readonly ollamaAddress: () => string;
	/** The panel's approval server, which a task on Claude Code asks through too: one token per run. */
	readonly approvals: ApprovalServer;
	/** The named agents there are, for the ones an agent may hand work to. */
	readonly agents: { catalog(): Promise<{ readonly agents: readonly TaskAgent[] }> };
}

/** The tools a read-only agent is not taught. */
const WRITING_TOOLS = new Set(['edit_file', 'write_file']);

/** One task while it is running: everything that dies with the window. */
interface Live {
	/** The panel's own loop in the worktree, or Claude Code or Codex there, which answer a turn the same way. */
	readonly run: TaskRun | ClaudeTaskRun | CodexTaskRun;
	readonly commands: CommandRunner;
	readonly aborter: AbortController;
	/** The reader's answer to what the task is asking, where it is asking. */
	pending?: (answer: Approval) => void;
	/** The command a pending question is about, so an "always" writes the right prefix. */
	asking?: string;
	/** The last question asked, which the next one waits behind. */
	asked?: Promise<Approval>;
	written?: number;
}

export class TaskManager implements vscode.Disposable {

	private ledger: TaskRecord[] = [];
	private readonly live = new Map<string, Live>();
	/** Applies under way, which a routine's save trigger looks at. */
	private applying = 0;
	private readonly watchers = new Map<string, Set<() => void>>();
	private readonly changed = new vscode.EventEmitter<TaskEvent>();
	/** One hold for all the tasks on local models, given back when the last of them ends. */
	private hold: vscode.Disposable | undefined;
	private holders = 0;
	/** How many tasks the window came back to find cut off, for the one sentence said about it. */
	interruptedAtActivation = 0;

	readonly onDidChange = this.changed.event;

	constructor(private readonly deps: TaskManagerDeps) {
		this.ledger = deps.context.workspaceState.get<TaskRecord[]>(TASKS_KEY, []).map(one => ({ ...one }));
	}

	dispose(): void {
		// Synchronously: the extension host is going away, and an await here is an await nobody
		// finishes. A record left `running` becomes `interrupted` on the way back in, which is the
		// honest state - the loop stopped mid-turn and its work is in the worktree, uncommitted.
		for (const one of this.live.values()) {
			one.pending?.('skip');
			one.aborter.abort();
			one.run.stop();
			one.commands.dispose();
		}
		this.live.clear();
		this.hold?.dispose();
		this.changed.dispose();
	}

	// --- what there is ---------------------------------------------------------------------------

	records(): readonly TaskRecord[] {
		return this.ledger;
	}

	find(id: string): TaskRecord | undefined {
		return this.ledger.find(one => one.id === id);
	}

	taskForConversation(conversationId: string): TaskRecord | undefined {
		return this.ledger.find(one => one.conversationId === conversationId);
	}

	/** True while an Apply is writing into the reader's checkout, so a routine does not take it for the reader saving. */
	get isApplying(): boolean {
		return this.applying > 0;
	}

	/** The repository open in this window, as the main checkout's real path, or nothing where there is none. */
	async repositoryHere(): Promise<string | undefined> {
		const folder = vscode.workspace.workspaceFolders?.[0];
		const top = folder ? await this.deps.git.topLevel(folder.uri.fsPath) : undefined;
		return top ? await this.deps.git.realRoot(top) : undefined;
	}

	/** The live conversation of a running task, which the panel mirrors rather than reads from storage. */
	liveTurns(id: string): readonly Turn[] | undefined {
		return this.live.get(id)?.run.turns;
	}

	onDidChangeTurns(id: string, listener: () => void): vscode.Disposable {
		const set = this.watchers.get(id) ?? new Set();
		set.add(listener);
		this.watchers.set(id, set);
		return { dispose: () => set.delete(listener) };
	}

	/** How much really runs at once, in the words the window's footer draws. */
	parallelismSentence(): string {
		const sharing = [...this.deps.gate.sharing().entries()].map(([model, holders]) => ({
			model,
			holders: holders.map(one => one.title),
			local: splitModel(model) === undefined,
		}));
		return parallelismSentence({
			maxParallel: this.setting('maxParallel', 3),
			running: this.ledger.filter(one => one.status === 'running' || one.status === 'settingUp').length,
			queued: this.ledger.filter(one => one.status === 'queued').length,
			sharing,
		});
	}

	markSeen(id: string): void {
		const record = this.find(id);
		if (record && record.seenAt !== undefined && record.seenAt >= (record.endedAt ?? 0)) {
			return;
		}
		this.patch(id, { seenAt: Date.now() });
	}

	// --- starting --------------------------------------------------------------------------------

	async start(request: { readonly model?: string; readonly text: string; readonly said?: string; readonly command?: Turn['command']; readonly named?: readonly string[]; readonly agent?: TaskAgent; readonly routine?: { readonly id: string; readonly name: string } }): Promise<StartOutcome> {
		const model = request.model || this.deps.panelModel();
		const folder = vscode.workspace.workspaceFolders?.[0];
		const repoRoot = folder ? await this.deps.git.topLevel(folder.uri.fsPath) : undefined;
		const real = repoRoot ? await this.deps.git.realRoot(repoRoot) : undefined;
		const refused = whyNotBackground({
			text: request.text,
			folderOpen: folder !== undefined,
			gitFound: await this.deps.git.version() !== undefined,
			isRepo: real !== undefined,
			hasCommit: real ? await this.deps.git.verifyHead(real) !== undefined : false,
			submodules: real ? await this.deps.git.hasSubmodules(real) : false,
			trusted: vscode.workspace.isTrusted,
			model,
			modelAnswers: await this.answers(model),
			ollamaAddress: this.deps.ollamaAddress(),
			worktrees: this.ledger.filter(one => hasWorktree(one.status)).length,
			most: this.setting('maxWorktrees', 10),
		});
		if (refused) {
			return { refused: refused.because, offerPanel: refused.offerPanel };
		}

		const now = Date.now();
		const title = titleOf(request.text);
		const names = await this.freeName(real!, title);
		const record: TaskRecord = {
			id: newId(),
			title,
			conversationId: newId(),
			repoRoot: real!,
			worktreePath: names.worktreePath,
			branch: names.branch,
			baseHead: '',
			baseCommit: '',
			snapshot: { tracked: 0, untracked: 0 },
			status: 'queued',
			model,
			createdAt: now,
			updatedAt: now,
			turns: 0,
			counts: { files: 0, added: 0, removed: 0 },
			lastLabel: '',
			...(request.agent ? { agent: agentRefOf(request.agent) } : {}),
			...(request.routine ? { routine: request.routine } : {}),
		};
		this.ledger = [...this.ledger, record];
		// As an agent, the task's model is sent the agent's brief with what was typed; the title and the
		// transcript keep what was typed, as they do for a project command.
		const said = request.agent ? agentMessage(request.agent, request.said ?? request.text) : request.said;
		await this.write();
		await this.writeConversation(record, [
			// The title and the transcript keep what was typed; `said` is what the task's model is sent,
			// where the reader ran one of the project's commands.
			{ role: 'user', text: request.text, id: newId(), ...commandOf({ said, command: request.command }), ...(request.named?.length ? { named: request.named } : {}) },
			{ role: 'assistant', text: '', model },
		]);
		this.fire('started', record);
		void this.pump();
		return { started: record };
	}

	/** The same task, asked something else, in the worktree it already has. */
	// `named` is written onto the turn here as well as in `start`. It was accepted and then dropped,
	// so a follow-up that named a file - or, now, pointed at a range or a folder - reached the agent
	// as a bare sentence with nothing to read.
	async continueTask(id: string, request: { readonly text: string; readonly said?: string; readonly command?: Turn['command']; readonly model?: string; readonly named?: readonly string[] }): Promise<StartOutcome> {
		const record = this.find(id);
		if (!record) {
			return { refused: 'That task is no longer here.', offerPanel: false };
		}
		if (!verbsFor(record.status).includes('continue')) {
			return { refused: 'That task cannot be continued from here.', offerPanel: false };
		}
		if (!request.text.trim()) {
			return { refused: 'Say what the task is.', offerPanel: false };
		}
		this.patch(id, { status: 'queued', ...(request.model ? { model: request.model } : {}) });
		const conversation = this.deps.conversations.find(record.conversationId);
		const turns = [...(conversation?.turns ?? [])];
		turns.push(
			{ role: 'user', text: request.text, id: newId(), ...commandOf(request), ...(request.named?.length ? { named: request.named } : {}) },
			{ role: 'assistant', text: '', model: request.model ?? record.model });
		await this.writeConversation(this.find(id)!, turns);
		this.fire('changed', this.find(id)!);
		void this.pump();
		return { started: this.find(id)! };
	}

	// --- what a running task asks and answers ------------------------------------------------------

	/** The reader's answer to a question a task is holding on. */
	answer(id: string, decision: Approval): void {
		const one = this.live.get(id);
		const record = this.find(id);
		if (!one?.pending || !record) {
			return;
		}
		const asking = one.asking;
		one.pending(decision);
		one.pending = undefined;
		one.asking = undefined;
		if (decision === 'always' && asking) {
			void allowCommandPrefix(asking);
		}
		this.patch(id, { status: 'running', question: undefined });
	}

	stop(id: string): void {
		const one = this.live.get(id);
		if (!one) {
			// Queued and never started: it simply leaves the queue.
			const record = this.find(id);
			if (record && isLive(record.status)) {
				this.move(id, 'stop', { stoppedBy: 'you' });
			}
			return;
		}
		one.pending?.('skip');
		one.pending = undefined;
		one.aborter.abort();
		one.run.stop();
	}

	// --- bringing the work home --------------------------------------------------------------------

	/**
	 * Writes what the task changed into the reader's own checkout, and leaves it unstaged.
	 *
	 * Per file, never per task: a change of the reader's in one file is a reason to leave that file
	 * alone and no reason at all to leave the other three - which is the complaint every editor that
	 * shipped this before is still carrying, because they refuse the whole apply until the working
	 * tree is clean. The base is the last Apply's commit where there was one, so a task continued
	 * and applied twice does not read its own first Apply as the reader's uncommitted work.
	 */
	async apply(id: string): Promise<string> {
		this.applying++;
		try {
			return await this.applyNow(id);
		} finally {
			// A save the apply set off arrives a moment after it; the flag outlives it by that much.
			setTimeout(() => { this.applying = Math.max(0, this.applying - 1); }, 1500);
		}
	}

	private async applyNow(id: string): Promise<string> {
		const record = this.find(id);
		if (!record) {
			return 'That task is no longer here.';
		}
		const git = this.deps.git;
		const from = record.applied?.head ?? record.baseCommit;
		const rows = await git.nameStatus(record.worktreePath, from);
		if (rows.length === 0) {
			return record.applied ? alreadyAppliedSentence(record.title) : nothingToReviewSentence();
		}
		const binary = new Set((await git.numstat(record.worktreePath, from)).filter(one => one.binary).map(one => one.path));
		const touched: TouchedFile[] = rows.map(one => ({ path: one.path, kind: one.kind, ...(binary.has(one.path) ? { binary: true } : {}) }));
		const paths = touched.map(one => one.path);

		const dirtyOnDisk = new Set((await git.status(record.repoRoot, paths)).map(one => one.path));
		const dirtyInEditor = new Set(vscode.workspace.textDocuments
			.filter(document => document.isDirty)
			.map(document => this.relativeToRepo(record.repoRoot, document.uri))
			.filter((one): one is string => one !== undefined));
		const existsInMain = new Set<string>();
		for (const one of paths) {
			try {
				await fs.promises.stat(path.join(record.repoRoot, one));
				existsInMain.add(one);
			} catch {
				// Not there, which is what an added file looks like and what a deleted one has become.
			}
		}
		// A file is only in the reader's way where its text differs from the base this patch is
		// against. Asked of every task and not only of one that has been applied before: the base is
		// the reader's own files as they were when they delegated, so the file they were halfway
		// through editing is dirty against `HEAD` and identical to the base - and the first version
		// of this refused it, which is to say it refused the ordinary case.
		const unchangedSinceBase = new Set<string>();
		for (const one of dirtyOnDisk) {
			const atBase = await this.textAt(record, from, one);
			const now = await this.textOnDisk(record.repoRoot, one);
			if (atBase !== undefined && atBase === now) {
				unchangedSinceBase.add(one);
			}
		}

		const plan = planApply({ touched, dirtyOnDisk, dirtyInEditor, existsInMain, unchangedSinceBase });
		if (plan.apply.length === 0) {
			return applyReport({
				title: record.title, applied: 0, added: 0, removed: 0,
				refused: plan.refused, conflicts: [],
			});
		}

		// The copies come first, and before anything is written: the way back from an Apply is the
		// panel's own undo, which is one `applyEdit` over what these hold.
		const turn = applyTurnId(record.id, record.turns);
		this.deps.checkpoints.begin(record.conversationId, turn, `Apply "${record.title}" to the workspace`);
		for (const one of plan.apply) {
			const before = await this.textOnDisk(record.repoRoot, one);
			await this.deps.checkpoints.touch(turn, one, before);
		}

		const conflicts: string[] = [];
		const patch = await git.patchBetween(record.worktreePath, from, plan.apply);
		const checked = await git.checkPatch(record.repoRoot, patch);
		if (checked.code === 0) {
			await git.applyPatch(record.repoRoot, patch);
		} else {
			// The patch will not land whole - the reader's HEAD moved, or one of these files was
			// already partly theirs. Three-way per file, against the task's own base: what does not
			// overlap merges, and what does keeps its markers where a person can see them.
			for (const one of touched.filter(each => plan.apply.includes(each.path))) {
				const merged = await this.mergeOne(record, from, one);
				if (merged === 'conflict') {
					conflicts.push(one.path);
				}
			}
		}

		await this.settleAll(turn, plan.apply, plan.apply.map(one => vscode.Uri.file(path.join(record.repoRoot, one))));

		const counts = countsOf((await git.numstat(record.worktreePath, from)).filter(one => plan.apply.includes(one.path)));
		const moved = await this.movedSince(record);
		const report = applyReport({
			title: record.title,
			applied: plan.apply.length,
			added: counts.added,
			removed: counts.removed,
			refused: plan.refused,
			conflicts,
			...(moved > 0 ? { movedCommits: moved } : {}),
		});

		const conversation = this.deps.conversations.find(record.conversationId);
		const turns = [...(conversation?.turns ?? [])];
		turns.push(
			{ role: 'user', text: 'Apply to workspace', id: turn },
			{ role: 'assistant', text: report, of: turn, model: record.model },
		);
		const head = await git.head(record.worktreePath);
		this.patch(record.id, {
			status: 'applied',
			applied: { at: Date.now(), turn, files: plan.apply.length, head },
		});
		await this.writeConversation(this.find(record.id)!, turns);
		return report;
	}

	/** Takes the worktree down and leaves the branch, which is the way to look at the work later. */
	async keep(id: string): Promise<string> {
		const record = this.find(id);
		if (!record) {
			return '';
		}
		const taken = await this.takeWorktreeDown(record);
		if (taken) {
			return taken;
		}
		this.move(id, 'keep');
		return keptSentence(record.branch);
	}

	/** Takes the worktree and the branch down, after a question naming what goes with them. */
	async discard(id: string): Promise<void> {
		const record = this.find(id);
		if (!record) {
			return;
		}
		if (record.status !== 'lost') {
			const asked = discardQuestion(record);
			const answer = await vscode.window.showWarningMessage(
				asked.message,
				{ modal: true, ...(asked.detail ? { detail: asked.detail } : {}) },
				asked.button);
			if (answer !== asked.button) {
				return;
			}
			const taken = await this.takeWorktreeDown(record);
			if (taken) {
				void vscode.window.showWarningMessage(taken, OPEN_FOLDER).then(pressed => {
					if (pressed === OPEN_FOLDER) {
						void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(record.worktreePath));
					}
				});
				return;
			}
			await this.deps.git.deleteBranch(record.repoRoot, record.branch).catch(() => { /* gone already, or checked out somewhere */ });
		}
		this.forget(id);
	}

	/** Drops the record. The conversation stays: it is a transcript, and it is the reader's. */
	forget(id: string): void {
		const record = this.find(id);
		if (!record) {
			return;
		}
		this.ledger = this.ledger.filter(one => one.id !== id);
		void this.write();
		this.changed.fire({ kind: 'removed', task: record });
	}

	async review(id: string): Promise<void> {
		const record = this.find(id);
		if (!record) {
			return;
		}
		if (!await this.deps.review.open(record)) {
			void vscode.window.showInformationMessage(nothingToReviewSentence());
		}
	}

	/**
	 * What the task has changed, file by file, against the base it started from. Empty where the
	 * worktree is gone or git cannot be asked: the window says nothing changed rather than failing.
	 */
	async changedFiles(id: string): Promise<{ readonly names: readonly NameStatusRow[]; readonly counts: readonly NumstatRow[] }> {
		const record = this.find(id);
		if (!record || !hasWorktree(record.status) || !record.baseCommit) {
			return { names: [], counts: [] };
		}
		const [names, counts] = await Promise.all([
			this.deps.git.nameStatus(record.worktreePath, record.baseCommit).catch(() => []),
			this.deps.git.numstat(record.worktreePath, record.baseCommit).catch(() => []),
		]);
		return { names, counts };
	}

	/** One file's change, opened from the window's list of files. */
	async reviewFile(id: string, relative: string, kind: string): Promise<void> {
		const record = this.find(id);
		if (record && hasWorktree(record.status)) {
			await this.deps.review.openFile(record, relative, kind);
		}
	}

	async openInNewWindow(id: string): Promise<void> {
		const record = this.find(id);
		if (record) {
			await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(record.worktreePath), { forceNewWindow: true });
		}
	}

	// --- coming back -------------------------------------------------------------------------------

	/**
	 * What the window found when it opened, put in order.
	 *
	 * A task recorded as running was cut off when the editor closed - its loop is gone and its work
	 * is uncommitted in the worktree, so it is committed here and the row offers a way on. A task
	 * whose folder is not there any more is lost, and the only thing removed is this extension's own
	 * admin entry: `git worktree prune` would drop every stale entry in the repository, including
	 * ones another tool made.
	 */
	async reconcile(): Promise<void> {
		const now = Date.now();
		const before = this.ledger;
		// A task whose folder was never made has not lost one: `baseCommit` is written only once the
		// worktree exists and its base is committed, so an empty one is a task that was queued when
		// the window closed. Telling that reader their worktree is gone would name a thing that never
		// was, and take away the Continue that is the honest offer.
		const started = new Set(this.ledger.filter(one => one.baseCommit !== '').map(one => one.worktreePath));
		this.ledger = reconcileRecords(this.ledger, one => !started.has(one) || fs.existsSync(one), now);
		this.interruptedAtActivation = this.ledger.filter((one, at) => one.status === 'interrupted' && before[at]?.status !== 'interrupted').length;
		for (const record of this.ledger) {
			if (record.status === 'interrupted' && fs.existsSync(record.worktreePath)) {
				try {
					const done = await this.deps.git.commitAll(record.worktreePath, turnMessageFor(record.turns + 1, record.title, 'interrupted'));
					if (done.committed) {
						this.setRecord(record.id, { turns: record.turns + 1, counts: countsOf(await this.deps.git.numstat(record.worktreePath, record.baseCommit)) });
					}
				} catch {
					// An index left locked by a killed editor. The work is still there and the row says
					// what happened; nothing here is worth an interruption.
				}
				this.setRecord(record.id, { lastLabel: interruptedSentence() });
			}
			if (record.status === 'lost') {
				await this.dropAdminDir(record);
			}
		}
		await this.write();
		if (this.ledger.length > 0) {
			this.changed.fire({ kind: 'changed', task: this.ledger[this.ledger.length - 1] });
		}
	}

	// --- the loop ----------------------------------------------------------------------------------

	/** Starts whatever has a slot. Called on every start, every ending and every continuation. */
	private async pump(): Promise<void> {
		const running = this.ledger.filter(one => isLive(one.status) && one.status !== 'queued').map(one => one.id);
		const queued = this.ledger.filter(one => one.status === 'queued').map(one => ({ id: one.id, enqueuedAt: one.updatedAt }));
		for (const id of planNext({ maxParallel: this.setting('maxParallel', 3), running, queued })) {
			void this.runTask(id);
		}
	}

	private async runTask(id: string): Promise<void> {
		const record = this.find(id);
		if (!record || this.live.has(id)) {
			return;
		}
		const aborter = new AbortController();
		const commands = new CommandRunner(() => this.find(id)?.worktreePath, terminalNameFor(record.title));
		const fresh = record.baseCommit === '';
		this.move(id, fresh ? 'setup' : 'run');

		let setupSteps: Step[] = [];
		let install: string | undefined;
		let linked: string[] = [];
		let setupExit: number | null | undefined;
		try {
			if (fresh) {
				const made = await this.makeWorktree(id, aborter.signal, commands);
				setupSteps = made.steps;
				install = made.install;
				linked = made.linked;
				setupExit = made.setupExit;
				this.move(id, 'run');
			} else {
				linked = [...(record.linked ?? [])];
				install = undefined;
			}
		} catch (error) {
			commands.dispose();
			this.move(id, 'fail', { error: messageOf(error) });
			await this.write();
			this.fire('failed', this.find(id)!);
			void this.pump();
			return;
		}

		const settled = this.find(id)!;
		const checkout = () => `${checkoutParagraph({
			repoName: path.basename(settled.repoRoot),
			worktreePath: settled.worktreePath,
			...(install ? { install } : {}),
			...(linked.length ? { linked } : {}),
		})}${setupExit !== undefined && setupExit !== 0 ? `\n${setupNote(setupExit ?? null, this.setting<string>('setupCommand', ''))}` : ''}`;
		const hooks = {
			patch: (fields: Partial<TaskRecord>) => this.patch(id, fields),
			turns: () => this.tellWatchers(id),
		};
		// Who this task's agent may hand work to, read now so an agent file edited since applies.
		const catalog = settled.agent ? (await this.deps.agents.catalog().catch(() => ({ agents: [] as TaskAgent[] }))).agents : [];
		const helpers = delegatesOf(catalog.find(one => one.id === settled.agent?.id), catalog);
		// Claude Code and Codex do the work themselves, so a task on either is that agent in the
		// worktree; any other model is driven by the panel's own loop there.
		let run: Live['run'];
		if (splitModel(settled.model)?.service === 'codex-cli') {
			run = new CodexTaskRun({
				worktreePath: settled.worktreePath,
				branch: settled.branch,
				title: settled.title,
				model: settled.model,
				baseCommit: settled.baseCommit,
				git: this.deps.git,
				repoRoot: settled.repoRoot,
				checkout,
				readOnly: settled.agent?.readOnly === true,
				briefNamesHelpers: helpers.length > 0,
				setupSteps,
			}, hooks);
		} else if (drivesAgentHere(settled.model)) {
			run = new ClaudeTaskRun({
				worktreePath: settled.worktreePath,
				branch: settled.branch,
				title: settled.title,
				model: settled.model,
				baseCommit: settled.baseCommit,
				git: this.deps.git,
				server: this.deps.approvals,
				checkout,
				allowedCommands: () => readAgentSettings().allowedCommands,
				readOnly: settled.agent?.readOnly === true,
				helpers,
				ask: (kind, what, because, offerAlways) => this.ask(id, what, because, offerAlways, kind),
				setupSteps,
			}, hooks);
		} else {
			run = this.loopRun(id, settled, commands, checkout, setupSteps, hooks, helpers);
		}
		run.turnCount = settled.turns;

		const one: Live = { run, commands, aborter };
		this.live.set(id, one);
		this.takeHold(settled.model);

		const conversation = this.deps.conversations.find(settled.conversationId);
		const stored = [...(conversation?.turns ?? [])];
		// The last question and the empty answer beside it were written when the task was started or
		// continued; the run takes them from here so a reload does not lose the sentence.
		const question = (stored[stored.length - 2] ?? { role: 'user' as const, text: settled.title, id: newId() }) as Turn;
		run.turns.push(...stored.slice(0, -2));

		let outcome;
		try {
			// The files the reader named travel on the question, not on the call: two tasks may be
			// started a second apart, and a list passed down from whichever start ran the pump would
			// be the other one's.
			outcome = await run.runTurn(question, question.named ?? []);
		} catch (error) {
			this.live.delete(id);
			this.dropHold(settled.model);
			commands.dispose();
			this.move(id, 'fail', { error: messageOf(error) });
			await this.finish(id, 'failed');
			return;
		}
		this.live.delete(id);
		this.dropHold(settled.model);

		this.setRecord(id, {
			turns: run.turnCount,
			counts: outcome.counts.files > 0 || outcome.status !== 'failed' ? outcome.counts : this.find(id)!.counts,
			...(outcome.outOfSteps ? { outOfSteps: true } : {}),
		});
		this.move(id, outcome.status === 'done' ? 'finish' : outcome.status === 'failed' ? 'fail' : 'stop', {
			...(outcome.error ? { error: outcome.error } : {}),
			...(outcome.stoppedBy ? { stoppedBy: outcome.stoppedBy } : {}),
		});
		await this.writeConversation(this.find(id)!, run.turns);
		await this.finish(id, outcome.status === 'done' ? 'finished' : outcome.status === 'failed' ? 'failed' : 'stopped');
	}

	/** The panel's own loop in the worktree, behind the gate that takes turns with the panel. */
	private loopRun(id: string, settled: TaskRecord, commands: CommandRunner, checkout: () => string, setupSteps: Step[], hooks: TaskRunHooks, helpers: readonly TaskAgent[]): TaskRun {
		const readOnly = settled.agent?.readOnly === true;
		const searchable = () => this.deps.index?.searchable() === true;
		// The tools a run in this worktree is taught: none that write for a read-only agent, and the
		// delegation tool only for the task itself - a helper is never taught it, so no cycle forms.
		const taughtFor = (writes: boolean, delegates: readonly TaskAgent[]) => backgroundTools(searchable(), delegates.length ? [delegateSpec(delegates)] : [])
			.filter(one => writes || !WRITING_TOOLS.has(one.name));
		let delegated = 0;
		// Called only once the run below is answering a turn, by which time `run` is there.
		const delegate = async (call: ToolCall, signal: AbortSignal): Promise<ToolOutcome | undefined> => {
			if (call.name !== DELEGATE_TOOL) {
				return undefined;
			}
			const asked = call.args['agent'] ?? '';
			const task = call.args['task'] ?? '';
			const refused = whyNotDelegate(asked, task, helpers, delegated);
			if (refused) {
				return { ok: false, body: refused, label: `Could not hand work on: ${refused}` };
			}
			delegated++;
			const helper = helpers.find(one => one.id === asked.trim().toLowerCase())!;
			const started = Date.now();
			// A helper is never given more than the task: a read-only task's helper reads too.
			const done = await run.aside(agentMessage(helper, task), taughtFor(!readOnly && !helper.readOnly, []), signal,
				label => this.patch(id, { lastLabel: delegateLabel(helper.name, task, 'running', label) }));
			return {
				ok: done.failure === undefined,
				body: delegateBody(helper.name, done.text, done.wrote, done.failure),
				label: delegateLabel(helper.name, task, done.failure === undefined ? 'done' : 'failed'),
				detail: delegateDetail(done.steps, done.text),
				ms: Date.now() - started,
			};
		};
		const tools = this.toolsFor(settled, commands, id, delegate);
		const provider = new GatedProvider(this.deps.provider, this.deps.gate, { id, title: `"${settled.title}"` }, {
			waiting: (model, heldBy) => this.patch(id, { status: 'waiting', waitingOn: { model, heldBy: heldBy?.title ?? 'the panel' } }),
			acquired: () => this.patch(id, { status: 'running', waitingOn: undefined, busy: undefined }),
			busy: (attempt, nextInMs) => this.patch(id, { busy: { attempt, nextInMs } }),
		});
		const run: TaskRun = new TaskRun({
			worktreePath: settled.worktreePath,
			repoName: path.basename(settled.repoRoot),
			branch: settled.branch,
			title: settled.title,
			model: settled.model,
			baseCommit: settled.baseCommit,
			git: this.deps.git,
			provider,
			tools,
			limits: () => {
				const settings = readAgentSettings();
				return { maxSteps: settings.maxSteps, contextWindow: settings.contextWindow };
			},
			// A read-only agent is not taught the tools that write: a call to one is then a tool it was
			// never given, which the loop already refuses.
			taught: async () => taughtFor(!readOnly, helpers),
			rules: () => this.deps.rules.read(undefined, 8000, vscode.workspace.isTrusted),
			// Handed the rules this turn already read: `read` walks 26 candidate paths, which is a
			// round trip each over a remote file system, and reading them twice a turn buys nothing.
			tests: read => this.testsFor(settled.worktreePath, read),
			checkout,
			...(this.deps.provider.contextLimit ? { contextLimit: (model: string) => this.deps.provider.contextLimit!(model) } : {}),
			setupSteps,
		}, hooks);
		return run;
	}

	private async finish(id: string, kind: TaskEvent['kind']): Promise<void> {
		await this.write();
		const record = this.find(id);
		if (record) {
			this.changed.fire({ kind, task: record });
		}
		void this.pump();
	}

	// --- making the copy ---------------------------------------------------------------------------

	/**
	 * A worktree of the repository, holding the reader's files as they are right now.
	 *
	 * Carried in and committed, so the review has one base and it is the one a person recognises.
	 * A failure here takes the half-made worktree and its branch away again: the main checkout is
	 * never touched by any of it, and a folder nobody can explain is worse than no folder.
	 */
	private async makeWorktree(id: string, signal: AbortSignal, commands: CommandRunner): Promise<{ steps: Step[]; install?: string; linked: string[]; setupExit?: number | null }> {
		const record = this.find(id)!;
		const git = this.deps.git;
		const steps: Step[] = [];
		this.patch(id, { lastLabel: setupLabel('worktree') });

		const baseHead = await git.verifyHead(record.repoRoot) ?? '';
		let worktreePath = record.worktreePath;
		try {
			await fs.promises.mkdir(path.dirname(worktreePath), { recursive: true });
		} catch {
			// The folder beside the repository is not writable - a read-only checkout, or a mount that
			// says no. The copy goes into this extension's own storage instead, and the row says where.
			worktreePath = fallbackWorktreeFolderFor(
				this.deps.context.globalStorageUri.fsPath, record.repoRoot,
				slugOf(record.title), record.branch.slice(record.branch.lastIndexOf('-') + 1));
			await fs.promises.mkdir(path.dirname(worktreePath), { recursive: true });
		}
		this.setRecord(id, { worktreePath, baseHead });

		try {
			await git.addWorktree(record.repoRoot, worktreePath, record.branch);
		} catch (error) {
			throw new Error(`The worktree could not be made: ${messageOf(error)}`);
		}
		steps.push({ kind: 'tool', label: setupDone({ kind: 'worktree', path: worktreePath }), state: 'done' });
		await git.writeMarker(record.repoRoot, worktreePath, markerText({ taskId: id, createdAt: Date.now(), repoRoot: record.repoRoot }))
			.catch(() => { /* Marked or not, the ledger knows it; the marker is for the next window. */ });

		let baseCommit = baseHead;
		let snapshot = { tracked: 0, untracked: 0 };
		try {
			const dirty = await git.status(record.repoRoot);
			if (dirty.length > 0 && await this.mayCarry(record.repoRoot, dirty.filter(one => one.index === '?').map(one => one.path), record.routine !== undefined)) {
				this.patch(id, { lastLabel: setupLabel('carry') });
				const carried = await git.carryIn(record.repoRoot, worktreePath);
				const committed = await git.commitAll(worktreePath, BASE_MESSAGE);
				baseCommit = committed.head;
				snapshot = carried;
				steps.push({ kind: 'tool', label: setupDone({ kind: 'carry', tracked: carried.tracked, untracked: carried.untracked }), state: 'done' });
			}
		} catch (error) {
			await this.removeHalfMade(record.repoRoot, worktreePath, record.branch);
			throw new Error(`Your uncommitted changes could not be copied into the worktree: ${messageOf(error)}`);
		}
		this.setRecord(id, { baseCommit, snapshot });

		const setup = await setUpWorktree({
			repoRoot: record.repoRoot,
			worktreePath,
			git,
			commands,
			signal,
			trusted: vscode.workspace.isTrusted,
			onLabel: label => this.patch(id, { lastLabel: label }),
		});
		steps.push(...setup.steps);
		this.setRecord(id, {
			setup: { copied: setup.copied, tasksRun: setup.tasksRun, ...(setup.setupExit !== undefined ? { setupExit: setup.setupExit } : {}) },
			...(setup.linked.length ? { linked: setup.linked } : {}),
		});
		return {
			steps,
			...(setup.install ? { install: setup.install } : {}),
			linked: setup.linked,
			...(setup.setupExit !== undefined ? { setupExit: setup.setupExit } : {}),
		};
	}

	/** Whether an unusually large set of untracked files travels. A start is a gesture, so it may ask. */
	private async mayCarry(repoRoot: string, untracked: readonly string[], unattended: boolean): Promise<boolean> {
		if (untracked.length === 0) {
			return true;
		}
		let bytes = 0;
		for (const one of untracked) {
			try {
				bytes += (await fs.promises.stat(path.join(repoRoot, one))).size;
			} catch {
				// Gone between the listing and the question; it will simply not be copied.
			}
		}
		if (untracked.length <= MOST_CARRIED_FILES && bytes <= MOST_CARRIED_BYTES) {
			return true;
		}
		// A routine starts with nobody there to answer a modal: it starts from the last commit, which
		// the task's base line then says.
		if (unattended) {
			return false;
		}
		const asked = carryQuestion(untracked.length, Math.round(bytes / 1e6));
		const answer = await vscode.window.showWarningMessage(asked.message, { modal: true, detail: asked.detail }, asked.carry, asked.fromHead);
		return answer === asked.carry;
	}

	private async removeHalfMade(repoRoot: string, worktreePath: string, branch: string): Promise<void> {
		await this.deps.git.removeWorktree(repoRoot, worktreePath).catch(() => { /* never made, or already gone */ });
		await this.deps.git.deleteBranch(repoRoot, branch).catch(() => { /* the same */ });
	}

	/** A branch name nobody has taken. Three tries, then the reader is told rather than guessed at. */
	private async freeName(repoRoot: string, title: string): Promise<{ branch: string; worktreePath: string }> {
		const slug = slugOf(title);
		for (let attempt = 0; attempt < 3; attempt++) {
			const id = shortId();
			const branch = branchNameFor(slug, id);
			if (!await this.deps.git.branchExists(repoRoot, branch)) {
				return { branch, worktreePath: worktreeFolderFor(repoRoot, slug, id) };
			}
		}
		const id = shortId();
		return { branch: branchNameFor(slug, id), worktreePath: worktreeFolderFor(repoRoot, slug, id) };
	}

	// --- the tools a task is given -----------------------------------------------------------------

	/**
	 * The seven file and command tools, rooted at the worktree.
	 *
	 * No browser and no `get_problems`: there is one browser and one page per window, and a
	 * language server only looks at a file that is in a tab. Neither can answer for a folder nobody
	 * has open, and a tool that is taught and then refuses has spent a step. No server's tools
	 * either, in this first version - the agreements they run under are the panel's, and a task
	 * running unattended is not the panel.
	 */
	private toolsFor(record: TaskRecord, commands: CommandRunner, id: string, elsewhere?: (call: ToolCall, signal: AbortSignal) => Promise<ToolOutcome | undefined>): WorktreeTools {
		const searchable = this.deps.index?.searchable() === true ? this.deps.index : undefined;
		return new WorktreeTools(
			record.worktreePath,
			commands,
			() => readAgentSettings(),
			(what, because, offerAlways) => this.ask(id, what, because, offerAlways),
			// The prefix is written down where the decision is made, so that an "always" answered on
			// a row and an "always" answered in the panel's own modal are the same one setting.
			async () => { /* see `answer` */ },
			elsewhere,
			searchable,
		);
	}

	/** What a task asks the reader, and how it waits. Never a modal: nobody is looking at the screen. */
	private ask(id: string, what: string, because: string, offerAlways: boolean, given?: TaskQuestion['kind']): Promise<Approval> {
		const one = this.live.get(id);
		if (!one) {
			return Promise.resolve('skip');
		}
		// One question on the row at a time. Claude Code may ask about two actions at once, and a second
		// question put over the first would leave the first waiting for an answer that can never come.
		const asked = (one.asked ?? Promise.resolve('skip' as Approval)).then(() => this.askNow(id, what, because, offerAlways, given));
		one.asked = asked;
		return asked;
	}

	private askNow(id: string, what: string, because: string, offerAlways: boolean, given?: TaskQuestion['kind']): Promise<Approval> {
		const one = this.live.get(id);
		if (!one) {
			return Promise.resolve('skip');
		}
		// The loop's executor says what it wants as the modal would ("change src/a.ts"); Claude Code's
		// rules name the kind outright, with the thing alone.
		const kind: TaskQuestion['kind'] = given ?? (what.startsWith('change ') ? 'change'
			: what.startsWith('create ') ? 'create'
				: what.startsWith('replace ') ? 'replace' : 'command');
		const question: TaskQuestion = { kind, what: given || kind === 'command' ? what : what.slice(what.indexOf(' ') + 1), because, offerAlways, askedAt: Date.now() };
		one.asking = kind === 'command' ? what : undefined;
		this.patch(id, { status: 'needsYou', question });
		void this.write();
		const record = this.find(id);
		if (record) {
			this.changed.fire({ kind: 'needsYou', task: record });
		}
		return new Promise<Approval>(resolve => { one.pending = resolve; });
	}

	// --- the ledger --------------------------------------------------------------------------------

	/**
	 * How a task's turn checks itself, or nothing.
	 *
	 * Three differences from the panel's, all of them about nobody being here: the command is only
	 * ever one somebody already settled - `AGENTS.md`, the setting, or the answer the panel
	 * remembers - and a task never asks; and a worktree that has no dependencies installed is not a
	 * place where a red suite means anything, so it is said outright instead of being run. Without
	 * that last check the ordinary case would be three rounds of a model trying to fix a missing
	 * `node_modules` in a folder nobody is looking at.
	 */
	private async testsFor(worktreePath: string, read: Read): Promise<TestsHook | undefined> {
		const settings = readAgentSettings();
		// The same two gates the panel keeps: the reader's switch, and never running something
		// through a tool this run was not taught.
		if (!settings.runTests || !backgroundTools(this.deps.index?.searchable() === true, []).some(one => one.name === 'run_command')) {
			return undefined;
		}
		const chosen = chooseTestCommand({
			setting: vscode.workspace.isTrusted ? settings.testCommand : '',
			remembered: rememberedTestCommand(this.deps.context.workspaceState.get<KeptTestCommand>(TEST_COMMAND_KEY)),
			...(read.tests ? { fromRules: read.tests } : {}),
		});
		const missing = await dependenciesMissing(worktreePath);
		return {
			...(chosen && !noTests(chosen) && !missing ? { known: chosen } : {}),
			writeTests: settings.writeTests,
			resolve: async () => (missing
				? { none: 'this copy of the repository has no node_modules — set nexusAi.tasks.linkDependencies or a setup command' }
				// `unknown`: nobody said how, rather than "there are no tests here" - so a change with
				// no test beside it is still worth asking about, which is what a task would otherwise
				// never do.
				: { none: 'nothing here says how this project runs its tests, and a background task does not ask', unknown: true }),
		};
	}

	private setting<T>(name: string, fallback: T): T {
		return vscode.workspace.getConfiguration('nexusAi').get<T>(`tasks.${name}`, fallback);
	}

	private setRecord(id: string, fields: Partial<TaskRecord>): void {
		this.ledger = this.ledger.map(one => one.id === id ? { ...one, ...fields, updatedAt: Date.now() } : one);
	}

	/** A field or two changed while the task runs: written down, and whoever is drawing is told. */
	private patch(id: string, fields: Partial<TaskRecord>): void {
		const before = this.find(id);
		if (!before) {
			return;
		}
		this.setRecord(id, fields);
		const after = this.find(id)!;
		if (before.status !== after.status) {
			void this.write();
		}
		this.changed.fire({ kind: 'changed', task: after });
	}

	private move(id: string, event: Parameters<typeof transition>[1], fields: Partial<TaskRecord> = {}): void {
		const record = this.find(id);
		if (!record) {
			return;
		}
		const next = transition(record, event, Date.now());
		this.ledger = this.ledger.map(one => one.id === id ? { ...next, ...fields } : one);
		this.changed.fire({ kind: 'changed', task: this.find(id)! });
	}

	private fire(kind: TaskEvent['kind'], task: TaskRecord): void {
		this.changed.fire({ kind, task });
	}

	private async write(): Promise<void> {
		await this.deps.context.workspaceState.update(TASKS_KEY, this.ledger);
	}

	private async writeConversation(record: TaskRecord, turns: readonly Turn[]): Promise<void> {
		await this.deps.conversations.put({
			id: record.conversationId,
			title: record.title,
			updatedAt: Date.now(),
			turns,
			task: record.id,
		}, new Set(this.ledger.filter(one => isLive(one.status)).map(one => one.conversationId)));
	}

	private tellWatchers(id: string): void {
		const one = this.live.get(id);
		for (const listener of this.watchers.get(id) ?? []) {
			listener();
		}
		// Written down every few seconds while it runs, so a window that dies mid-turn still has the
		// answer as far as it got. The panel draws from the run, not from this.
		const now = Date.now();
		if (one && (one.written ?? 0) + WRITE_EVERY_MS < now) {
			one.written = now;
			const record = this.find(id);
			if (record) {
				void this.writeConversation(record, one.run.turns);
			}
		}
	}

	// --- odds and ends -----------------------------------------------------------------------------

	private takeHold(model: string): void {
		if (splitModel(model) !== undefined) {
			return;
		}
		this.holders++;
		if (this.holders === 1) {
			this.hold = this.deps.index?.hold();
		}
	}

	private dropHold(model: string): void {
		if (splitModel(model) !== undefined) {
			return;
		}
		this.holders = Math.max(0, this.holders - 1);
		if (this.holders === 0) {
			this.hold?.dispose();
			this.hold = undefined;
		}
	}

	/** Whether the backend a local model lives in is answering at all. Cloud services are asked nothing. */
	private async answers(model: string): Promise<boolean> {
		if (splitModel(model) !== undefined) {
			return true;
		}
		const asked = this.deps.provider.status().then(one => one.available).catch(() => false);
		return await Promise.race([asked, new Promise<boolean>(resolve => setTimeout(() => resolve(false), STATUS_TIMEOUT_MS))]);
	}

	private relativeToRepo(repoRoot: string, uri: vscode.Uri): string | undefined {
		const relative = path.relative(repoRoot, uri.fsPath);
		return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative.replace(/\\/g, '/') : undefined;
	}

	private async textOnDisk(root: string, relative: string): Promise<string | undefined> {
		try {
			return await fs.promises.readFile(path.join(root, relative), 'utf8');
		} catch {
			return undefined;
		}
	}

	private async textAt(record: TaskRecord, ref: string, relative: string): Promise<string | undefined> {
		try {
			return (await this.deps.git.show(record.worktreePath, ref, relative)).toString('utf8');
		} catch {
			return undefined;
		}
	}

	/** One file, merged three ways against the task's own base. Says whether the markers went in. */
	private async mergeOne(record: TaskRecord, from: string, file: TouchedFile): Promise<'clean' | 'conflict'> {
		const at = path.join(record.repoRoot, file.path);
		const theirs = file.kind === 'D' ? undefined : await this.textAt(record, 'HEAD', file.path);
		if (file.kind === 'D') {
			await fs.promises.rm(at, { force: true });
			return 'clean';
		}
		if (theirs === undefined) {
			return 'clean';
		}
		const ours = await this.textOnDisk(record.repoRoot, file.path);
		const base = await this.textAt(record, from, file.path);
		if (ours === undefined || base === undefined) {
			await fs.promises.mkdir(path.dirname(at), { recursive: true });
			await fs.promises.writeFile(at, theirs, 'utf8');
			return 'clean';
		}
		const merged = await this.deps.git.mergeFile(ours, base, theirs);
		await fs.promises.writeFile(at, merged.text, 'utf8');
		return merged.conflicted ? 'conflict' : 'clean';
	}

	/**
	 * What each applied file became, recorded against the copy taken before it.
	 *
	 * A file open in an editor is read by the watcher a moment after it changes on disk, so the
	 * settle waits for that - a copy recorded before the buffer caught up says the reader typed in
	 * it, and the next undo refuses to put it back.
	 */
	private async settleAll(turn: string, paths: readonly string[], uris: readonly vscode.Uri[]): Promise<void> {
		const open = new Set(vscode.workspace.textDocuments.map(one => one.uri.fsPath));
		const waiting = uris.filter(one => open.has(one.fsPath));
		if (waiting.length > 0) {
			await new Promise<void>(resolve => {
				const timer = setTimeout(() => { listener.dispose(); resolve(); }, 1500);
				const seen = new Set<string>();
				const listener = vscode.workspace.onDidChangeTextDocument(event => {
					seen.add(event.document.uri.fsPath);
					if (waiting.every(one => seen.has(one.fsPath))) {
						clearTimeout(timer);
						listener.dispose();
						resolve();
					}
				});
			});
		}
		for (let at = 0; at < paths.length; at++) {
			await this.deps.checkpoints.settle(turn, paths[at], uris[at]);
		}
	}

	/** How far the reader's own branch has moved since the task started, for the report's first line. */
	private async movedSince(record: TaskRecord): Promise<number> {
		try {
			const head = await this.deps.git.verifyHead(record.repoRoot);
			if (!head || head === record.baseHead) {
				return 0;
			}
			const counted = await this.deps.git.run(record.repoRoot, ['rev-list', '--count', `${record.baseHead}..HEAD`]);
			return counted.code === 0 ? Number.parseInt(counted.stdout.toString('utf8').trim(), 10) || 1 : 1;
		} catch {
			return 0;
		}
	}

	/** Takes a worktree off disk, or says why it would not. The links it made go first, and alone. */
	private async takeWorktreeDown(record: TaskRecord): Promise<string | undefined> {
		const taken = await tearDownLinks(record.worktreePath, record.linked ?? []);
		if (taken.refused) {
			return refusedSentence(record.worktreePath, taken.refused);
		}
		try {
			await this.deps.git.removeWorktree(record.repoRoot, record.worktreePath);
			return undefined;
		} catch (error) {
			return `Could not delete ${record.worktreePath}: ${messageOf(error)}. Close anything using that folder and try again.`;
		}
	}

	/** The admin entry of a worktree that is gone, removed only where it carries this extension's mark. */
	private async dropAdminDir(record: TaskRecord): Promise<void> {
		try {
			for (const one of await this.deps.git.orphanWorktrees(record.repoRoot)) {
				if (await this.deps.git.samePath(one.path, record.worktreePath)) {
					await fs.promises.rm(one.adminDir, { recursive: true, force: true });
					return;
				}
			}
		} catch {
			// The repository is not there either, or git will not answer. The row already says the
			// folder is gone, and an admin entry nobody can reach hurts nothing.
		}
	}
}

/**
 * What a question that ran one of the project's commands keeps beside what was typed: `said` is what
 * the task's model is sent, and `command` is what draws the pill in the task's own transcript. The
 * title and `text` stay what the reader typed.
 */
function agentRefOf(agent: TaskAgent): TaskAgentRef {
	return { id: agent.id, name: agent.name, icon: agent.icon, readOnly: agent.readOnly, from: agent.from, hash: agent.hash };
}

function commandOf(request: { readonly said?: string; readonly command?: Turn['command'] }): Partial<Turn> {
	return {
		...(request.said ? { said: request.said } : {}),
		...(request.command ? { command: request.command } : {}),
	};
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Re-exported so the palette command and the panel can offer the same button. */
export { RUN_IN_PANEL };

/**
 * Whether this copy of the repository is a Node project whose dependencies were never installed.
 *
 * A worktree starts without `node_modules` unless somebody asked for it (`tasks.linkDependencies`)
 * or a setup command put them there, and `npm test` in one is a red suite that says nothing about
 * the code. Checked rather than discovered from the output, because the point is not to run it.
 */
async function dependenciesMissing(worktreePath: string): Promise<boolean> {
	const there = async (name: string) => {
		try {
			await fs.promises.stat(path.join(worktreePath, name));
			return true;
		} catch {
			return false;
		}
	};
	return await there('package.json') && !(await there('node_modules'));
}
