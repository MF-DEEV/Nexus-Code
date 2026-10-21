/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { promises as fs } from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Agents } from './agents';
import { TaskAgent } from './pure/agents';
import { agentPin } from './pure/tasks/delegation';
import { titleOf } from './pure/history';
import {
	globMatches, isDue, mayRun, reflogSaysCommit, Routine, ROUTINES_KEY, RoutineTrigger, SAVE_SETTLE_MS, startedInLastDay, withRun,
} from './pure/routines';
import { isLive } from './pure/tasks/taskState';
import { looksLikeTests } from './pure/testLoop';
import { TaskManager } from './tasks/taskManager';
import { newId } from './turn';

/** How often the clock is looked at. A routine due at nine starts within a minute of nine. */
const TICK_MS = 60 * 1000;

/**
 * The routines, and what wakes them.
 *
 * What a routine is and every rule about when one may run are `pure/routines.ts`; this keeps them in
 * global state (this machine's, never the repository's), looks at the clock once a minute, and
 * listens for the three events a routine can wait for in the repository that is open: a commit (the
 * last line of `.git/logs/HEAD`, which a task's own commits never reach - a worktree keeps a reflog
 * of its own), a file saved, and a test command failing in a terminal. A routine that fires starts
 * an ordinary task, unattended, which the window and the toasts then say everything about.
 */
export class Routines implements vscode.Disposable {

