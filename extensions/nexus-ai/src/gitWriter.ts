/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Text about the reader's changes that is meant for somewhere else: the commit message, written into
// the Source Control box, and the description of a branch, opened as a document to paste into a
// pull request.
//
// Both are one question and one answer, like the bar in a file and the box over a terminal, and not
// a conversation in the panel: the answer's place is the box or the document, and a transcript
// holding it would be a second copy somebody then has to carry over by hand.
//
// A commit is the reader's decision, so the message is put in the box and nothing is committed -
// the same line the terminal box holds about a command. And neither text says who or what wrote it:
// `messageFrom` takes the attribution lines out of whatever the model replied, so it holds whatever
// the prompt did or did not persuade the model of.

import * as vscode from 'vscode';
import { Found, GitContext, GitRepository } from './gitContext';
import { ProjectRules } from './projectRules';
import { CompletionStats, ModelProvider } from './providers/modelProvider';
import { budgetFor } from './pure/agentLoop';
import { stopsAtMaxTokens } from './pure/cloud';
import { baseFor, commitPrompt, CommitRequest, commitsWithin, describedAs, describeDiffWithin, DescriptionRequest, descriptionFrom, descriptionPrompt, examplesFrom, GitPrompt, messageFrom, TEMPLATE_PATHS, titleFrom, titlePrompt, trailersOf, withTrailers } from './pure/git';
import { cutOff } from './pure/inlinePrompt';
import { defaultModel, facesOf } from './pure/models';

/** How many of the repository's own messages are asked for, and how many are shown as the house style. */
const MESSAGES_READ = 20;
const EXAMPLES_SHOWN = 12;

/**
 * The most of a diff a commit message is written from, in characters.
 *
 * Measured on qwen2.5-coder:7b over eight commits of this repository - see `notes/git.md`. At 8000 it
 * kept the repository's style 7 times in 8 and took 5-14 s; at 16000, 6 in 8 and 14-28 s, and one
 * answer abandoned the style for a paragraph. A larger diff is a slower message and a worse one: the
 * examples that teach the style are further from where the model starts writing.
 */
const MOST_COMMIT_DIFF_CHARS = 8000;

/** The same for a branch's description, which is read once and pasted somewhere it will be read by people. */
const MOST_BRANCH_DIFF_CHARS = 24000;

/**
 * The least of a diff worth asking about. Below it, what the window has room for is the prompt around
 * the change and not the change, and a message written from that is written about nothing: measured,
 * a 4096-token window with an 8000-character `AGENTS.md` left the diff -1312 characters.
 */
const LEAST_DIFF_CHARS = 1500;

/** The share of a description's budget its commit messages may take, so the diff is never what is left out. */
const COMMITS_SHARE = 0.25;

/** A title is one line; room for a thinking model to think first, and no more. */
const MOST_TITLE_TOKENS = 200;

/** A pull request template longer than this is a document, not a form, and is not handed over. */
const MOST_TEMPLATE_CHARS = 6000;

/** What a history item in the graph hands its command, as much of it as is read. */
interface HistoryItem {
	readonly id?: unknown;
	readonly subject?: unknown;
}

export class GitWriter {

	/**
	 * One run per repository and kind of work; a second request for the same stops the first. By kind
	 * too, since a description asked for while a message was being written stopped the message with
	 * nothing said.
	 */
	private readonly running = new Map<string, AbortController>();
	/** The last run started for each key, kept after it ends: a Replace offered by an older run is stale. */
	private readonly latest = new Map<string, AbortController>();

	constructor(
		private readonly provider: ModelProvider,
		/** The model the panel is set to, which is the one used unless told otherwise. */
		private readonly chosen: () => string,
		private readonly rules: ProjectRules,
		private readonly git: GitContext,
	) { }

