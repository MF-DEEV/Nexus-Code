/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as os from 'os';
import * as vscode from 'vscode';
import { readAgentSettings } from './agentSettings';
import { PriceOverrides } from './pure/prices';
import { detailOf, TaskDetail } from './pure/tasks/detail';
import { NameStatusRow, NumstatRow } from './pure/tasks/gitPlan';
import { TaskRecord } from './pure/tasks/taskState';
import { agentCardsOf, agentsBlockedSentence, emptySentence, modelChoicesOf, newTaskNote, routineNote, routineRowsOf, rowOf, summaryOf, TasksState, whenChoicesOf } from './pure/tasks/words';
import { triggerSentence, WHEN_CHOICES } from './pure/routines';
import { titleOf } from './pure/history';
import { Routines } from './routines';
import { AgentCatalog, Agents } from './agents';
import { agentModel, BUILT_IN_AGENTS, TaskAgent } from './pure/agents';
import type { ModelFace } from './pure/models';
import { TaskManager } from './tasks/taskManager';
import { Turn } from './turn';

// The extension's half of the window that lists the background tasks.
//
// The same split as the model library and the session window, for the same reason: the window is
// drawn in the workbench because an extension paints inside its own view and nowhere near the rest
// of the screen, and everything it knows comes from here. Core pulls the first state when it opens,
// this pushes every state after that, and every button in it comes back as one of the commands
// below.
//
// Pushes are throttled and `showing` is turned off by any failure to push, exactly as the library
// does: a window that has gone away should not be sent a state every time a step changes, and the
// failure of the push is the only notice we get.
//
// The window is a list and, beside it, one task read in full. Which task is selected is kept here,
// not in the workbench, so the window opens on the task that wants something (a question first,
// then a finish nobody has looked at) and a toast's "Show" can land on its own task. The detail is
// sent for that one task alone and on the same throttle as the list, so ten running tasks still
// cost ten rows a push and one transcript.

const OPEN_IN_EDITOR = 'nexus.tasks.open';
const UPDATE_IN_EDITOR = 'nexus.tasks.update';
const CLOSE_IN_EDITOR = 'nexus.tasks.close';
const DETAIL_IN_EDITOR = 'nexus.tasks.detail';

/** How often a state reaches the window while a task is working. The model library's own rate. */
const PUSH_EVERY_MS = 100;

/** What the window needs of the panel, kept as an interface so neither side owns the other. */
export interface TasksHost {
	/** The conversation on screen, so the row for it is marked rather than looking like the rest. */
	shownConversation(): string | undefined;
	/** Puts a task's conversation in the panel, which is how a row is read rather than glanced at. */
	openConversation(conversationId: string): Promise<void>;
	chosenModel(): string;
	/** Every model the panel knows, in its own order, for the window's picker. */
	models(): Promise<readonly ModelFace[]>;
	/** A finished task's conversation as it was written down, for the detail beside the list. */
	conversationTurns(conversationId: string): readonly Turn[];
}

export class TasksWindow implements vscode.Disposable {

	private showing = false;
	private queued: ReturnType<typeof setTimeout> | undefined;
	private readonly disposables: vscode.Disposable[] = [];
	/** The task read in full beside the list; undefined with nothing to read. */
	private selected: string | undefined;
	/** Its live conversation's listener, swapped whenever the selection changes. */
	private watching: vscode.Disposable | undefined;
	/** Rises with every detail sent. */
	private rev = 0;
	/** The model picked in the window for the next task; the panel's own choice where none was. */
	private taskModel: string | undefined;
	/** The models the picker offers, asked for each time the window opens. */
	private faces: readonly ModelFace[] = [];
	/** The agent picked for the next task, by id; none where undefined. */
	private agentId: string | undefined;
	/** The task a caller asked the window to open on, until it has opened. */
	private preferred: string | undefined;
	/** When the next start runs: now, or a routine's trigger, by the choice's id. */
	private when = 'now';
	/** The agents there are, read each time the window opens. */
	private catalog: AgentCatalog = { agents: BUILT_IN_AGENTS, blocked: false };
	/** The files of the selected task, asked of git again only when something it counts has moved. */
	private files: { readonly key: string; readonly names: readonly NameStatusRow[]; readonly counts: readonly NumstatRow[] } | undefined;

	constructor(
		private readonly tasks: TaskManager,
		private readonly host: TasksHost,
		private readonly agents: Agents,
		private readonly routines: Routines,
	) {
		this.disposables.push(tasks.onDidChange(() => this.push()), routines.onDidChange(() => this.push()));
	}

