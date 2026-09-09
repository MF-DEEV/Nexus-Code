/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Making a fresh checkout usable, and saying what was done to it.
//
// A worktree is a checkout of what git tracks and nothing else, which is exactly wrong for running
// anything: the `.env` the app reads, the `node_modules` the tests import and whatever a project's
// own setup writes are all gitignored, and none of them is there. Four things are offered, in the
// order a person would do them, and each says what it did on the task's trail:
//
//  - the gitignored files the reader named, through `git.worktreeIncludeFiles` (VS Code's own
//    setting) and `.worktreeinclude` (the file Claude Code and Codex both read). Only files git
//    already ignores are ever copied, so nothing tracked is duplicated - and the row says out loud
//    that these may hold secrets, because the review will never show them;
//  - `node_modules`, linked rather than installed, and only when asked for: Cursor's own
//    documentation advises against it, and a branch that changes `package.json` gets dependencies
//    that do not match its lockfile. Off by default, and the model is told when it is on;
//  - the tasks a project marked `runOn: "worktreeCreated"` in its `tasks.json`, which is the hook
//    the editor itself defines for exactly this and which a repository may already have;
//  - `nexusAi.tasks.setupCommand`, for everything else.
//
// Two rules run through all of it. **Nothing here runs in a workspace the reader has not trusted** -
// a setup command is a line out of settings a cloned repository can carry, and running it
// unattended is precisely what Restricted Mode exists to stop. And **a phase that fails does not
// fail the task**: dependencies missing is a thing the model can be told and work around, and a
// task refused because `npm ci` was offline would be a task nobody could run on a train.

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { judgeCommand } from '../pure/commandSafety';
import { MOST_RESULT_CHARS } from '../pure/agentLoop';
import { detectInstall, includePatterns, MOST_INCLUDED_BYTES, planInclude } from '../pure/tasks/includePlan';
import { copiedLabel, linkRefusedSentence, setupDone, setupLabel, setupRefusedSentence } from '../pure/tasks/words';
import { Step } from '../pure/reasoning';
import { WorktreeGit } from './worktreeGit';
import { WorktreeCommandRunner } from './worktreeTools';

/**
 * The number `runOptions.runOn` carries for a task a repository wants run when a worktree is made.
 *
 * Written out rather than imported: the enum is a proposed API this extension does not enable, and
 * a drift test holds this against `vscode.proposed.taskRunOptions.d.ts` so a renumbering upstream
 * cannot pass quietly.
 */
export const WORKTREE_CREATED = 3;

/** How long any one setup phase gets before it is left to finish on its own. */
const SETUP_TIMEOUT_MS = 10 * 60 * 1000;

/** How many gitignored files are copied before the copy stops and says so. */
const MOST_COPIED_BYTES = MOST_INCLUDED_BYTES;

export interface SetupInput {
	readonly repoRoot: string;
	readonly worktreePath: string;
	readonly git: WorktreeGit;
	readonly commands: WorktreeCommandRunner;
	readonly signal: AbortSignal;
	/** Nothing that runs a line or follows a link happens in a workspace nobody has trusted. */
	readonly trusted: boolean;
	/** Said on the row while a phase runs, so the tasks window is not silent for a minute. */
	readonly onLabel: (label: string) => void;
}

export interface SetupOutcome {
	readonly steps: Step[];
	/** How many gitignored files were copied in. */
	readonly copied: number;
	/** How many `worktreeCreated` tasks were run. */
	readonly tasksRun: number;
	/** What the setup command exited with, where one was run. */
	readonly setupExit?: number | null;
	/** What was linked rather than copied, so teardown removes the link and never its target. */
	readonly linked: string[];
	/** The install command this project's lockfile names, for the paragraph the model reads. */
	readonly install?: string;
}