	register(): vscode.Disposable[] {
		return [
			// The Source Control box runs this with its repository's root, the state of its groups and
			// a token its own Cancel button cancels; the palette runs it with nothing.
			vscode.commands.registerCommand('nexusAi.generateCommitMessage', (root?: unknown, _groups?: unknown, token?: vscode.CancellationToken) =>
				this.commitMessage(rootOf(root), isToken(token) ? token : undefined)),
			vscode.commands.registerCommand('nexusAi.describeBranch', (provider?: unknown) => this.describeBranch(rootOf(provider))),
			// The graph's context menu runs this with the repository's provider and the history item.
			vscode.commands.registerCommand('nexusAi.describeSinceCommit', (provider?: unknown, item?: HistoryItem) =>
				this.describeBranch(rootOf(provider), typeof item?.id === 'string' ? { id: item.id, subject: typeof item.subject === 'string' ? item.subject : undefined } : undefined)),
			{ dispose: () => this.stopEverything() },
		];
	}

	/**
	 * A commit message for what is staged - or for everything, where nothing is, as smart commit
	 * would take it - written into the repository's box, over what was there but for its trailers
	 * (`trailersOf`), and not over anything typed while the model was answering: that is somebody
	 * typing, and their text wins.
	 */
	async commitMessage(root: vscode.Uri | undefined, token: vscode.CancellationToken | undefined): Promise<void> {
		const repository = await this.repository(root);
		if (!repository) {
			return;
		}
		const key = `commit:${repository.rootUri.toString()}`;
		await this.underProgress(key, token, vscode.l10n.t('Writing a commit message'), async abort => {
			const model = await this.model();
			if (!model) {
				void vscode.window.showWarningMessage(await this.noModel());
				return;
			}
			const before = repository.inputBox.value;
			const change = await this.git.forCommit(repository);
			if (change.files.length === 0) {
				void vscode.window.showInformationMessage(vscode.l10n.t('There is nothing to commit, so there is nothing to describe.'));
				return;
			}
			const settings = vscode.workspace.getConfiguration('nexusAi');
			const maxTokens = settings.get<number>('git.commitMessage.maxTokens', 400);
			const window = await this.windowFor(model, settings);
			const examples = examplesFrom(await this.git.recentMessages(repository, MESSAGES_READ), EXAMPLES_SHOWN);
			const rules = await this.projectRules(repository, settings);
			// What is left of the window once everything but the diff is in it, and never more than the
			// diff is worth (`MOST_COMMIT_DIFF_CHARS`). Where that is too little, the project's rules go
			// first and the older examples next, and where it is still too little that is said.
			const whole: Omit<CommitRequest, 'diff'> = { staged: change.staged, examples, branch: repository.state.HEAD?.name, rules };
			const fitted = roomFor(budgetFor(window, maxTokens), request => commitPrompt({ ...request, diff: '' }), whole,
				[request => request.rules ? { ...request, rules: undefined } : undefined, request => request.examples.length > 3 ? { ...request, examples: request.examples.slice(0, 3) } : undefined]);
			if (!fitted) {
				void vscode.window.showWarningMessage(tooSmall(window));
				return;
			}
			const prompt = commitPrompt({ ...fitted.request, diff: describeDiffWithin(change.files, Math.min(MOST_COMMIT_DIFF_CHARS, fitted.room)) });

			const reply = await this.ask(model, prompt, abort, window, maxTokens, settings);
			if (reply === undefined) {
				return;
			}
			// The author's own trailers - a `Signed-off-by` their commit template put in the box - are
			// theirs, and go back on whatever the model wrote; the rest of the box is written over.
			const trailers = trailersOf(before);
			const message = messageFrom(reply, trailers.join('\n'));
			if (!message) {
				void vscode.window.showWarningMessage(vscode.l10n.t('The model replied with nothing that could be a commit message.'));
				return;
			}
			if (repository.inputBox.value !== before) {
				// Not awaited. The box shows its Cancel button for as long as this command runs, and a
				// question nobody has answered yet - one that has slid into the notification centre -
				// kept it there, found by driving it: the sparkle did not come back until it was answered.
				// And answered late, only while it still means what it said: the box as it was when asked,
				// and no newer message written since.
				const replace = vscode.l10n.t('Replace');
				const asked = repository.inputBox.value;
				void vscode.window.showInformationMessage(
					vscode.l10n.t('The commit message box changed while the message was being written, so what is in it was left alone.'), replace)
					.then(chose => {
						if (chose === replace && repository.inputBox.value === asked && this.latest.get(key) === abort) {
							repository.inputBox.value = withTrailers(message, trailers);
						}
					});
				return;
			}
			repository.inputBox.value = withTrailers(message, trailers);
		});
	}