	dispose(): void {
		clearTimeout(this.queued);
		this.watching?.dispose();
		for (const one of this.disposables) {
			one.dispose();
		}
	}

	/** Every button the window draws, answered here. */
	register(): vscode.Disposable[] {
		return [
			vscode.commands.registerCommand('nexusAi.tasks.opened', () => {
				this.showing = true;
				// Chosen before the badge is cleared, since what is unseen is what it is chosen by.
				this.select(this.preferred ?? this.wanted(), false);
				this.preferred = undefined;
				// Opening the window is looking at every task in it, which is what clears the badge.
				for (const one of this.tasks.records()) {
					this.tasks.markSeen(one.id);
				}
				void this.host.models().then(faces => {
					this.faces = faces;
					void this.push();
				}, () => undefined);
				void this.agents.catalog().then(catalog => {
					this.catalog = catalog;
					void this.push();
				}, () => undefined);
				void this.push();
				return this.state();
			}),
			vscode.commands.registerCommand('nexusAi.tasks.closed', () => {
				this.showing = false;
			}),
			vscode.commands.registerCommand('nexusAi.tasks.start', async (text: string) => {
				// Read again at the start, so an agent file edited since the window opened runs as it is now.
				const agent = this.agentId ? await this.agents.find(this.agentId) : undefined;
				const model = this.nextModel(agent).model;
				const trigger = WHEN_CHOICES.find(one => one.id === this.when)?.trigger;
				if (trigger) {
					const refused = model ? await this.routines.add({ prompt: text, model, ...(agent ? { agent } : {}), trigger }) : newTaskNote('');
					if (!refused) {
						// Back to now: the next sentence typed is most likely a task, not a second routine.
						this.when = 'now';
						void this.push();
					}
					return refused;
				}
				const outcome = await this.tasks.start({ text, ...(model ? { model } : {}), ...(agent ? { agent } : {}) });
				if (outcome.started) {
					// The task just asked for is the one the reader wants to watch start.
					this.select(outcome.started.id, true);
				}
				return outcome.refused ?? '';
			}),
			vscode.commands.registerCommand('nexusAi.tasks.chooseModel', (id: string) => {
				// Picking the panel's own model goes back to following the panel.
				this.taskModel = id && id !== this.host.chosenModel() ? id : undefined;
				void this.push();
			}),
			vscode.commands.registerCommand('nexusAi.tasks.chooseAgent', (id: string) => {
				this.agentId = id && this.catalog.agents.some(one => one.id === id) ? id : undefined;
				void this.push();
			}),
			vscode.commands.registerCommand('nexusAi.tasks.newAgent', () => this.agents.create()),
			vscode.commands.registerCommand('nexusAi.tasks.chooseWhen', (id: string) => {
				this.when = WHEN_CHOICES.some(one => one.id === id) ? id : 'now';
				void this.push();
			}),
			vscode.commands.registerCommand('nexusAi.tasks.routineToggle', (id: string) => this.routines.toggle(id)),
			vscode.commands.registerCommand('nexusAi.tasks.routineRun', (id: string) => this.routines.runNow(id)),
			vscode.commands.registerCommand('nexusAi.tasks.routineDelete', async (id: string) => {
				const title = this.routines.list().find(one => one.id === id)?.prompt ?? '';
				const remove = vscode.l10n.t('Delete');
				// The one question here: a routine is a standing decision, and deleting it is not undone.
				const pressed = await vscode.window.showWarningMessage(vscode.l10n.t('Delete the routine "{0}"?', titleOf(title)), { modal: true, detail: vscode.l10n.t('Tasks it already started are kept.') }, remove);
				if (pressed === remove) {
					await this.routines.remove(id);
				}
			}),
			vscode.commands.registerCommand('nexusAi.tasks.select', (id: string | undefined) => {
				this.select(id && this.tasks.find(id) ? id : undefined, true);
			}),
			vscode.commands.registerCommand('nexusAi.tasks.openFile', async (id: string, relative: string, kind: string) => {
				// Out of the way, as Review is: the diff opens in the editor, under this window.
				await this.close();
				await this.tasks.reviewFile(id, relative, kind);
			}),
			vscode.commands.registerCommand('nexusAi.tasks.open', async (id: string) => {
				const record = this.tasks.find(id);
				if (record) {
					this.tasks.markSeen(id);
					await this.close();
					await this.host.openConversation(record.conversationId);
				}
			}),
			vscode.commands.registerCommand('nexusAi.tasks.stop', (id: string) => this.tasks.stop(id)),
			vscode.commands.registerCommand('nexusAi.tasks.allow', (id: string) => this.tasks.answer(id, 'run')),
			vscode.commands.registerCommand('nexusAi.tasks.allowAlways', (id: string) => this.tasks.answer(id, 'always')),
			vscode.commands.registerCommand('nexusAi.tasks.deny', (id: string) => this.tasks.answer(id, 'skip')),
			vscode.commands.registerCommand('nexusAi.tasks.review', async (id: string) => {
				await this.close();
				await this.tasks.review(id);
			}),
			vscode.commands.registerCommand('nexusAi.tasks.apply', async (id: string) => {
				const report = await this.tasks.apply(id);
				await this.push();
				if (report) {
					void vscode.window.showInformationMessage(report);
				}
			}),
			vscode.commands.registerCommand('nexusAi.tasks.keep', async (id: string) => {
				const said = await this.tasks.keep(id);
				await this.push();
				if (said) {
					void vscode.window.showInformationMessage(said);
				}
			}),
			vscode.commands.registerCommand('nexusAi.tasks.discard', async (id: string) => {
				await this.tasks.discard(id);
				await this.push();
			}),
			vscode.commands.registerCommand('nexusAi.tasks.openWindow', async (id: string) => {
				await this.close();
				await this.tasks.openInNewWindow(id);
			}),
			vscode.commands.registerCommand('nexusAi.tasks.continue', async (id: string) => {
				const record = this.tasks.find(id);
				if (!record) {
					return;
				}
				// A continuation is a sentence, so it is asked for rather than assumed: the row's
				// Continue is a way into the conversation with the question already being typed.
				await this.close();
				await this.host.openConversation(record.conversationId);
			}),
			vscode.commands.registerCommand('nexusAi.tasks.forget', async (id: string) => {
				this.tasks.forget(id);
				await this.push();
			}),
		];
	}