/** Runs the four phases in order. Never throws for a phase that failed; the row says so instead. */
export async function setUpWorktree(input: SetupInput): Promise<SetupOutcome> {
	const steps: Step[] = [];
	const linked: string[] = [];
	let copied = 0;
	let tasksRun = 0;
	let setupExit: number | null | undefined;

	copied = await copyIgnored(input, steps);
	if (input.trusted && linkWanted()) {
		await linkDependencies(input, steps, linked);
	}
	if (input.trusted) {
		tasksRun = await runWorktreeTasks(input, steps);
		setupExit = await runSetupCommand(input, steps);
	}

	return {
		steps,
		copied,
		tasksRun,
		...(setupExit !== undefined ? { setupExit } : {}),
		linked,
		...(await installFor(input.repoRoot) ?? {}),
	};
}

/** The install command the project's own lockfile names, or nothing where it names none. */
async function installFor(repoRoot: string): Promise<{ install: string } | undefined> {
	try {
		const names = await fs.promises.readdir(repoRoot);
		const found = detectInstall(names);
		return found ? { install: found.command } : undefined;
	} catch {
		return undefined;
	}
}

function linkWanted(): boolean {
	return vscode.workspace.getConfiguration('nexusAi').get<boolean>('tasks.linkDependencies', false);
}

/**
 * The gitignored files the reader named, copied in.
 *
 * The candidates come from git rather than from a walk, so what is copied is only ever something
 * git already ignores: a pattern that would reach a tracked file matches nothing here, and the
 * tracked file is in the checkout anyway.
 */
async function copyIgnored(input: SetupInput, steps: Step[]): Promise<number> {
	const globs = vscode.workspace.getConfiguration('git', vscode.Uri.file(input.repoRoot)).get<string[]>('worktreeIncludeFiles', []);
	let named: string | undefined;
	try {
		named = await fs.promises.readFile(path.join(input.repoRoot, '.worktreeinclude'), 'utf8');
	} catch {
		named = undefined;
	}
	const patterns = includePatterns(named, globs);
	if (patterns.length === 0) {
		return 0;
	}

	input.onLabel(setupLabel('copy'));
	let plan;
	try {
		plan = planInclude(await input.git.ignoredPaths(input.repoRoot), patterns);
	} catch (error) {
		steps.push({ kind: 'tool', label: 'Could not list the gitignored files', detail: messageOf(error), state: 'failed' });
		return 0;
	}
	if (plan.files.length === 0) {
		return 0;
	}

	const done: string[] = [];
	let bytes = 0;
	for (const relative of plan.files) {
		if (input.signal.aborted || bytes > MOST_COPIED_BYTES) {
			break;
		}
		const source = path.join(input.repoRoot, relative);
		const target = path.join(input.worktreePath, relative);
		try {
			const stat = await fs.promises.lstat(source);
			// A link is copied as a link, never followed: an ignored `node_modules` that is itself a
			// link to somewhere else would otherwise be copied file by file into the worktree.
			await fs.promises.mkdir(path.dirname(target), { recursive: true });
			if (stat.isSymbolicLink()) {
				await fs.promises.symlink(await fs.promises.readlink(source), target);
			} else if (stat.isFile()) {
				await fs.promises.copyFile(source, target);
				bytes += stat.size;
			} else {
				continue;
			}
			done.push(relative);
		} catch {
			// A file that vanished between the listing and the copy, or one this process may not
			// read. Neither is worth stopping a task for; what did arrive is named below.
		}
	}
	if (done.length > 0) {
		steps.push({ kind: 'tool', label: copiedLabel(done.length, done, plan.stoppedAt !== undefined || bytes > MOST_COPIED_BYTES), state: 'done' });
	}
	return done.length;
}

/**
 * `node_modules` as a link, where the reader asked for one.
 *
 * A junction on Windows, because a junction needs no developer mode and no administrator, and its
 * target must be absolute - which it is. Recorded on the record so teardown removes the link
 * itself: a removal that follows the link deletes the reader's real dependencies, which is a
 * regression another editor shipped and had to fix.
 */