	/**
	 * A description of what a branch has on top of the branch it is for - or, from the graph, of
	 * the commits after the one chosen - opened as a Markdown document to be pasted wherever the pull
	 * request is opened. Only what is committed: work not yet committed is not part of a pull request.
	 */
	async describeBranch(root: vscode.Uri | undefined, since?: { readonly id: string; readonly subject?: string }): Promise<void> {
		const repository = await this.repository(root);
		if (!repository) {
			return;
		}
		await this.underProgress(`describe:${repository.rootUri.toString()}`, undefined, vscode.l10n.t('Writing a pull request description'), async abort => {
			const model = await this.model();
			if (!model) {
				void vscode.window.showWarningMessage(await this.noModel());
				return;
			}
			const current = repository.state.HEAD?.name;
			let base = since?.id;
			if (!base) {
				const refs = await this.git.branchRefs(repository);
				base = baseFor({ current, branchBase: await this.git.branchBase(repository), remoteHead: refs.remoteHead, branches: refs.branches, remotes: refs.remotes });
			}
			if (!base) {
				void vscode.window.showWarningMessage(vscode.l10n.t('Could not tell which branch {0} is meant to be merged into. Run this from a commit in the Source Control graph to say where the pull request starts.', current ?? 'HEAD'));
				return;
			}
			const named = since ? (since.subject ? `${since.id.slice(0, 8)} (${since.subject})` : since.id.slice(0, 8)) : base;
			const branch = await this.git.branch(repository, base);
			if (!branch) {
				void vscode.window.showWarningMessage(vscode.l10n.t('{0} and {1} share no history, so there is no range of commits to describe.', current ?? 'HEAD', named));
				return;
			}
			if (branch.commits.length === 0) {
				void vscode.window.showInformationMessage(vscode.l10n.t('{0} has no commits that {1} does not have, so there is nothing to describe.', current ?? 'HEAD', named));
				return;
			}
			const settings = vscode.workspace.getConfiguration('nexusAi');
			const maxTokens = settings.get<number>('git.description.maxTokens', 1500);
			const window = await this.windowFor(model, settings);
			const template = await readTemplate(repository);
			const rules = await this.projectRules(repository, settings);
			const budget = budgetFor(window, maxTokens);
			// The commits fitted to a share of their own first, so thirty long messages cannot leave the
			// diff no room; then the rules and the template go, in that order, where it still has none.
			const whole: Omit<DescriptionRequest, 'diff'> = { commits: commitsWithin(branch.commits, Math.floor(budget * COMMITS_SHARE)), branch: current, base: named, template, rules };
			const fitted = roomFor(budget, request => descriptionPrompt({ ...request, diff: '' }), whole,
				[request => request.rules ? { ...request, rules: undefined } : undefined, request => request.template ? { ...request, template: undefined } : undefined]);
			if (!fitted) {
				void vscode.window.showWarningMessage(tooSmall(window));
				return;
			}
			const prompt = descriptionPrompt({ ...fitted.request, diff: describeDiffWithin(branch.files, Math.min(MOST_BRANCH_DIFF_CHARS, fitted.room)) });

			const reply = await this.ask(model, prompt, abort, window, maxTokens, settings);
			if (reply === undefined) {
				return;
			}
			const description = descriptionFrom(reply, fitted.request.template);
			if (!description) {
				void vscode.window.showWarningMessage(vscode.l10n.t('The model replied with nothing that could be a description.'));
				return;
			}
			// Where it wrote no title - which with a template it nearly never does - one line more,
			// asked on its own; and where even that says nothing, the branch's one commit, or its name.
			// A failure of that one line does not take the description with it.
			let title = description.title;
			if (!title) {
				let asked: string | undefined;
				try {
					asked = await this.ask(model, titlePrompt(branch.commits, description.body), abort, window, MOST_TITLE_TOKENS, settings, false);
				} catch {
					asked = undefined;
				}
				if (abort.signal.aborted) {
					return;
				}
				title = (asked && titleFrom(asked)) || (branch.commits.length === 1 ? branch.commits[0].split('\n')[0] : current ?? named);
			}
			const document = await vscode.workspace.openTextDocument({ language: 'markdown', content: describedAs(title, description.body) });
			await vscode.window.showTextDocument(document, { preview: false });
		});
	}