	/** True where the window is up, so a notification about a task on screen can be held back. */
	get isShowing(): boolean {
		return this.showing;
	}

	/** Opens it. False where this build has no window to open, which is the caller's cue to fall back. */
	async show(task?: string): Promise<boolean> {
		// Asked for by name: the window opens on it, whatever else is waiting.
		this.preferred = task && this.tasks.find(task) ? task : undefined;
		if (task && this.showing) {
			this.select(this.preferred, true);
		}
		const opened = await vscode.commands.executeCommand<boolean>(OPEN_IN_EDITOR).then(one => one === true, () => false);
		this.showing = opened;
		return opened;
	}

	/** The state again, where a window is up to receive it. Trailing edge, so a busy task is cheap. */
	push(): Promise<void> {
		if (!this.showing || this.queued) {
			return Promise.resolve();
		}
		return new Promise<void>(resolve => {
			this.queued = setTimeout(async () => {
				this.queued = undefined;
				await this.send(UPDATE_IN_EDITOR, this.state());
				const detail = await this.detail();
				if (detail && this.showing) {
					await this.send(DETAIL_IN_EDITOR, detail);
				}
				resolve();
			}, PUSH_EVERY_MS);
		});
	}

	/**
	 * The model the next task runs on: one picked in the window first, then the agent's own where it
	 * names one the rules allow, then the panel's.
	 */
	private nextModel(agent: TaskAgent | undefined): { readonly model: string; readonly because?: string; readonly fromAgent: boolean } {
		if (this.taskModel) {
			return { model: this.taskModel, fromAgent: false };
		}
		const panel = this.host.chosenModel();
		if (!agent?.model) {
			return { model: panel, fromAgent: false };
		}
		const chosen = agentModel(agent, panel, this.faces);
		return { model: chosen.model, ...(chosen.because ? { because: chosen.because } : {}), fromAgent: chosen.model !== panel };
	}

	/**
	 * The task the window opens on: one asking a question first, since it is waiting on the reader;
	 * then one that finished since the reader last looked; then the one that stays selected; then the
	 * newest.
	 */
	private wanted(): string | undefined {
		const records = this.sorted();
		const asking = records.find(one => one.status === 'needsYou');
		const unseen = records.find(one => !!one.endedAt && one.endedAt > (one.seenAt ?? 0) && (one.status === 'done' || one.status === 'failed'));
		const kept = this.selected ? records.find(one => one.id === this.selected) : undefined;
		return (asking ?? unseen ?? kept ?? records[0])?.id;
	}

