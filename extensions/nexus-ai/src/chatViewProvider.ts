/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The Nexus AI panel, from the extension's side.
//
// The webview draws and nothing else. What a model is called, how a reply breaks into blocks, and
// what the editor is offering to attach are all worked out here, where they can be tested, and the
// panel is sent the answer. That is the same split the Blueprint canvas uses, and it is what keeps
// one set of rules from becoming two that drift.
//
// A reply is sent as blocks rather than as tokens. Re-reading and re-drawing a whole answer on
// every token is quadratic and throws away the reader's text selection several times a second;
// `changedFrom` says which block is the first to differ, and in a stream that is nearly always the
// last one.

import * as vscode from 'vscode';
import { findMentionable, gatherContext, previewContext } from './contextGatherer';
import { FileIcons } from './fileIcons';
import { forget, remember, Remembered, titleOf } from './pure/history';
import { EditService, EditState } from './editService';
import { InlineReview } from './inlineReview';
import { ModelInstaller } from './modelInstaller';
import { EditBlock } from './pure/edits';
import { nearestRegion, retryPrompt } from './pure/retry';
import { Block, blocksFrom, deltaFrom } from './pure/markdown';
import { answerStep, EditOutcome, editStep, gatherStep, readingStep, Reasoning, retryStep, splitReasoning, Step, stepsDelta, stoppedStep, thoughtSteps } from './pure/reasoning';
import { DEFAULT_MODE, ModeId, modeOf, MODES, promptFor, Surroundings } from './pure/modes';
import { defaultModel, facesOf } from './pure/models';
import { ChatMessage, CompletionStats, ModelInfo, ModelProvider } from './providers/modelProvider';
import { AgentSession, AgentStep } from './agent/agentSession';
import { Approval, ToolRunner } from './agent/toolRunner';
import { CommandRunner, shellName } from './agent/commandRunner';
import { DEFAULT_ALLOWED, prefixOf } from './pure/commandSafety';
import { toolProtocol } from './pure/tools';
import { isAgentItself } from './pure/cloud';

/** Where the reader's last choice of model is kept, so the panel opens on it next time. */
const CHOSEN_MODEL = 'nexusAi.model';

/**
 * Past conversations, in the workspace they were about. A question about this code belongs to this
 * project, and following someone into a different one would be the wrong kind of memory.
 */
const CONVERSATIONS = 'nexusAi.conversations';

/** What the panel may do with an answer here. Per workspace: it is a decision about this project. */
const MODE = 'nexusAi.mode';

/**
 * Where a reply stops whatever the model thinks. Long enough for any answer worth reading - a
 * thousand lines of code - and short enough that a model which has started repeating itself stops
 * rather than filling the panel until somebody notices and presses Stop.
 */
const MOST_REPLY_TOKENS = 4096;

/** How many are kept. Beyond this the oldest goes, which is what nobody was going back to. */
const REMEMBERED = 30;

/** How often the panel is told about a growing reply. Long enough to coalesce a fast local model
 * into one repaint a frame, short enough that nobody sees it arrive in steps. */
const STREAM_INTERVAL_MS = 60;

/** One side of one exchange, in the shape the panel draws. */
interface Turn {
	readonly role: 'user' | 'assistant';
	text: string;
	/** For a question: what the editor handed over with it, as the reader reads it. */
	attached?: readonly string[];
	/**
	 * The same thing as the gatherer names it. Asking again has to send the ids: the labels are
	 * what a person reads (`checkout()`, `src/checkout.ts`) and match nothing, so a retry that
	 * replayed them would quietly ask the question again with no context at all.
	 */
	asked?: readonly string[];
	named?: readonly string[];
	/**
	 * What did not fit in the budget. A file left out of an edit request is the whole difference
	 * between a change that lands and one that quotes lines from nowhere, so it is not left silent.
	 */
	left?: readonly string[];
	/** Set when the reader stopped this answer, so it still says so after the panel is rebuilt. */
	stopped?: boolean;
	/**
	 * For an answer that proposed changes: what became of each, by the index of its block. Kept on
	 * the turn so a panel rebuilt after the sidebar hid it does not offer to apply something that
	 * was applied ten minutes ago.
	 */
	edits?: Record<number, { state: EditState | 'proposed'; because: string; loose?: boolean }>;
	steps?: readonly Step[];
	/** For an answer: which model gave it, and what it cost. */
	model?: string;
	stats?: CompletionStats;
	error?: string;
}

/** The changes an answer proposed, each with the index of the block it was written in. */
function editsIn(text: string): { readonly at: number; readonly edit: EditBlock }[] {
	const found: { at: number; edit: EditBlock }[] = [];
	blocksFrom(text, { final: true }).forEach((block, at) => {
		if (block.kind === 'edit') {
			found.push({ at, edit: { path: block.path, search: block.search, replace: block.replace } });
		}
	});
	return found;
}

/** One conversation, as it is kept between sessions. */
type Conversation = Remembered<Turn>;