	/** The repository a command means, or nothing after saying why there is none. */
	private async repository(root: vscode.Uri | undefined): Promise<GitRepository | undefined> {
		const found: Found<GitRepository> = await this.git.repositoryFor(root, vscode.window.activeTextEditor?.document.uri);
		if (!found.ok) {
			if (found.why) {
				void vscode.window.showInformationMessage(found.why);
			}
			return undefined;
		}
		return found.found;
	}

	/**
	 * One piece of work on a repository, under progress the reader can stop.
	 *
	 * From the Source Control box the box's own Cancel button is the way to stop it - the box swaps
	 * its button for one while the command runs, and cancels the token it handed over - so the
	 * progress is drawn in Source Control, where the reader is looking. From anywhere else it is a
	 * notification with a Cancel of its own.
	 */
	private async underProgress(key: string, token: vscode.CancellationToken | undefined, title: string, work: (abort: AbortController) => Promise<void>): Promise<void> {
		this.running.get(key)?.abort();
		const abort = new AbortController();
		this.running.set(key, abort);
		this.latest.set(key, abort);
		const listening = token?.onCancellationRequested(() => abort.abort());
		try {
			await vscode.window.withProgress(
				token ? { location: vscode.ProgressLocation.SourceControl, title } : { location: vscode.ProgressLocation.Notification, title, cancellable: true },
				async (_progress, own) => {
					own.onCancellationRequested(() => abort.abort());
					try {
						await work(abort);
					} catch (error) {
						if (!abort.signal.aborted) {
							void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
						}
					}
				});
		} finally {
			listening?.dispose();
			if (this.running.get(key) === abort) {
				this.running.delete(key);
			}
		}
	}

	/**
	 * The reply, or nothing where it was stopped or failed - a failure having been said. A reply that
	 * reached the token limit is refused rather than used: half a message in the box looks finished.
	 * Not a title's, whose first line is all that is read, and whose limit is not a setting to raise.
	 */
	private async ask(model: string, prompt: GitPrompt, abort: AbortController, window: number, maxTokens: number, settings: vscode.WorkspaceConfiguration, refuseCutOff = true): Promise<string | undefined> {
		// Stopped while git was still being read: nothing to ask.
		if (abort.signal.aborted) {
			return undefined;
		}
		let raw = '';
		let stats: CompletionStats;
		try {
			stats = await this.provider.chat(
				model,
				[{ role: 'system', content: prompt.system }, { role: 'user', content: prompt.user }],
				token => { raw += token; },
				abort.signal,
				{
					contextWindow: window,
					maxTokens,
					timeoutMs: settings.get<number>('git.timeoutMs', 120000),
					temperature: settings.get<number>('git.temperature', 0.2),
				});
		} catch (error) {
			if (abort.signal.aborted) {
				return undefined;
			}
			throw error;
		}
		if (abort.signal.aborted) {
			return undefined;
		}
		if (refuseCutOff && stopsAtMaxTokens(model) && cutOff(stats, maxTokens)) {
			void vscode.window.showWarningMessage(vscode.l10n.t('The answer was cut off at {0} tokens and was not used. Raise the limit in the Nexus AI settings under Git.', maxTokens));
			return undefined;
		}
		return raw;
	}

	private stopEverything(): void {
		for (const abort of this.running.values()) {
			abort.abort();
		}
		this.running.clear();
	}

	/** The model that answers: the one set for Git, else the panel's, else whatever is installed that can chat. */
	private async model(): Promise<string> {
		const configured = vscode.workspace.getConfiguration('nexusAi').get<string>('git.model', '').trim();
		if (configured) {
			return configured;
		}
		const panel = this.chosen().trim();
		if (panel) {
			return panel;
		}
		try {
			return defaultModel(facesOf(await this.provider.listModels()), undefined) ?? '';
		} catch {
			return '';
		}
	}