	private select(id: string | undefined, push: boolean): void {
		if (id === this.selected) {
			return;
		}
		this.selected = id;
		this.files = undefined;
		this.watching?.dispose();
		// The turns are written on a timer of their own while a task runs, and the ledger only
		// changes on a step - so the transcript beside the list would lag a step behind without this.
		this.watching = id ? this.tasks.onDidChangeTurns(id, () => void this.push()) : undefined;
		if (id) {
			this.tasks.markSeen(id);
		}
		if (push) {
			void this.push();
		}
	}

	private sorted(): TaskRecord[] {
		return [...this.tasks.records()].sort((left, right) => (right.startedAt ?? right.createdAt) - (left.startedAt ?? left.createdAt));
	}

	/** The selected task in full, or nothing where nothing is selected or it has gone. */
	private async detail(): Promise<TaskDetail | undefined> {
		const id = this.selected;
		const record = id ? this.tasks.find(id) : undefined;
		if (!record) {
			return undefined;
		}
		// Numbered before anything is awaited, so two pushes that overlap are ordered by when they
		// read the record, not by whose git answered first; and from the clock, so a window still open
		// across a restart of the extension does not take every new detail for an old one.
		const rev = this.rev = Math.max(this.rev + 1, Date.now());
		const key = `${record.id}:${record.turns}:${record.status}:${record.counts.files}:${record.counts.added}:${record.counts.removed}`;
		if (this.files?.key !== key) {
			const found = await this.tasks.changedFiles(record.id);
			this.files = { key, ...found };
		}
		const turns = this.tasks.liveTurns(record.id) ?? this.host.conversationTurns(record.conversationId);
		const home = os.homedir();
		return detailOf({
			record,
			turns,
			names: this.files.names,
			counts: this.files.counts,
			rev,
			overrides: vscode.workspace.getConfiguration('nexusAi').get<PriceOverrides>('usage.prices'),
			worktree: home && record.worktreePath.startsWith(home) ? `~${record.worktreePath.slice(home.length)}` : record.worktreePath,
		});
	}

	private async close(): Promise<void> {
		this.showing = false;
		await this.send(CLOSE_IN_EDITOR, undefined);
	}

	private state(): TasksState {
		const now = Date.now();
		const shown = this.host.shownConversation();
		const records = this.sorted();
		const faces = this.faces;
		if (this.taskModel && !faces.some(one => one.name === this.taskModel)) {
			this.taskModel = undefined;
		}
		if (this.agentId && !this.catalog.agents.some(one => one.id === this.agentId)) {
			this.agentId = undefined;
		}
		const agent = this.agentId ? this.catalog.agents.find(one => one.id === this.agentId) : undefined;
		const next = this.nextModel(agent);
		const model = next.model;
		const routineTrigger = WHEN_CHOICES.find(one => one.id === this.when)?.trigger;
		const maxSteps = readAgentSettings().maxSteps;
		if (this.selected && !records.some(one => one.id === this.selected)) {
			this.select(records[0]?.id, false);
		}
		return {
			selected: this.selected ?? '',
			tasks: records.map(one => rowOf(one, now, one.conversationId === shown, maxSteps)),
			summary: summaryOf(records),
			footer: this.tasks.parallelismSentence(),
			empty: emptySentence(process.platform === 'darwin'),
			model,
			models: modelChoicesOf(faces),
			agent: agent?.id ?? '',
			agents: agentCardsOf(this.catalog.agents),
			agentsNote: this.catalog.blocked ? agentsBlockedSentence() : '',
			when: this.when,
			whens: whenChoicesOf(),
			routines: routineRowsOf(this.routines.list(), this.catalog.agents, now),
			newTaskNote: routineTrigger && model
				? routineNote(triggerSentence(routineTrigger), model, agent?.name)
				: newTaskNote(model, this.taskModel === undefined && !next.fromAgent, agent ? { name: agent.name, ...(next.because ? { because: next.because } : {}) } : undefined),
		};
	}

	private async send(command: string, payload: unknown): Promise<void> {
		try {
			await vscode.commands.executeCommand(command, payload);
		} catch {
			// No window there, or a workbench that does not know this command. Either way there is
			// nobody to push to, and going on pushing would be a message a second into the void.
			this.showing = false;
		}
	}
}