async function linkDependencies(input: SetupInput, steps: Step[], linked: string[]): Promise<void> {
	const source = path.join(input.repoRoot, 'node_modules');
	const target = path.join(input.worktreePath, 'node_modules');
	try {
		if (!(await fs.promises.stat(source)).isDirectory()) {
			return;
		}
	} catch {
		return;
	}
	try {
		await fs.promises.lstat(target);
		// Something is there already - the copy above, or a checkout that tracks it. Left alone.
		return;
	} catch {
		// Nothing there, which is the ordinary case in a fresh worktree.
	}
	input.onLabel(setupLabel('link'));
	try {
		await fs.promises.symlink(source, target, process.platform === 'win32' ? 'junction' : 'dir');
		linked.push('node_modules');
		steps.push({ kind: 'tool', label: setupDone({ kind: 'link' }), state: 'done' });
	} catch (error) {
		steps.push({ kind: 'tool', label: 'Could not link node_modules', detail: messageOf(error), state: 'failed' });
	}
}

/**
 * The tasks a repository marked for exactly this moment.
 *
 * Retargeted at the worktree rather than run where they were written: a `tasks.json` task carries
 * the workspace folder it was defined for, and running it there would install the main checkout's
 * dependencies a second time. Anything long-running (`isBackground`) is started and not waited for,
 * since a watcher never ends.
 */
async function runWorktreeTasks(input: SetupInput, steps: Step[]): Promise<number> {
	let wanted: vscode.Task[];
	try {
		wanted = (await vscode.tasks.fetchTasks()).filter(task => (task.runOptions as { runOn?: number }).runOn === WORKTREE_CREATED);
	} catch {
		return 0;
	}
	let ran = 0;
	for (const task of wanted) {
		if (input.signal.aborted) {
			break;
		}
		const retargeted = retarget(task, input.worktreePath);
		if (!retargeted) {
			steps.push({ kind: 'tool', label: `Skipped ${task.name}`, detail: 'It could not be pointed at the task\'s own copy of the folder.', state: 'failed' });
			continue;
		}
		input.onLabel(setupLabel('task', task.name));
		try {
			const execution = await vscode.tasks.executeTask(retargeted);
			const exit = task.isBackground ? null : await waitForTask(execution, input.signal);
			ran++;
			steps.push({ kind: 'tool', label: setupDone({ kind: 'task', name: task.name, exit }), state: exit === null || exit === 0 ? 'done' : 'failed' });
		} catch (error) {
			steps.push({ kind: 'tool', label: `Could not run ${task.name}`, detail: messageOf(error), state: 'failed' });
		}
	}
	return ran;
}

/** The same task, pointed at the worktree. Undefined where its execution is one we cannot move. */
function retarget(task: vscode.Task, worktreePath: string): vscode.Task | undefined {
	const folder: vscode.WorkspaceFolder = {
		uri: vscode.Uri.file(worktreePath),
		name: path.basename(worktreePath),
		index: vscode.workspace.workspaceFolders?.length ?? 0,
	};
	const execution = task.execution;
	let moved: vscode.ShellExecution | vscode.ProcessExecution | undefined;
	if (execution instanceof vscode.ShellExecution) {
		const options = { ...execution.options, cwd: worktreePath };
		if (execution.commandLine !== undefined) {
			moved = new vscode.ShellExecution(execution.commandLine, options);
		} else if (execution.command !== undefined) {
			moved = new vscode.ShellExecution(execution.command, execution.args ?? [], options);
		}
	} else if (execution instanceof vscode.ProcessExecution) {
		moved = new vscode.ProcessExecution(execution.process, execution.args ?? [], { ...execution.options, cwd: worktreePath });
	}
	if (!moved) {
		return undefined;
	}
	const next = new vscode.Task(task.definition, folder, task.name, task.source, moved, task.problemMatchers);
	next.isBackground = task.isBackground;
	next.presentationOptions = { ...task.presentationOptions, reveal: vscode.TaskRevealKind.Never, panel: vscode.TaskPanelKind.New };
	return next;
}