	/** Why no model would answer, in the same words the terminal box uses. */
	private async noModel(): Promise<string> {
		try {
			const status = await this.provider.status();
			if (!status.available) {
				return status.error
					?? vscode.l10n.t('Nothing is answering at {0}. Start Ollama, or connect a service in the Nexus AI panel.', status.baseUrl);
			}
		} catch {
			// The sentence below is still true and is the useful one.
		}
		return vscode.l10n.t('No model is installed yet. Open the Nexus AI panel to get one.');
	}

	/** The context window, which is a correctness setting here as everywhere: see the extension's CLAUDE.md. */
	private async windowFor(model: string, settings: vscode.WorkspaceConfiguration): Promise<number> {
		const wanted = settings.get<number>('contextWindow', 16384);
		try {
			const capable = await this.provider.contextLimit?.(model);
			return capable ? Math.min(capable, wanted) : wanted;
		} catch {
			return wanted;
		}
	}

	/**
	 * What the project says about itself, on the terms everything else gives it: never in a workspace
	 * nobody has trusted, never where it is turned off. A project whose `AGENTS.md` says how commits
	 * are written is the project whose commits most need to be written that way.
	 */
	private async projectRules(repository: GitRepository, settings: vscode.WorkspaceConfiguration): Promise<string | undefined> {
		if (!settings.get<boolean>('projectRules.enabled', true)) {
			return undefined;
		}
		try {
			// A path inside the folder, for the reason `terminalPrompt.ts` gives: the chain is read from
			// the parent of what it is handed.
			const read = await this.rules.read(vscode.Uri.joinPath(repository.rootUri, 'AGENTS.md'), settings.get<number>('projectRules.maxChars', 8000), vscode.workspace.isTrusted);
			return read.prompt.length > 0 ? read.prompt : undefined;
		} catch {
			return undefined;
		}
	}
}

/** The repository's pull request template, where it has one short enough to be a form. */
async function readTemplate(repository: GitRepository): Promise<string | undefined> {
	for (const one of TEMPLATE_PATHS) {
		try {
			const text = new TextDecoder('utf-8').decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(repository.rootUri, one))).trim();
			if (text) {
				return text.length <= MOST_TEMPLATE_CHARS ? text : undefined;
			}
		} catch {
			// Not there; the next place GitHub looks.
		}
	}
	return undefined;
}

/**
 * The room a prompt leaves its diff, making room where there is too little by each of `shrink` in turn,
 * or nothing where even then there is less than `LEAST_DIFF_CHARS`. A step that has nothing to give
 * up answers nothing and the next is tried.
 */
function roomFor<T>(budget: number, frame: (request: T) => GitPrompt, request: T, shrink: readonly ((request: T) => T | undefined)[]): { request: T; room: number } | undefined {
	const measure = (one: T) => {
		const prompt = frame(one);
		return budget - prompt.system.length - prompt.user.length;
	};
	let room = measure(request);
	for (const step of shrink) {
		if (room >= LEAST_DIFF_CHARS) {
			break;
		}
		const smaller = step(request);
		if (smaller) {
			request = smaller;
			room = measure(request);
		}
	}
	return room >= LEAST_DIFF_CHARS ? { request, room } : undefined;
}

/** Why nothing was asked: the window cannot hold the change beside what has to go with it. */
function tooSmall(window: number): string {
	return vscode.l10n.t('A context window of {0} tokens leaves no room for the change itself. Raise nexusAi.contextWindow, or choose a model that reads more.', window);
}

/** The root a command was run for: a URI itself, or anything carrying one as `rootUri`, as a `SourceControl` does. */
function rootOf(argument: unknown): vscode.Uri | undefined {
	if (argument instanceof vscode.Uri) {
		return argument;
	}
	const carried = (argument as { rootUri?: unknown } | undefined)?.rootUri;
	return carried instanceof vscode.Uri ? carried : undefined;
}

function isToken(value: unknown): value is vscode.CancellationToken {
	return typeof (value as vscode.CancellationToken | undefined)?.onCancellationRequested === 'function';
}