type FromPanel =
	| { type: 'ready' }
	| { type: 'history' }
	| { type: 'open'; id: string }
	| { type: 'forget'; id: string }
	| { type: 'refresh' }
	| { type: 'pull'; model: string }
	| { type: 'cancelPull' }
	| { type: 'browse' }
	| { type: 'chat'; model: string; text: string; attachments: readonly string[]; named?: readonly string[] }
	| { type: 'stop' }
	| { type: 'pick'; model: string }
	| { type: 'insert'; text: string }
	| { type: 'retry'; index: number }
	| { type: 'mode'; id: string }
	| { type: 'findFiles'; query: string }
	| { type: 'icons'; paths: readonly string[] }
	| { type: 'applyEdit'; index: number; block: number }
	| { type: 'discardEdit'; index: number; block: number }
	| { type: 'clear' };

export class ChatViewProvider implements vscode.WebviewViewProvider {

	static readonly viewType = 'nexusAi.chat';

	private view: vscode.WebviewView | undefined;
	private chatAbort: AbortController | undefined;
	private history: ChatMessage[] = [];
	private readonly disposables: vscode.Disposable[] = [];
	private model = '';
	/** Set while a reply is arriving, so the panel is told about it at a steady rate. */
	private stream: {
		raw: string;
		reply: string;
		thought: string;
		blocks: readonly Block[];
		context?: Step;
		/** What the agent has done this turn. Empty in every mode but Agent. */
		tools: readonly AgentStep[];
		askedAt: number;
		timer?: NodeJS.Timeout;
	} | undefined;
	/**
	 * The conversation as the panel should draw it. Kept here rather than in the webview because a
	 * view is destroyed the moment the sidebar hides it: without this, hiding the panel while a
	 * reply was arriving would lose the reply, and coming back would show an empty transcript.
	 */
	private turns: Turn[] = [];
	/**
	 * Bumped by anything that makes an answer in flight no longer the answer anyone is waiting for.
	 * A stream that finishes after that writes its result nowhere: without it, stopping a reply and
	 * asking something else lands the first model's timings on the second question's answer.
	 */
	private run = 0;
	/** A download in flight, so a rebuilt panel can show that it is still going. */
	private pulling: string | undefined;
	/** The file the reader was last in. `visibleTextEditors` is ordered by column, not by use. */
	private lastEditor: vscode.TextEditor | undefined;
	/** Which conversation is on screen. A fresh one is only written down once it has been used. */
	private conversation = newId();
	/**
	 * What the panel is allowed to do with an answer. Per workspace, not per machine: whether a
	 * model may write to these files is a decision about this project.
	 */
	private mode: ModeId = DEFAULT_MODE;
	private readonly edits = new EditService();
	/**
	 * Proposals shown in the file itself. It reports back here when one is applied or discarded
	 * from the editor, so the card in the panel says the same thing as the lens in the file.
	 */
	readonly inlineReview = new InlineReview((message, block, applied) => this.markEdit(message, block, applied
		? { state: 'applied', because: '' }
		: { state: 'discarded', because: '' }));
	/**
	 * The last list from the backend, kept for one thing: how much each model can hold at once.
	 * Ollama defaults to 4096 tokens whatever the model is capable of, and silently throws away
	 * everything past it - which is a file the model then quotes from memory.
	 */
	private installed: readonly ModelInfo[] = [];
	private readonly icons = new FileIcons(() => this.sendIconFont());
	/**
	 * What Agent mode runs commands with, and the loop that drives it. Both are built once and kept:
	 * the runner owns the terminal everything it runs is mirrored into, and a fresh one per question
	 * would leave a trail of dead terminal tabs behind every conversation.
	 */
	private readonly commands = new CommandRunner(() => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
	private readonly tools: ToolRunner;
	private readonly agent: AgentSession;

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly provider: ModelProvider,
		private readonly installer: ModelInstaller,
		private readonly popular: () => readonly { model: string; family: string; size?: string }[],
	) {
		this.model = context.globalState.get<string>(CHOSEN_MODEL, '');
		this.mode = modeOf(context.workspaceState.get<string>(MODE)).id;
		this.tools = new ToolRunner(
			this.edits,
			this.commands,
			// Read at the moment a tool runs rather than held: letting a command through by
			// remembering its prefix has to take effect on the next command, not the next window.
			() => {
				const settings = vscode.workspace.getConfiguration('nexusAi');
				return {
					allowedCommands: settings.get<string[]>('agent.allowedCommands', [...DEFAULT_ALLOWED]),
					commandTimeoutMs: settings.get<number>('agent.commandTimeoutMs', 180000),
					searchLimit: settings.get<number>('agent.searchLimit', 4000),
				};
			},
			(command, because) => this.askAbout(command, because),
			command => this.allowFrom(command),
		);
		this.agent = new AgentSession(provider, this.tools);
	}

	resolveWebviewView(webviewView: vscode.WebviewView): void {
		this.view = webviewView;
		const setiIcons = this.icons.root;
		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: [
				vscode.Uri.joinPath(this.context.extensionUri, 'media'),
				// The icons a file gets here are the ones the file tree draws, read from the icon
				// theme itself rather than drawn again by hand.
				...(setiIcons ? [setiIcons] : []),
			],
		};
		webviewView.webview.html = this.html(webviewView.webview);
		this.disposables.push(webviewView.webview.onDidReceiveMessage((message: FromPanel) => this.receive(message)));