/** What the task exited with, or null where it never said - a run that outlives the wait, or a Stop. */
function waitForTask(execution: vscode.TaskExecution, signal: AbortSignal): Promise<number | null> {
	return new Promise<number | null>(resolve => {
		let settled = false;
		const finish = (code: number | null) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			listener.dispose();
			signal.removeEventListener('abort', stopped);
			resolve(code);
		};
		const listener = vscode.tasks.onDidEndTaskProcess(event => {
			if (event.execution === execution) {
				finish(event.exitCode ?? null);
			}
		});
		const stopped = () => finish(null);
		signal.addEventListener('abort', stopped, { once: true });
		const timer = setTimeout(() => finish(null), SETUP_TIMEOUT_MS);
	});
}

/**
 * The reader's own setup line.
 *
 * Judged first, and refused where the short list refuses it whoever wrote it - a setting is a line
 * a cloned repository can carry in `.vscode/settings.json`, and this one runs with nobody watching.
 * `ask` is not asked: a person wrote it in their own settings, in a workspace they trusted, which
 * is the answer to that question already.
 */
async function runSetupCommand(input: SetupInput, steps: Step[]): Promise<number | null | undefined> {
	const command = vscode.workspace.getConfiguration('nexusAi').get<string>('tasks.setupCommand', '').trim();
	if (!command) {
		return undefined;
	}
	const judged = judgeCommand(command, []);
	if (judged.verdict === 'refuse') {
		steps.push({ kind: 'tool', label: setupRefusedSentence(command, judged.because), state: 'failed' });
		return undefined;
	}
	input.onLabel(setupLabel('setup', command));
	const started = Date.now();
	const outcome = await input.commands.run(command, input.signal, SETUP_TIMEOUT_MS, MOST_RESULT_CHARS);
	const seconds = Math.round((Date.now() - started) / 1000);
	const exit = outcome.failed ? null : outcome.code;
	steps.push({
		kind: 'tool',
		label: setupDone({ kind: 'setup', command, exit, seconds }),
		...(outcome.failed ? { detail: outcome.failed } : {}),
		state: exit === 0 ? 'done' : 'failed',
	});
	return exit;
}

/** What the top-level scan found in the way of taking a worktree down. */
export interface TearDown {
	/** A link at the top level that this extension did not make, and therefore will not remove. */
	readonly refused?: string;
}

/**
 * Removes the links setup made, and refuses to go further where it finds one it did not.
 *
 * The link itself is unlinked, never its target and never recursively: on Windows `git worktree
 * remove --force` can follow a junction into the folder it points at, which is how a reader's real
 * `node_modules` was once deleted by a tool cleaning up after itself.
 */
export async function tearDownLinks(worktreePath: string, linked: readonly string[] = []): Promise<TearDown> {
	let entries: string[];
	try {
		entries = await fs.promises.readdir(worktreePath);
	} catch {
		return {};
	}
	for (const name of entries) {
		const at = path.join(worktreePath, name);
		let stat: fs.Stats;
		try {
			stat = await fs.promises.lstat(at);
		} catch {
			continue;
		}
		if (!stat.isSymbolicLink()) {
			continue;
		}
		if (!linked.includes(name)) {
			return { refused: name };
		}
		try {
			// A junction is a directory reparse point: `rmdir` takes the link, `unlink` takes a
			// symbolic link. Neither follows what it points at.
			if (process.platform === 'win32') {
				await fs.promises.rmdir(at);
			} else {
				await fs.promises.unlink(at);
			}
		} catch {
			return { refused: name };
		}
	}
	return {};
}

/** The sentence for a refusal, in the words the window and the toast both use. */
export function refusedSentence(worktreePath: string, name: string): string {
	return linkRefusedSentence(worktreePath, name);
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