	private readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChange = this.changed.event;
	private readonly disposables: vscode.Disposable[] = [];
	private timer: ReturnType<typeof setInterval> | undefined;
	/** The repository open in this window, once it has been found. */
	private repoRoot: string | undefined;
	private saveSettle: ReturnType<typeof setTimeout> | undefined;
	private readonly savedSince = new Set<string>();
	/** Routines between deciding to run and their task being written down. */
	private readonly firing = new Set<string>();

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly tasks: TaskManager,
		private readonly agents: Agents,
	) { }

	dispose(): void {
		clearInterval(this.timer);
		clearTimeout(this.saveSettle);
		for (const one of this.disposables) {
			one.dispose();
		}
		this.changed.dispose();
	}

	/** Finds the repository, looks at the clock, and starts listening. */
	async start(): Promise<void> {
		this.repoRoot = await this.tasks.repositoryHere();
		if (!this.repoRoot) {
			return;
		}
		this.timer = setInterval(() => void this.tick(), TICK_MS);
		void this.tick();
		await this.watchCommits(this.repoRoot);
		this.disposables.push(vscode.workspace.onDidSaveTextDocument(document => this.saved(document)));
		this.disposables.push(vscode.window.onDidEndTerminalShellExecution(event => {
			if (event.exitCode !== undefined && event.exitCode !== 0 && looksLikeTests(event.execution.commandLine.value)) {
				void this.wake('testsRed');
			}
		}));
		this.changed.fire();
	}

	/** This repository's routines, newest first. */
	list(): readonly Routine[] {
		return this.all().filter(one => one.repoRoot === this.repoRoot).sort((left, right) => right.createdAt - left.createdAt);
	}

	/** A routine made from what the window would have started now. */
	/** What a routine running as `id` is pinned to now, or undefined where that agent is gone. */
	private async pinOf(id: string): Promise<{ readonly agent: TaskAgent; readonly pin: string } | undefined> {
		const { agents } = await this.agents.catalog();
		const agent = agents.find(one => one.id === id);
		return agent ? { agent, pin: agentPin(agent, agents) } : undefined;
	}

	async add(request: { readonly prompt: string; readonly model: string; readonly agent?: TaskAgent; readonly trigger: RoutineTrigger }): Promise<string> {
		this.repoRoot ??= await this.tasks.repositoryHere();
		if (!this.repoRoot) {
			return 'A routine belongs to a git repository, and this folder is not one.';
		}
		if (!request.prompt.trim()) {
			return 'Say what the routine should do.';
		}
		const routine: Routine = {
			id: newId(),
			repoRoot: this.repoRoot,
			prompt: request.prompt.trim(),
			agent: request.agent?.id ?? '',
			agentHash: request.agent ? (await this.pinOf(request.agent.id))?.pin ?? request.agent.hash : '',
			agentName: request.agent?.name ?? '',
			model: request.model,
			trigger: request.trigger,
			enabled: true,
			createdAt: Date.now(),
			runs: [],
		};
		await this.save([...this.all(), routine]);
		return '';
	}

	/** On or off. Turned on again, a paused routine takes its agent's instructions as they are now. */
	async toggle(id: string): Promise<void> {
		const routine = this.all().find(one => one.id === id);
		if (!routine) {
			return;
		}
		if (routine.enabled && !routine.paused) {
			await this.update(id, { enabled: false });
			return;
		}
		const pinned = routine.agent ? await this.pinOf(routine.agent) : undefined;
		// From now: a routine turned on at ten does not run the nine o'clock it was off for.
		await this.update(id, { enabled: true, paused: undefined, lastDueAt: Date.now(), ...(pinned ? { agentHash: pinned.pin, agentName: pinned.agent.name } : {}) });
	}

	async remove(id: string): Promise<void> {
		await this.save(this.all().filter(one => one.id !== id));
	}

	/** Runs it now, by hand, under every rule but the clock's. */
	async runNow(id: string): Promise<void> {
		const routine = this.list().find(one => one.id === id);
		if (routine) {
			await this.fire(routine, true);
		}
	}

	// --- what wakes them -------------------------------------------------------------------------

	private async tick(): Promise<void> {
		const now = Date.now();
		for (const routine of this.list()) {
			if (routine.enabled && !routine.paused && isDue(routine, now)) {
				await this.update(routine.id, { lastDueAt: now });
				await this.fire({ ...routine, lastDueAt: now }, false);
			}
		}
	}

	/** Every routine waiting for `kind`, or, for saves, for one of `files`. */
	private async wake(kind: RoutineTrigger['kind'], files: readonly string[] = []): Promise<void> {
		for (const routine of this.list()) {
			const trigger = routine.trigger;
			if (!routine.enabled || routine.paused || trigger.kind !== kind) {
				continue;
			}
			if (trigger.kind === 'save' && !files.some(file => globMatches(trigger.glob, file))) {
				continue;
			}
			await this.fire(routine, false);
		}
	}

	private saved(document: vscode.TextDocument): void {
		const root = this.repoRoot;
		if (!root || document.uri.scheme !== 'file') {
			return;
		}
		const relative = path.relative(root, document.uri.fsPath);
		// What the editor itself writes when a task is applied is not somebody saving - asked at the
		// moment of the save, not when the burst settles five seconds later.
		if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || this.tasks.isApplying) {
			return;
		}
		// A burst of saves - a format on save, a save all - is one event, settled first.
		this.savedSince.add(relative.split(path.sep).join('/'));
		clearTimeout(this.saveSettle);
		this.saveSettle = setTimeout(() => {
			const files = [...this.savedSince];
			this.savedSince.clear();
			void this.wake('save', files);
		}, SAVE_SETTLE_MS);
	}

	/** The main checkout's reflog, whose last line says when somebody committed. */
	private async watchCommits(root: string): Promise<void> {
		const gitDir = path.join(root, '.git');
		const stat = await fs.stat(gitDir).catch(() => undefined);
		// A `.git` file is a submodule or a worktree of another repository, whose reflog lives
		// elsewhere; a commit routine there is simply never woken, and its row says it waits.
		if (!stat?.isDirectory()) {
			return;
		}
		const reflog = path.join(gitDir, 'logs', 'HEAD');
		let seen = await lastLine(reflog);
		const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(gitDir), 'logs/HEAD'));
		const look = async () => {
			const line = await lastLine(reflog);
			if (line && line !== seen) {
				seen = line;
				if (reflogSaysCommit(line)) {
					await this.wake('commit');
				}
			}
		};
		this.disposables.push(watcher, watcher.onDidChange(() => void look()), watcher.onDidCreate(() => void look()));
	}

	// --- running one -----------------------------------------------------------------------------

	private async fire(routine: Routine, byHand: boolean): Promise<void> {
		// One at a time from the moment it is decided, not from the moment its task is written down:
		// starting a task awaits git half a dozen times, and a second trigger in that gap - a second
		// click on Run Now, a commit and its amend - would otherwise see nothing running and start
		// another.
		if (this.firing.has(routine.id)) {
			return;
		}
		this.firing.add(routine.id);
		try {
			await this.fireNow(routine, byHand);
		} finally {
			this.firing.delete(routine.id);
		}
	}

	private async fireNow(routine: Routine, byHand: boolean): Promise<void> {
		const now = Date.now();
		const pinned = routine.agent ? await this.pinOf(routine.agent) : undefined;
		const agent = pinned?.agent;
		const verdict = mayRun(routine, now, {
			enabled: routine.enabled || byHand,
			trusted: vscode.workspace.isTrusted,
			running: this.tasks.records().some(one => one.routine?.id === routine.id && isLive(one.status)),
			startedToday: startedInLastDay(this.all(), now),
			runsPerDay: vscode.workspace.getConfiguration('nexusAi').get<number>('tasks.routineRunsPerDay', 12),
			agentHash: pinned?.pin,
			agentGone: !!routine.agent && !agent,
		});
		if (!verdict.run) {
			// Said once on the row, not once a minute: the same sentence twice in a row is one.
			if (routine.runs[0]?.skipped !== verdict.because) {
				await this.update(routine.id, current => ({ ...withRun(current, { at: now, skipped: verdict.because }), ...(verdict.pause ? { paused: verdict.because } : {}) }));
			}
			return;
		}
		const outcome = await this.tasks.start({
			text: routine.prompt,
			model: routine.model,
			...(agent ? { agent } : {}),
			routine: { id: routine.id, name: titleOf(routine.prompt) },
		});
		await this.update(routine.id, current => withRun(current, outcome.started ? { at: now, taskId: outcome.started.id } : { at: now, skipped: `Skipped: ${outcome.refused ?? 'the task did not start.'}` }));
	}

	// --- the store -------------------------------------------------------------------------------

	private all(): Routine[] {
		return [...this.context.globalState.get<Routine[]>(ROUTINES_KEY, [])];
	}

	private async save(routines: readonly Routine[]): Promise<void> {
		await this.context.globalState.update(ROUTINES_KEY, routines);
		this.changed.fire();
	}

	private async update(id: string, change: Partial<Routine> | ((current: Routine) => Routine)): Promise<void> {
		await this.save(this.all().map(one => one.id !== id ? one : typeof change === 'function' ? change(one) : { ...one, ...change }));
	}
}

async function lastLine(file: string): Promise<string> {
	try {
		const text = await fs.readFile(file, 'utf8');
		const lines = text.trimEnd().split('\n');
		return lines[lines.length - 1] ?? '';
	} catch {
		return '';
	}
}