		// What the editor is offering to attach changes as the reader moves around in it, and the
		// panel says so before the message is sent rather than after.
		this.lastEditor = vscode.window.activeTextEditor;
		this.disposables.push(vscode.window.onDidChangeActiveTextEditor(editor => {
			if (editor) {
				this.lastEditor = editor;
			}
			void this.sendAttachments();
		}));
		this.disposables.push(vscode.window.onDidChangeTextEditorSelection(event => {
			if (event.textEditor === vscode.window.activeTextEditor) {
				this.sendAttachments();
			}
		}));
		this.disposables.push(this.icons.watch());
		this.disposables.push(...this.watchInstalls());
		this.disposables.push(webviewView.onDidDispose(() => this.dispose()));
	}

	dispose(): void {
		// Dropped rather than kept: this runs whenever the sidebar hides the panel, and a disposed
		// view throws on being written to. New Chat from the command palette with the panel hidden
		// is exactly that write.
		this.view = undefined;
		this.chatAbort?.abort();
		for (const disposable of this.disposables.splice(0)) {
			disposable.dispose();
		}
	}

	/**
	 * The terminal the agent mirrors what it runs into, and the emitters behind it. Deliberately
	 * not torn down in `dispose()`: that runs every time the sidebar is hidden, and a log of what
	 * the agent did to your files is not something to close because somebody collapsed a panel.
	 * It goes when the extension does.
	 */
	disposeAgent(): void {
		this.commands.dispose();
	}

	async refreshModels(): Promise<void> {
		await this.sendStatusAndModels();
	}

	/** Starts a new conversation. The view's title bar calls this; so does the command palette. */
	newChat(): void {
		void this.inlineReview.clear();
		this.chatAbort?.abort();
		this.run++;
		this.remember();
		this.history = [];
		this.turns = [];
		this.conversation = newId();
		this.stopStream();
		this.nameView();
		this.post({ type: 'cleared' });
	}

	/** Shows or hides the list of earlier conversations, from the button in the view's title bar. */
	toggleHistory(): void {
		this.sendHistory();
		this.post({ type: 'toggleHistory' });
	}

	/**
	 * Names the view after the conversation on screen. The panel draws no bar of its own: this title
	 * is what the workbench shows above it, in the row that already has the panel's other controls.
	 */
	private nameView(): void {
		if (!this.view) {
			return;
		}
		const first = this.turns.find(turn => turn.role === 'user');
		this.view.title = first ? titleOf(first.text) : undefined;
	}

	// --- what was said before ---------------------------------------------------------------------

	private conversations(): Conversation[] {
		return this.context.workspaceState.get<Conversation[]>(CONVERSATIONS, []);
	}

	/**
	 * Writes the conversation on screen into the list, under a title taken from its first question.
	 * An empty one is not written down: a panel opened and closed is not a conversation.
	 */
	private remember(): void {
		const first = this.turns.find(turn => turn.role === 'user');
		if (!first) {
			return;
		}
		const kept = remember(this.conversations(), {
			id: this.conversation,
			title: titleOf(first.text),
			updatedAt: Date.now(),
			turns: this.turns.slice(-40),
		}, REMEMBERED);
		void this.context.workspaceState.update(CONVERSATIONS, kept);
	}

	private sendHistory(): void {
		this.post({
			type: 'history',
			current: this.conversation,
			items: this.conversations().map(one => ({
				id: one.id,
				title: one.title,
				updatedAt: one.updatedAt,
				exchanges: one.turns.filter(turn => turn.role === 'user').length,
			})),
		});
	}

	/**
	 * Puts an earlier conversation back on screen. What the model is told is rebuilt from what is
	 * on screen rather than from what was sent at the time: the context attached to those questions
	 * described files that have since been edited, and replaying it would describe a past that is
	 * no longer true.
	 */
	private open(id: string): void {
		const found = this.conversations().find(one => one.id === id);
		if (!found) {
			return;
		}
		this.chatAbort?.abort();
		this.run++;
		this.stopStream();
		this.remember();
		this.conversation = found.id;
		this.turns = found.turns.map(turn => ({ ...turn }));
		this.history = this.turns
			.filter(turn => turn.role === 'user' || turn.text.length > 0)
			.map(turn => ({ role: turn.role, content: turn.text }));
		this.nameView();
		this.post({ type: 'restore', turns: this.drawable(), working: false });
		this.sendHistory();
	}

	private forget(id: string): void {
		void this.context.workspaceState.update(CONVERSATIONS, forget(this.conversations(), id));
		if (id === this.conversation) {
			this.newChat();
		}
		this.sendHistory();
	}

	/** Ends the repeating flush. Dropping the stream without this leaves the timer running for the
	 * life of the window, redrawing a reply nobody is waiting for. */
	private stopStream(): void {
		if (this.stream?.timer) {
			clearInterval(this.stream.timer);
		}
		this.stream = undefined;
	}

	/** The conversation in the shape the panel draws it. */
	private drawable(): unknown[] {
		return this.turns.map(turn => ({ ...turn, blocks: turn.role === 'assistant' ? blocksFrom(turn.text, { final: true }) : undefined }));
	}

	private post(message: unknown): void {
		void this.view?.webview.postMessage(message);
	}

	private async receive(message: FromPanel): Promise<void> {
		switch (message.type) {
			case 'ready':
				// The view was just built, which happens every time the sidebar shows it again. It
				// knows nothing; everything it should be showing is here.
				// A view that is rebuilt mid-reply has never seen the blocks the stream is counted
				// against, so the count starts again: otherwise the next delta would splice at an
				// index the drawing does not have and the answer would come apart in silence.
				if (this.stream) {
					this.stream.blocks = [];
				}
				this.nameView();
				this.post({
					type: 'restore',
					turns: this.drawable(),
					working: !!this.stream,
					pulling: this.pulling,
					mode: this.mode,
					// The table itself, not just which one is on: what a mode allows is decided in
					// pure/modes.ts, and a second copy in the webview is a second answer to it.
					modes: MODES,
					expandThoughts: vscode.workspace.getConfiguration('nexusAi').get<boolean>('reasoning.expandWhileThinking', true),
				});
				this.sendIconFont();
				this.sendHistory();
				await this.sendStatusAndModels();
				await this.sendAttachments();
				return;
			case 'refresh':
				await this.sendStatusAndModels();
				return;
			case 'pull':
				await this.pullModel(message.model);
				return;
			case 'cancelPull':
				this.installer.cancel();
				return;
			case 'browse':
				await vscode.commands.executeCommand('nexusAi.browseModels');
				return;
			case 'chat':
				await this.chat(message.model, message.text, message.attachments, message.named ?? []);
				return;
			case 'stop':
				this.chatAbort?.abort();
				return;
			case 'pick':
				this.model = message.model;
				void this.context.globalState.update(CHOSEN_MODEL, message.model);
				this.describeView();
				return;
			case 'insert':
				await this.insert(message.text);
				return;
			case 'retry':
				await this.retry(message.index);
				return;
			case 'findFiles': {
				const found = await findMentionable(message.query);
				this.post({ type: 'files', query: message.query, files: found.map(one => ({ ...one, icon: this.icons.of(one.path) })) });
				return;
			}
			case 'icons':
				this.post({ type: 'icons', icons: Object.fromEntries(message.paths.map(path => [path, this.icons.of(path)])) });
				return;
			case 'mode':
				this.mode = modeOf(message.id).id;
				void this.context.workspaceState.update(MODE, this.mode);
				return;
			case 'applyEdit':
				await this.settleOne(message.index, message.block);
				return;
			case 'discardEdit':
				await this.dropOne(message.index, message.block);
				return;
			case 'history':
				this.sendHistory();
				return;
			case 'open':
				this.open(message.id);
				return;
			case 'forget':
				this.forget(message.id);
				return;
			case 'clear':
				this.newChat();
				return;
		}
	}

	/**
	 * What becomes of the changes an answer proposed, now that it has finished proposing them.
	 *
	 * Weighed one at a time and in order, because they are not independent: two edits to the same
	 * file are placed against the file as the one before them left it, which is the only way a
	 * second edit can be trusted at all.
	 */
	private async settleEdits(index: number): Promise<void> {
		const turn = this.turns[index];
		const mode = modeOf(this.mode);
		if (!turn || turn.role !== 'assistant' || !mode.edits) {
			return;
		}
		const proposed = editsIn(turn.text);
		if (proposed.length === 0) {
			return;
		}

		const settled: NonNullable<Turn['edits']> = { ...turn.edits };
		const retried: string[] = [];
		for (const proposal of proposed) {
			// A block that missed gets one more go, with the lines it was aiming at written out in
			// front of it. Not a second guess at the edit: whatever comes back is held to exactly
			// the same rules, and if that misses too the answer is still no.
			const one = await this.oneMoreGo(proposal, turn.model);
			if (one.edit !== proposal.edit) {
				retried.push(one.edit.path);
			}
			const weighed = await this.edits.weigh(one.edit);
			if (weighed.verdict === 'refuse') {
				settled[one.at] = { state: 'refused', because: weighed.because };
				continue;
			}
			if (mode.applies && weighed.verdict === 'apply') {
				const outcome = await this.edits.apply(one.edit);
				settled[one.at] = { state: outcome.state, because: outcome.because, loose: outcome.loose };
				continue;
			}
			// Held rather than proposed: in a mode that applies by itself, this one did not, and the
			// card has to say which of the two it is or the mode means nothing.
			// Shown where it would land, because a card says what a model wants to do and the file
			// says what that looks like between the lines already there. Only the card's word is
			// changed if that fails: an edit nobody can see in place is still an edit.
			const uri = this.edits.uriOf(one.edit.path);
			const inFile = uri ? await this.inlineReview.show(uri, one.edit, index, one.at) : false;
			settled[one.at] = {
				state: mode.applies ? 'held' : 'proposed',
				because: weighed.because || (inFile ? 'waiting in the file' : ''),
			};
		}
		turn.edits = settled;
		this.post({ type: 'edits', index, edits: settled });
		const asked = retryStep(retried);
		if (asked) {
			this.sendSteps(index, [...(turn.steps ?? []).filter(one => one.kind !== 'retry'), asked]);
		}
		this.refreshEditStep(index);
	}

	private refreshEditStep(index: number): void {
		const turn = this.turns[index];
		if (!turn || turn.role !== 'assistant') {
			return;
		}
		const outcomes: EditOutcome[] = [];
		for (const one of editsIn(turn.text)) {
			const weighed = turn.edits?.[one.at];
			if (weighed) {
				outcomes.push({ path: one.edit.path, state: weighed.state, because: weighed.because });
			}
		}
		const step = editStep(outcomes);
		const rest = (turn.steps ?? []).filter(one => one.kind !== 'edit');
		this.sendSteps(index, step ? [...rest, step] : rest);
	}

	/**
	 * A refused block, asked about once more. The model is shown what it wrote and what the file
	 * really says there; anything it writes back is parsed by the same parser and placed by the
	 * same rules, so this can only turn a miss into a hit or leave it a miss.
	 */
	private async oneMoreGo(proposal: { at: number; edit: EditBlock }, model: string | undefined): Promise<{ at: number; edit: EditBlock }> {
		const weighed = await this.edits.weigh(proposal.edit);
		if (weighed.problem !== 'notFound' || !model) {
			return proposal;
		}
		const text = await this.edits.textOfPath(proposal.edit.path);
		if (text === undefined) {
			return proposal;
		}

		try {
			const asked = retryPrompt(proposal.edit.path, proposal.edit.search, nearestRegion(text, proposal.edit.search));
			const reply = await this.provider.complete(
				model,
				[{ role: 'system', content: promptFor(this.mode) }, { role: 'user', content: asked }],
				new AbortController().signal,
				{ contextWindow: this.windowFor(model), maxTokens: MOST_REPLY_TOKENS });
			const found = editsIn(reply);
			const again = found.find(candidate => candidate.edit.path === proposal.edit.path) ?? found[0];
			if (again && (await this.edits.weigh(again.edit)).verdict !== 'refuse') {
				return { at: proposal.at, edit: again.edit };
			}
		} catch {
			// The backend went away, or the model said nothing usable. The first answer stands.
		}
		return proposal;
	}

	/**
	 * One edit, applied because somebody asked for it - from the card, or from the lens in the file.
	 * Where a review is already open in the file, both halves are sitting in the buffer and the work
	 * is to drop one of them; applying the edit a second time would put the change in twice.
	 */
	private async settleOne(index: number, at: number): Promise<void> {
		const open = this.inlineReview.idFor(index, at);
		if (open) {
			await this.inlineReview.apply(open);
			return;
		}
		const turn = this.turns[index];
		const found = turn ? editsIn(turn.text).find(one => one.at === at) : undefined;
		if (!turn || !found) {
			return;
		}
		const outcome = await this.edits.apply(found.edit);
		this.markEdit(index, at, { state: outcome.state, because: outcome.because, loose: outcome.loose });
	}

	/** Dropped from the card. A review open in the file has to be taken back out of the buffer. */
	private async dropOne(index: number, at: number): Promise<void> {
		const open = this.inlineReview.idFor(index, at);
		if (open) {
			await this.inlineReview.discard(open);
			return;
		}
		this.markEdit(index, at, { state: 'discarded', because: '' });
	}

	private markEdit(index: number, at: number, what: { state: EditState | 'proposed'; because: string; loose?: boolean }): void {
		const turn = this.turns[index];
		if (!turn) {
			return;
		}
		turn.edits = { ...turn.edits, [at]: what };
		this.post({ type: 'edits', index, edits: turn.edits });
		this.refreshEditStep(index);
		this.remember();
	}

	/**
	 * How much the model is asked to hold at once.
	 *
	 * This is not a tuning knob, it is a correctness fix. Ollama's own default is 4096 tokens no
	 * matter what the model can do, and anything past that is dropped without a word - measured
	 * here on a 5137-token prompt, the model was handed 2050 of it and answered from what was left,
	 * which for an edit means quoting a file it was never shown. The model's own limit is the
	 * ceiling, and the setting is there for machines where memory is the binding constraint.
	 */
	private windowFor(model: string): number {
		const wanted = vscode.workspace.getConfiguration('nexusAi').get<number>('contextWindow', 16384);
		const capable = this.installed.find(one => one.name === model)?.contextTokens;
		return capable ? Math.min(capable, wanted) : wanted;
	}

	/**
	 * Where the agent is standing, for the part of the prompt that tells it. Two folders deep and
	 * capped at 200 entries: enough for the first call to name a file that exists, small enough
	 * that a large repository does not spend the window on a directory tree.
	 */
	private async surroundings(): Promise<Surroundings | undefined> {
		const root = vscode.workspace.workspaceFolders?.[0];
		if (!root) {
			return undefined;
		}
		const found = await this.tools.listing('', 2, 200);
		return {
			shell: shellName(),
			root: root.name,
			listing: found.length ? found.join('\n') : undefined,
		};
	}

	/**
	 * Asking about something the agent wants to do that is not on the list.
	 *
	 * A modal, and not a card in the panel, for one reason that decides it: this webview is
	 * destroyed the moment the sidebar hides it. A card asking permission would disappear with it
	 * while the loop waited on an answer that could no longer arrive. A modal belongs to the
	 * window, so hiding the panel, opening a file or switching editors all leave it standing.
	 */
	private async askAbout(what: string, because: string): Promise<Approval> {
		const always = vscode.l10n.t('Always Allow');
		const run = vscode.l10n.t('Run');
		const offerAlways = !what.startsWith('change ') && !what.startsWith('create ') && !what.startsWith('replace ');
		const buttons = offerAlways ? [run, always] : [run];
		const answer = await vscode.window.showWarningMessage(
			vscode.l10n.t('Nexus Agent wants to run: {0}', what),
			{ modal: true, detail: because ? `${because[0].toUpperCase()}${because.slice(1)}.` : undefined },
			...buttons,
		);
		if (answer === always) {
			return 'always';
		}
		return answer === run ? 'run' : 'skip';
	}

	/**
	 * Remembers a command's prefix so the same kind of command runs by itself next time. Written to
	 * the workspace, not the machine: `npm test` being safe here says nothing about anywhere else.
	 */
	private async allowFrom(command: string): Promise<void> {
		const prefix = prefixOf(command);
		if (!prefix) {
			return;
		}
		const settings = vscode.workspace.getConfiguration('nexusAi');
		const allowed = settings.get<string[]>('agent.allowedCommands', [...DEFAULT_ALLOWED]);
		if (allowed.includes(prefix)) {
			return;
		}
		const target = vscode.workspace.workspaceFolders?.length
			? vscode.ConfigurationTarget.Workspace
			: vscode.ConfigurationTarget.Global;
		await settings.update('agent.allowedCommands', [...allowed, prefix], target);
	}

	/** The active model, shown next to the view's title where VS Code puts a view's description. */
	private describeView(): void {
		if (this.view) {
			this.view.description = this.model || undefined;
		}
	}

	private async sendStatusAndModels(): Promise<void> {
		const status = await this.provider.status();
		this.post({ type: 'status', providerName: this.provider.displayName, ...status });
		if (!status.available) {
			return;
		}
		try {
			this.installed = await this.provider.listModels();
			const faces = facesOf(this.installed);
			this.model = defaultModel(faces, this.model) ?? '';
			void this.context.globalState.update(CHOSEN_MODEL, this.model);
			this.describeView();
			this.post({ type: 'models', models: faces, current: this.model, popular: this.popular() });
		} catch (error) {
			// One failed call is not news that every model has been uninstalled. Saying so would
			// empty the picker and leave the composer unable to send anything.
			this.post({ type: 'modelsFailed', error: error instanceof Error ? error.message : String(error) });
		}
	}

	/** What would go with the next message, named before it is sent rather than after. */
	private sendIconFont(): void {
		const font = this.icons.fontUri;
		this.post({ type: 'iconFont', uri: font && this.view ? String(this.view.webview.asWebviewUri(font)) : undefined });
	}

	private async sendAttachments(): Promise<void> {
		this.post({ type: 'attachments', parts: await previewContext() });
	}

	private async pullModel(model: string): Promise<void> {
		await this.installer.install(model);
	}

	private watchInstalls(): vscode.Disposable[] {
		return [
			this.installer.onProgress(progress => {
				this.pulling = progress.model;
				this.post({ type: 'pullProgress', ...progress });
			}),
			this.installer.onSettled(async settled => {
				this.pulling = undefined;
				this.post({ type: 'pullDone', ...settled });
				await this.sendStatusAndModels();
			}),
		];
	}

	chooseModel(model: string): void {
		this.model = model;
		void this.context.globalState.update(CHOSEN_MODEL, model);
		this.describeView();
		this.post({ type: 'picked', model });
	}

	get chosenModel(): string {
		return this.model;
	}

	/**
	 * Sends whatever of the reply has not been drawn yet, and only that. `answer.text` is kept in
	 * step with `stream.blocks` here so that a panel rebuilt mid-reply is restored from exactly the
	 * text those blocks were made from - otherwise the next delta would splice into a drawing that
	 * had never seen the blocks it is counted against, and the answer would silently come apart.
	 */
	private flush(): Reasoning {
		if (!this.stream) {
			return { thinking: '', answer: '', open: false };
		}
		const split = splitReasoning(this.stream.raw);
		this.stream.reply = split.answer;
		const answer = this.turns[this.turns.length - 1];
		if (answer?.role === 'assistant') {
			answer.text = split.answer;
		}
		const next = blocksFrom(split.answer);
		const delta = deltaFrom(this.stream.blocks, next);
		this.stream.blocks = next;
		if (delta) {
			this.post({ type: 'delta', ...delta });
		}
		this.sendSteps(this.turns.length - 1, this.stepsFor(split));
		return split;
	}

	private stepsFor(split: Reasoning, ended?: { ms: number; error?: string; cancelled?: boolean }): Step[] {
		const stream = this.stream;
		const steps: Step[] = [];
		if (stream?.context) {
			steps.push(stream.context);
		}
		const thinking = [split.thinking, stream?.thought ?? ''].filter(Boolean).join('\n\n');
		const wrote = split.answer.trim().length > 0;
		steps.push(...thoughtSteps(thinking, !ended && !wrote));
		// After the thinking and before the ending, which is the order they happened in: the model
		// works something out, reaches for a tool, reads what came back, and eventually answers.
		steps.push(...(stream?.tools ?? []).map(one => ({ kind: 'tool' as const, ...one })));
		if (ended) {
			if (ended.error) {
				steps.push(answerStep('failed', ended.ms, ended.error));
			} else if (ended.cancelled) {
				steps.push(stoppedStep(ended.ms));
			} else if (wrote) {
				steps.push(answerStep('done', ended.ms));
			}
		} else if (wrote || !thinking) {
			steps.push(answerStep('running'));
		}
		return steps;
	}

	private sendSteps(index: number, steps: readonly Step[]): void {
		const turn = this.turns[index];
		if (!turn || turn.role !== 'assistant') {
			return;
		}
		// Turning the trail off turns off the reasoning, not the record. What the agent read, wrote
		// and ran is not commentary on an answer - it is what happened to somebody's files, and it
		// is the only place they can see it without going through the git history afterwards.
		const shown = this.showsReasoning() ? steps : steps.filter(one => one.kind === 'tool');
		if (!this.showsReasoning() && shown.length === 0) {
			return;
		}
		const delta = stepsDelta(turn.steps ?? [], shown);
		turn.steps = shown;
		if (delta) {
			this.post({ type: 'steps', index, ...delta });
		}
	}

	private showsReasoning(): boolean {
		return vscode.workspace.getConfiguration('nexusAi').get<boolean>('reasoning.show', true);
	}

	private async chat(model: string, text: string, attachments: readonly string[], named: readonly string[] = []): Promise<void> {
		this.chatAbort?.abort();
		this.stopStream();
		this.chatAbort = new AbortController();
		const run = ++this.run;

		// The exchange is drawn before the context is gathered, not after. Gathering asks two other
		// extensions and is allowed up to a second and a half; a panel that drew nothing until it
		// finished would look, for that second and a half, like it had swallowed the question.
		// It is created here rather than optimistically in the panel so there is one author of what
		// the conversation is: two transcripts agree until the first retry, and then disagree in a
		// way nobody can see.
		const question: Turn = { role: 'user', text, asked: attachments, named };
		this.turns.push(question);
		this.turns.push({ role: 'assistant', text: '', model });
		this.nameView();
		this.post({ type: 'begin', text, model });
		const askedAt = Date.now();
		this.stream = { raw: '', reply: '', thought: '', blocks: [], tools: [], askedAt };
		const answerIndex = this.turns.length - 1;
		this.sendSteps(answerIndex, [readingStep()]);

		const budget = vscode.workspace.getConfiguration('nexusAi').get<number>('context.maxChars', 12000);
		// Always asked, even with every chip dropped and nothing open: the question itself may name
		// the file it is about, and that is not something the editor offered - it is something the
		// reader wrote.
		const context = await gatherContext(budget, attachments, text, named);
		// In that moment the reader may have asked something else or started a new chat, and this
		// question is no longer the question.
		if (run !== this.run || !this.stream) {
			return;
		}
		// Said out loud rather than left to be guessed at: an assistant that quietly reads more than
		// you offered it is one you stop trusting.
		question.attached = context?.included ?? [];
		question.left = context?.dropped ?? [];
		this.post({ type: 'attached', included: question.attached, dropped: question.left });
		this.stream.context = gatherStep({
			included: question.attached,
			dropped: question.left,
			searched: context?.searched ?? 0,
		}, Date.now() - askedAt);
		this.sendSteps(answerIndex, this.stepsFor(splitReasoning(this.stream.raw)));

		const working = modeOf(this.mode).tools === true;
		const messages: ChatMessage[] = [
			{ role: 'system', content: promptFor(this.mode, working ? await this.surroundings() : undefined, toolProtocol()) },
			...this.history,
		];
		const asked = context ? `${context.text}\n\n${text}` : text;
		messages.push({ role: 'user', content: asked });
		this.history.push({ role: 'user', content: asked });
		this.stream.timer = setInterval(() => this.flush(), STREAM_INTERVAL_MS);

		let stats: CompletionStats = {};
		let failure: string | undefined;
		let cancelled = false;
		let changed: readonly string[] = [];
		if (working && isAgentItself(model)) {
			// Said here rather than left to the model, because what comes back otherwise is the
			// vendor's own agent politely explaining that it does not recognise this conversation -
			// which reads as a bug in the panel.
			failure = vscode.l10n.t('{0} answers through a coding agent of its own, which has its own tools and its own idea of what it is working on, so it cannot drive Agent mode. Use it in Chat, Edit, Auto or Plan, or pick a model that answers directly — anything local, or a service connected with an API key.', model);
		} else if (working) {
			// The loop writes the whole visible answer each time rather than appending a token,
			// because what is visible is the prose with the tool calls taken out - and a call is
			// only recognised once it is whole, so the tail of the text can shorten as well as grow.
			const outcome = await this.agent.run(model, messages, {
				maxSteps: vscode.workspace.getConfiguration('nexusAi').get<number>('agent.maxSteps', 25),
				contextWindow: this.windowFor(model),
				replyTokens: MOST_REPLY_TOKENS,
			}, {
				onText: whole => {
					if (this.stream) {
						this.stream.raw = whole;
					}
				},
				onThought: thought => {
					if (this.stream) {
						this.stream.thought += thought;
					}
				},
				onSteps: steps => {
					if (this.stream) {
						this.stream.tools = steps.map(one => ({ ...one }));
						this.flush();
					}
				},
			}, this.chatAbort.signal);
			if (run !== this.run) {
				return;
			}
			stats = outcome.stats;
			failure = outcome.error;
			cancelled = outcome.stopped;
			if (this.stream) {
				this.stream.raw = outcome.text;
			}
			// What the next question is told about this one. The tool transcript is deliberately
			// not kept: it is enormous, and everything in it that still matters is either in the
			// answer or in the files themselves, which the agent can read again for the price of
			// one step. What must not be lost is which files it changed - a follow-up asking to
			// undo something has to know what there is to undo. It is appended to the answer rather
			// than pushed as a message of its own, so the transcript stays one turn per turn.
			changed = outcome.wrote;
		} else {
			try {
				stats = await this.provider.chat(model, messages, token => {
					if (this.stream) {
						this.stream.raw += token;
					}
				}, this.chatAbort.signal, {
					contextWindow: this.windowFor(model),
					maxTokens: MOST_REPLY_TOKENS,
					onThought: thought => {
						if (this.stream) {
							this.stream.thought += thought;
						}
					},
				});
			} catch (error) {
				cancelled = this.chatAbort.signal.aborted;
				failure = cancelled ? undefined : (error instanceof Error ? error.message : String(error));
			}
		}

		const settledSplit = splitReasoning(this.stream?.raw ?? '', true);
		const reply = settledSplit.answer;
		// Somebody has since started a new chat or asked something else. This answer is nobody's
		// any more: writing it anywhere now would put it under the wrong question.
		if (run !== this.run) {
			return;
		}
		this.flush();
		// A reply that was cut off inside a fence leaves it open forever, and an open fence is the
		// one block deliberately left uncoloured while it grows. Nothing is growing now.
		const settled = blocksFrom(reply, { final: true });
		const last = settled.length - 1;
		if (last >= 0 && settled[last].kind === 'code' && !(settled[last] as { closed: boolean }).closed) {
			this.post({ type: 'delta', kind: 'replace', from: last, blocks: [settled[last]] });
		}
		this.sendSteps(answerIndex, this.stepsFor(settledSplit, { ms: Date.now() - askedAt, error: failure, cancelled }));
		this.stopStream();

		const noted = changed.length ? `${reply}\n\n(Files I changed while answering: ${changed.join(', ')}.)` : reply;
		if (noted.length > 0) {
			this.history.push({ role: 'assistant', content: noted });
		}
		const answer = this.turns[this.turns.length - 1];
		if (answer?.role === 'assistant') {
			answer.text = reply;
			answer.stats = stats;
			answer.error = failure;
			answer.stopped = cancelled;
		}
		this.post({ type: 'done', text: reply, stats, error: failure, cancelled });
		await this.settleEdits(this.turns.length - 1);
		this.remember();
		this.sendHistory();
	}

	/**
	 * Asks the same question again. Everything from that answer onwards is dropped on both sides -
	 * the drawing, the transcript and what the model is told - because an answer the reader has
	 * rejected must not still be in the conversation the next one is built on.
	 */
	private async retry(index: number): Promise<void> {
		const answer = this.turns[index];
		const question = this.turns[index - 1];
		if (!answer || answer.role !== 'assistant' || question?.role !== 'user') {
			return;
		}
		this.chatAbort?.abort();
		this.run++;
		this.turns = this.turns.slice(0, index - 1);
		this.post({ type: 'restore', turns: this.drawable(), working: false });
		await this.chat(answer.model ?? this.model, question.text, question.asked ?? [], question.named ?? []);
	}

	/**
	 * Puts a block of code where the cursor is, which is the thing you wanted it for. A block that
	 * does not end in a newline is given one when there is something after the cursor on that line,
	 * because a snippet welded onto the front of the next statement is not what anyone asked for.
	 */
	private async insert(text: string): Promise<void> {
		// The file the reader was last in, not whichever happens to be leftmost: clicking a button
		// in the panel takes the focus, so by the time this runs there is no active editor at all.
		const editor = vscode.window.activeTextEditor
			?? (this.lastEditor && !this.lastEditor.document.isClosed ? this.lastEditor : undefined)
			?? vscode.window.visibleTextEditors.find(one => one.viewColumn !== undefined);
		if (!editor) {
			void vscode.window.showInformationMessage(vscode.l10n.t('Open a file to insert into.'));
			return;
		}
		const at = editor.selection.end;
		const rest = editor.document.lineAt(at.line).text.slice(at.character);
		const body = text.endsWith('\n') || rest.trim() === '' ? text : `${text}\n`;
		await editor.edit(builder => builder.replace(editor.selection, body));
		await vscode.window.showTextDocument(editor.document, { viewColumn: editor.viewColumn, preserveFocus: false });
	}

	private html(webview: vscode.Webview): string {
		const media = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', name));
		const nonce = generateNonce();
		const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource}; style-src ${webview.cspSource}; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';">`;

		// The markup is a file rather than a string here so the design harness can render exactly
		// what ships. A preview that has drifted from the panel is worse than no preview.
		const template = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'panel.html');
		const bytes = require('fs').readFileSync(template.fsPath, 'utf8') as string;
		return bytes
			.replace(/\{\{style\}\}/g, String(media('main.css')))
			.replace(/\{\{script\}\}/g, String(media('main.js')))
			.replace(/\{\{logos\}\}/g, String(media('logos.js')))
			.replace(/\{\{mark\}\}/g, String(media('nexus-mark.png')))
			.replace(/\{\{nonce\}\}/g, nonce)
			.replace(/\{\{csp\}\}/g, csp);
	}
}

/** Enough to tell one conversation from another within a workspace. */
function newId(): string {
	return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** A per-panel nonce. Not a secret: it only has to differ from anything else the page might load. */
function generateNonce(): string {
	const characters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
	let nonce = '';
	for (let index = 0; index < 32; index++) {
		nonce += characters.charAt(Math.floor(Math.random() * characters.length));
	}
	return nonce;
}
