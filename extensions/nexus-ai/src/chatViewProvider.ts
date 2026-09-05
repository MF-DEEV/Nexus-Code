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
import { CheckpointStore } from './checkpointStore';
import { ChangesReview } from './changesReview';
import { RestoreService, RestoreReport } from './restoreService';
import { ChangesState, PendingChanges, SessionChanges, TurnChanges, UndoFile, UndoPreview, baseName, countLabel, describeChanges, describePending, describeSession, describeUndo, parentOf } from './pure/changes';
import { CurrentFile, OMISSIONS, TurnSummary, planRestore, stillChanged, summarise } from './pure/checkpoints';
import { SessionState, SessionTurn, SessionWindow } from './sessionWindow';
import { InlineReview } from './inlineReview';
import { ProjectRules, Read } from './projectRules';
import { DEFAULT_RULE_CHARS } from './pure/projectRules';
import { ModelInstaller } from './modelInstaller';
import { EditBlock, sizeOf } from './pure/edits';
import { nearestRegion, retryPrompt } from './pure/retry';
import { Block, blocksFrom, deltaFrom } from './pure/markdown';
import { answerStep, EditOutcome, editStep, gatherStep, readingStep, Reasoning, retryStep, rulesStep, splitReasoning, Step, stepsDelta, stoppedStep, thoughtSteps, untrustedStep } from './pure/reasoning';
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
	/**
	 * What a checkpoint is filed under. An index is not an identity here: a retry slices the array,
	 * a remembered conversation is cut to its last forty turns, and a reload rebuilds it from disk -
	 * so a checkpoint named by position would, after any of those, name a different question.
	 */
	id?: string;
	/** For an answer: the id of the question it answers, so both halves name the same checkpoint. */
	of?: string;
	/** Set once the files this answer changed have been put back. The transcript is kept either way. */
	reverted?: boolean;
	/** What this answer did to the workspace, in the words the row draws. */
	changes?: TurnChanges;
	/** For a question: whether there is a way back to before it was asked. */
	checkpoint?: { restorable: boolean; because?: string };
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
	| { type: 'acceptAll' }
	| { type: 'rejectAll' }
	| { type: 'openPending'; path: string }
	| { type: 'undoPreview'; index: number }
	| { type: 'undoDiff'; index: number }
	| { type: 'restoreCheckpoint'; index: number }
	| { type: 'openSessionWindow' }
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
		/** The project's own instructions, where there are any. Read once, before the question goes out. */
		rules?: Step;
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
	private readonly edits: EditService;
	/**
	 * Proposals shown in the file itself. It reports back here when one is applied or discarded
	 * from the editor, so the card in the panel says the same thing as the lens in the file.
	 */
	readonly inlineReview: InlineReview;
	/** Putting a whole turn back, which is the one thing a card cannot do. */
	private readonly restores: RestoreService;
	/** Showing what a turn did, in the editor's own multi-file diff. */
	readonly review: ChangesReview;
	/** The whole conversation, listed in a window over the workbench. */
	readonly session: SessionWindow;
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
	/** What this project says about how it is built, tested and written. Read again for every question. */
	private readonly rules = new ProjectRules();
	private readonly tools: ToolRunner;
	private readonly agent: AgentSession;

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly provider: ModelProvider,
		private readonly installer: ModelInstaller,
		private readonly popular: () => readonly { model: string; family: string; size?: string }[],
		private readonly checkpoints: CheckpointStore,
	) {
		this.model = context.globalState.get<string>(CHOSEN_MODEL, '');
		this.mode = modeOf(context.workspaceState.get<string>(MODE)).id;
		// Before the tool runner, which writes through the same EditService and so has to be handed
		// the one that keeps copies.
		this.edits = new EditService(checkpoints);
		this.inlineReview = new InlineReview((message, block, applied) => this.markEdit(message, block, applied
			? { state: 'applied', because: '' }
			: { state: 'discarded', because: '' }), checkpoints);
		this.restores = new RestoreService(checkpoints, this.edits, this.inlineReview);
		this.review = new ChangesReview(checkpoints);
		this.session = new SessionWindow(this);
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
			// The answer being written now. An agent works for minutes and writes many times; every
			// one of those writes belongs to the question that started it, which is what makes the
			// whole run reviewable and undoable as one thing.
			() => this.turns[this.turns.length - 1]?.of,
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
		void this.checkpoints.flush();
		this.history = [];
		this.turns = [];
		this.live = { files: [], added: 0, removed: 0 };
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
		// A conversation saved before turns had ids has no checkpoints either, so an id costs
		// nothing here and lets everything downstream assume there is one.
		this.turns.forEach((turn, at) => {
			if (turn.role === 'user') {
				turn.id ??= newId();
			} else {
				turn.of ??= this.turns[at - 1]?.id;
			}
		});
		this.history = this.turns
			.filter(turn => turn.role === 'user' || turn.text.length > 0)
			.map(turn => ({ role: turn.role, content: turn.text }));
		this.nameView();
		void this.refreshChanges().then(() => {
			this.post({ type: 'restore', turns: this.drawable(), pending: this.pending() ?? null, working: false });
		});
		this.sendHistory();
	}

	private forget(id: string): void {
		void this.context.workspaceState.update(CONVERSATIONS, forget(this.conversations(), id));
		// The copies go with it. A conversation nobody can read is not one anybody can go back in.
		this.checkpoints.drop(id);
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
				// The world moved while the panel was hidden. Whether an answer can still be put
				// back is the one thing that must never be served from what was true last time.
				await this.refreshChanges();
				this.post({
					type: 'restore',
					turns: this.drawable(),
					pending: this.pending() ?? null,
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
			case 'undoDiff': {
				const asked = this.turns[message.index];
				if (asked?.role === 'user' && asked.id) {
					await this.showReview(asked.id);
				}
				return;
			}
			case 'restoreCheckpoint':
				await this.restoreCheckpoint(message.index);
				return;
			case 'acceptAll':
				await this.answerAll(true);
				return;
			case 'rejectAll':
				await this.answerAll(false);
				return;
			case 'openPending':
				await this.openPending(message.path);
				return;
			case 'undoPreview':
				this.post({ type: 'undoPreview', index: message.index, preview: await this.undoPreview(message.index) });
				return;
			case 'openSessionWindow':
				await this.openSessionWindow();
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
				const outcome = await this.edits.apply(one.edit, turn.of);
				settled[one.at] = { state: outcome.state, because: outcome.because, loose: outcome.loose };
				continue;
			}
			// Held rather than proposed: in a mode that applies by itself, this one did not, and the
			// card has to say which of the two it is or the mode means nothing.
			// Shown where it would land, because a card says what a model wants to do and the file
			// says what that looks like between the lines already there. Only the card's word is
			// changed if that fails: an edit nobody can see in place is still an edit.
			const uri = this.edits.uriOf(one.edit.path);
			const inFile = uri ? await this.inlineReview.show(uri, one.edit, index, one.at, turn.of) : false;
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
			// Deliberately without the project's own instructions: this is not a question about the
			// project, it is one block of text to copy accurately out of another, and a page of
			// standing conventions is only something else for a small model to weigh.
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
		const outcome = await this.edits.apply(found.edit, turn.of);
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
		void this.sendChanges(index);
		this.remember();
	}

	// --- what a turn did to the files, and the ways back ------------------------------------------

	/**
	 * What this conversation has left changed, as of the last time anything was worked out.
	 *
	 * Not what it touched. Put everything back and there is nothing to review and nothing to undo,
	 * so the strip, the status bar and the marks in the tree all have to go - a strip that goes on
	 * offering Undo after everything has been undone is one that lies about the state of the files.
	 */
	private live: TurnSummary = { files: [], added: 0, removed: 0 };

	/** Worked out against the files as they are now, which is the only way to know. */
	private async refreshSession(): Promise<void> {
		const chain = this.checkpoints.chainAll(this.conversation);
		const now = await Promise.all(chain.map(async file => {
			const uri = this.edits.uriOf(file.path);
			return {
				path: file.path,
				hash: uri ? await this.checkpoints.hashOf(uri) : undefined,
				kept: file.created ? true : file.before !== undefined && this.checkpoints.has(file.before),
			};
		}));
		this.live = summarise(stillChanged(chain, now));
	}

	/** Everything this conversation changed, side by side. From the palette, the strip, the status bar. */
	async reviewEverything(): Promise<void> {
		await this.showReview();
	}

	/** Every change still waiting, accepted. The bar's own button, from the palette. */
	async acceptEverything(): Promise<void> {
		await this.answerAll(true);
	}

	/** Every change still waiting, rejected. */
	async rejectEverything(): Promise<void> {
		await this.answerAll(false);
	}

	/** Everything this conversation did, put back. */
	async undoEverything(): Promise<void> {
		await this.undoSession();
	}

	// There is deliberately no way to answer for one file from inside the review.
	//
	// A change is answered in one place - the card in the panel, Apply or Discard - and a whole
	// answer in one other - the row under it, Review or Undo. A tick over a file in the diff was
	// tried and taken back out: a second place to say yes means two places that can disagree, and
	// the one thing it did that the card does not - taking that file out of the checkpoints - is
	// how somebody's way back quietly disappeared. The review is for looking; the editor's own
	// Revert Block still works there for one hunk at a time, which is the editor's, not ours.

	/** The window that lists the whole conversation. Drawn in the workbench; owned from here. */
	async openSessionWindow(): Promise<void> {
		await this.session.open();
	}

	/** Everything the window lists, worked out fresh: it opens on what is true now. */
	async sessionState(): Promise<SessionState> {
		await this.refreshChanges();
		const summary = this.sessionChanges();
		const turns: SessionTurn[] = [];
		for (const [index, turn] of this.turns.entries()) {
			if (turn.role !== 'assistant' || !turn.of || !turn.changes) {
				continue;
			}
			const known = this.checkpoints.list(this.conversation).find(one => one.turn === turn.of);
			const chain = this.checkpoints.chainOf(this.conversation, turn.of);
			turns.push({
				turn: turn.of,
				title: this.turns[index - 1]?.role === 'user' ? titleOf(this.turns[index - 1].text) : known?.title ?? '',
				takenAt: known?.takenAt ?? 0,
				state: turn.changes.state,
				said: turn.changes.said,
				added: turn.changes.added,
				removed: turn.changes.removed,
				why: turn.changes.why,
				files: chain.map(file => ({
					path: file.path,
					added: file.added,
					removed: file.removed,
					...(file.created ? { created: true } : {}),
					...(file.omitted ? { omitted: OMISSIONS[file.omitted] } : {}),
				})),
				canReview: turn.changes.review.length > 0,
				canUndo: turn.changes.undo.length > 0,
				canRedo: turn.changes.redo.length > 0,
			});
		}
		return {
			title: vscode.l10n.t('Changes in This Conversation'),
			said: summary?.said ?? '',
			added: summary?.added ?? '',
			removed: summary?.removed ?? '',
			turns,
			canReview: !!summary,
			canUndo: turns.some(one => one.canUndo),
			...(turns.length === 0
				? {
					empty: this.checkpoints.keeping
						? vscode.l10n.t('Nothing has been changed in this conversation.')
						: vscode.l10n.t('Checkpoints are off, or there is no folder open, so nothing is being kept.')
				}
				: {}),
		};
	}

	/** The window names a turn, not a position: it outlives any retry that renumbers the transcript. */
	private indexOfTurn(turn: string): number {
		return this.turns.findIndex(one => one.role === 'assistant' && one.of === turn);
	}

	async reviewTurnById(turn: string): Promise<void> {
		await this.showReview(turn);
	}

	async undoTurnById(turn: string): Promise<void> {
		const at = this.indexOfTurn(turn);
		await this.goBack(at < 0 ? 0 : at, turn);
	}

	async redoTurnById(turn: string): Promise<void> {
		const at = this.indexOfTurn(turn);
		if (at >= 0) {
			await this.redoTurn(at);
		}
	}

	/** The answer furthest down that still has something to put back. */
	private lastChanged(): number {
		for (let at = this.turns.length - 1; at >= 0; at--) {
			const turn = this.turns[at];
			if (turn.role === 'assistant' && turn.of && !turn.reverted && this.checkpoints.knows(turn.of)) {
				return at;
			}
		}
		return -1;
	}

	/**
	 * What an answer did to the workspace, as the row under it reads.
	 *
	 * The state is worked out against the files as they are now rather than remembered, because the
	 * world moves while the panel is hidden: a file typed in by hand turns an answer that could be
	 * put back into one that can only be put back in part, and saying otherwise would be a button
	 * that lies about what it is going to do.
	 */
	private async changesFor(turn: Turn): Promise<TurnChanges | undefined> {
		if (turn.role !== 'assistant' || !turn.of || !this.checkpoints.knows(turn.of)) {
			return undefined;
		}
		const chain = this.checkpoints.chainOf(this.conversation, turn.of);
		const summary = summarise(chain);
		if (summary.files.length === 0) {
			return undefined;
		}
		if (turn.reverted) {
			return describeChanges(summary, 'undone', [], !!this.forwardFrom(turn.of));
		}

		const now = await Promise.all(chain.map(async file => {
			const uri = this.edits.uriOf(file.path);
			return {
				path: file.path,
				hash: uri ? await this.checkpoints.hashOf(uri) : undefined,
				kept: file.created ? true : file.before !== undefined && this.checkpoints.has(file.before),
			};
		}));
		const verdicts = planRestore(chain, now);
		const held = verdicts.filter(one => one.kind === 'leave' && (one.state === 'held' || one.state === 'failed')).map(one => one.path);
		const doable = verdicts.some(one => one.kind !== 'leave');
		const state: ChangesState = !doable ? 'stale' : held.length > 0 ? 'partial' : 'open';
		// Undo only on the last answer that changed anything. Anywhere earlier it would have to put
		// back everything after it as well, and that operation has its own name and its own
		// question: the checkpoint on the message.
		return describeChanges(summary, state, held, false, this.turns[this.lastChanged()] === turn);
	}

	/** Whether there is a way back to before a question was asked. */
	private checkpointFor(turn: Turn): Turn['checkpoint'] {
		if (turn.role !== 'user' || !turn.id || !this.checkpoints.knows(turn.id)) {
			return undefined;
		}
		return { restorable: this.checkpoints.chainTo(this.conversation, turn.id).length > 0 };
	}

	/** Every row worked out again, for a panel that has just been built or has just come back. */
	private async refreshChanges(): Promise<void> {
		await this.refreshSession();
		for (const turn of this.turns) {
			if (turn.role === 'assistant') {
				turn.changes = await this.changesFor(turn);
			} else {
				turn.checkpoint = this.checkpointFor(turn);
			}
		}
	}

	private async sendChanges(index: number): Promise<void> {
		const turn = this.turns[index];
		if (!turn || turn.role !== 'assistant') {
			return;
		}
		await this.refreshSession();
		turn.changes = await this.changesFor(turn);
		this.post({ type: 'changes', index, changes: turn.changes ?? null });
		const question = this.turns[index - 1];
		if (question?.role === 'user') {
			question.checkpoint = this.checkpointFor(question);
			this.post({ type: 'checkpoint', index: index - 1, checkpoint: question.checkpoint ?? null });
		}
		this.sendSessionChanges();
	}

	private sendSessionChanges(): void {
		this.post({ type: 'pending', pending: this.pending() ?? null });
	}

	/**
	 * What is still waiting to be answered, for the bar above the composer.
	 *
	 * A queue, not a history. Every change a model proposed that nobody has yet accepted or
	 * rejected is in here, and nothing else is - so the moment the last one is answered the bar goes
	 * on its own, with nothing to dismiss. That is the whole point of it: a bar that goes on listing
	 * files after every change in them has been accepted is a bar you dismiss, and a thing you
	 * dismiss is a thing you stop reading.
	 *
	 * What the conversation has already done to the files is a different question with a different
	 * answer, and it is asked on the message that asked for it.
	 */
	private pending(): PendingChanges | undefined {
		const waiting = [];
		for (const turn of this.turns) {
			if (turn.role !== 'assistant') {
				continue;
			}
			for (const one of editsIn(turn.text)) {
				const state = turn.edits?.[one.at]?.state;
				if (state !== 'proposed' && state !== 'held') {
					continue;
				}
				const size = sizeOf(one.edit);
				waiting.push({
					path: one.edit.path,
					added: size.added,
					removed: size.removed,
					created: one.edit.search.trim().length === 0,
				});
			}
		}
		return describePending(waiting);
	}

	/** Every change still waiting, answered at once. The bar's two buttons, and nothing else. */
	private async answerAll(applied: boolean): Promise<void> {
		for (const [index, turn] of [...this.turns.entries()]) {
			if (turn.role !== 'assistant') {
				continue;
			}
			for (const one of editsIn(turn.text)) {
				const state = turn.edits?.[one.at]?.state;
				if (state !== 'proposed' && state !== 'held') {
					continue;
				}
				// One at a time and in order, because they are not independent: a second edit to a
				// file is placed against what the first one left, and answering them together would
				// place the second against a file that no longer says what it quoted.
				if (applied) {
					await this.settleOne(index, one.at);
				} else {
					await this.dropOne(index, one.at);
				}
			}
		}
	}

	/** A file named in the bar, opened. A list of files that cannot be opened is a label. */
	private async openPending(path: string): Promise<void> {
		const uri = this.edits.uriOf(path);
		if (!uri) {
			return;
		}
		try {
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: false });
		} catch {
			// Gone since the answer named it. Nothing to open, and nothing worth interrupting for.
		}
	}

	private sessionChanges(): SessionChanges | undefined {
		return describeSession(this.live.files, this.live.added, this.live.removed);
	}

	/** Shows what an answer, or the whole conversation, did - side by side, in the editor's own way. */
	private async showReview(turn?: string): Promise<void> {
		const files = await this.restores.review(this.conversation, turn);
		const opened = await this.review.open(
			turn ? vscode.l10n.t('Nexus AI · what this answer changed') : vscode.l10n.t('Nexus AI · what this conversation changed'),
			files);
		if (!opened) {
			void vscode.window.showInformationMessage(vscode.l10n.t('There is nothing to review yet.'));
		}
	}

	/**
	 * The files an answer changed, put back.
	 *
	 * The transcript is left alone. Upstream drops the questions that came after; that throws away
	 * the record of what was tried, which is usually the thing somebody going back wants to read.
	 * The turns are marked instead, so the panel can grey them and still show them.
	 */
	private async goBack(index: number, turn: string, options: { readonly confirm?: string } = {}): Promise<void> {
		if (this.stream) {
			void vscode.window.showInformationMessage(vscode.l10n.t('An answer is still arriving. Stop it first.'));
			return;
		}
		if (options.confirm && !await this.agreed(options.confirm)) {
			return;
		}
		const report = await this.restores.to(this.conversation, turn);
		this.noteRestore(index, report);
	}

	/** The way forward from a turn that has been put back, where one was kept. */
	private forwardFrom(turn: string | undefined): string | undefined {
		return turn === undefined
			? undefined
			: this.checkpoints.list(this.conversation).filter(one => one.undoes === turn).slice(-1)[0]?.turn;
	}

	/** Going forward again. The same operation: a restore has its own checkpoint, and this is it. */
	private async redoTurn(index: number): Promise<void> {
		const turn = this.turns[index];
		const forward = this.forwardFrom(turn?.of);
		if (!forward) {
			void vscode.window.showInformationMessage(vscode.l10n.t('There is no way forward from here any more.'));
			return;
		}
		const report = await this.restores.to(this.conversation, forward);
		this.noteRestore(index, report, false);
	}

	/**
	 * Everything from a question onwards, put back. Asked about first: this also takes back the
	 * answers that came after it, and no undo stack puts those decisions back.
	 */
	private async restoreCheckpoint(index: number): Promise<void> {
		const question = this.turns[index];
		if (question?.role !== 'user' || !question.id) {
			return;
		}
		await this.goBack(index + 1, question.id);
	}

	/**
	 * What putting a question's changes back would do to each file, worked out against the files as
	 * they are now.
	 *
	 * Asked before it happens, and answered with the files themselves rather than a count. "Undo 3
	 * files" is a sentence somebody agrees to without knowing what they agreed to; a list naming
	 * each file and what would happen to it is one they can actually refuse.
	 */
	async undoPreview(index: number): Promise<UndoPreview> {
		const question = this.turns[index];
		if (question?.role !== 'user' || !question.id || !this.checkpoints.knows(question.id)) {
			return describeUndo([]);
		}
		const chain = this.checkpoints.chainTo(this.conversation, question.id);
		const now = await this.stateOf(chain);
		const sized = new Map(chain.map(file => [file.path, file]));
		const files: UndoFile[] = planRestore(chain, now).map(verdict => {
			const file = sized.get(verdict.path);
			const counts = { added: countLabel(file?.added ?? 0, '+'), removed: countLabel(file?.removed ?? 0, '-') };
			const where = { path: verdict.path, name: baseName(verdict.path), where: parentOf(verdict.path) };
			if (verdict.kind === 'remove') {
				return { ...where, action: 'delete' as const, what: 'Delete', added: '', removed: '', canDiff: false, spoken: where.name + ' would be deleted, because this conversation made it.' };
			}
			if (verdict.kind === 'write') {
				return { ...where, action: 'restore' as const, what: 'Restore', ...counts, canDiff: true, spoken: where.name + ' would be put back as it was.' };
			}
			return { ...where, action: 'held' as const, what: verdict.because, ...counts, canDiff: false, spoken: where.name + ' would be left alone: ' + verdict.because };
		});
		return describeUndo(files);
	}

	/** The files as they are right now, which is the only state a restore may be decided against. */
	private async stateOf(chain: readonly { path: string; before?: string; created?: boolean }[]): Promise<CurrentFile[]> {
		return await Promise.all(chain.map(async file => {
			const uri = this.edits.uriOf(file.path);
			return {
				path: file.path,
				hash: uri ? await this.checkpoints.hashOf(uri) : undefined,
				kept: file.created ? true : file.before !== undefined && this.checkpoints.has(file.before),
			};
		}));
	}

	private async undoSession(): Promise<void> {
		if (this.stream) {
			void vscode.window.showInformationMessage(vscode.l10n.t('An answer is still arriving. Stop it first.'));
			return;
		}
		if (!await this.agreed(vscode.l10n.t('Put every file this conversation changed back to how it was?'))) {
			return;
		}
		// From the first turn that kept anything rather than "the whole conversation", because the
		// two are the same set of files and only the first leaves a way forward a row can offer.
		const first = this.checkpoints.list(this.conversation).find(one => !one.undoes);
		const report = first ? await this.restores.to(this.conversation, first.turn) : await this.restores.all(this.conversation);
		for (const turn of this.turns) {
			if (turn.role === 'assistant' && turn.of && this.checkpoints.knows(turn.of)) {
				turn.reverted = true;
			}
		}
		this.tell(report);
		await this.refreshAll();
	}

	/** One question, asked with the host's own dialog. The panel draws no dialogs of its own. */
	private async agreed(question: string): Promise<boolean> {
		const yes = vscode.l10n.t('Put Back');
		return await vscode.window.showWarningMessage(question, { modal: true }, yes) === yes;
	}

	/** What a restore did: on the turns, in the trail, in the panel, and out loud. */
	private noteRestore(index: number, report: RestoreReport, reverted = true): void {
		if (report.refused) {
			void vscode.window.showInformationMessage(report.refused);
			return;
		}
		const from = this.turns.findIndex(one => one.role === 'assistant' && one.of === this.turns[index]?.of);
		for (let at = Math.max(0, from < 0 ? index : from); at < this.turns.length; at++) {
			const turn = this.turns[at];
			if (turn.role === 'assistant' && turn.of && this.checkpoints.knows(turn.of)) {
				turn.reverted = reverted;
			}
		}
		this.tell(report);
		void this.refreshAll();
	}

	/** Said once, in the hidden announcer, because the transcript is not a live region. */
	private tell(report: RestoreReport): void {
		if (report.refused) {
			void vscode.window.showInformationMessage(report.refused);
			return;
		}
		const back = report.files.filter(one => one.state === 'restored' || one.state === 'removed').length;
		const held = report.files.filter(one => one.state === 'held' || one.state === 'failed');
		this.post({
			type: 'restored',
			said: back === 0 && held.length === 0
				? vscode.l10n.t('Nothing had to be put back.')
				: vscode.l10n.t('{0} put back.', back === 1 ? vscode.l10n.t('One file') : vscode.l10n.t('{0} files', back)),
			held: held.map(one => `${one.path} — ${one.because}`),
		});
		if (held.length > 0) {
			void vscode.window.showWarningMessage(
				held.length === 1
					? vscode.l10n.t('{0} was left alone: {1}', held[0].path, held[0].because)
					: vscode.l10n.t('{0} files were left alone because they have changed since.', held.length));
		}
	}

	/** Every row and the strip, worked out again and sent. */
	private async refreshAll(): Promise<void> {
		await this.refreshChanges();
		this.turns.forEach((turn, index) => {
			if (turn.role === 'assistant') {
				this.post({ type: 'changes', index, changes: turn.changes ?? null });
			} else {
				this.post({ type: 'checkpoint', index, checkpoint: turn.checkpoint ?? null });
			}
		});
		this.sendSessionChanges();
		void this.session.push();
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
	 *
	 * It also carries what the project says about itself, which every mode gets - hence the flag:
	 * this is asked for in Chat as well, where the listing would be a page of paths nobody can act on.
	 */
	private async surroundings(listing: boolean, rules: string): Promise<Surroundings | undefined> {
		const root = vscode.workspace.workspaceFolders?.[0];
		if (!root) {
			return undefined;
		}
		// The listing is Agent mode's alone: it is what stops the first tool call opening a file out
		// of a worked example, and in a mode with no tools it is a page of paths nobody can act on.
		// The project's own instructions are in every mode, which is the whole point of them.
		const found = listing ? await this.tools.listing('', 2, 200) : [];
		return {
			shell: shellName(),
			root: root.name,
			listing: found.length ? found.join('\n') : undefined,
			rules: rules || undefined,
		};
	}

	/**
	 * What this project says about itself, for the question about to go out.
	 *
	 * Turned off, or given no room, nothing is read at all: this is a file in the workspace reaching
	 * the model on every question, and a reader who does not want that must be able to say so.
	 */
	private async projectRules(): Promise<Read> {
		const settings = vscode.workspace.getConfiguration('nexusAi');
		if (!settings.get<boolean>('projectRules.enabled', true)) {
			return { prompt: '', files: [], dropped: [] };
		}

		// The file the reader was last in, not whichever is leftmost: asking a question takes the
		// focus out of the editor, so by the time this runs there is often no active editor at all.
		// It decides which nested files count as near, and nothing else - the root of the workspace
		// is read whether or not anything is open.
		const editor = vscode.window.activeTextEditor
			?? (this.lastEditor && !this.lastEditor.document.isClosed ? this.lastEditor : undefined);
		// Nothing is read out of a workspace the reader has not trusted. Everywhere else here an
		// untrusted workspace is one whose *code* is not run; this would be the first thing to take
		// text out of one and put it in the system prompt, above the reader's own question and
		// beside the rules about what may be run - and Restricted Mode exists to say that opening a
		// repository to look at it is not agreeing to what is written in it. The file is still named
		// on the trail, so the panel is not quiet about a decision it made on the reader's behalf.
		return this.rules.read(
			editor?.document.uri,
			settings.get<number>('projectRules.maxChars', DEFAULT_RULE_CHARS),
			vscode.workspace.isTrusted);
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
		if (stream?.rules) {
			steps.push(stream.rules);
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
		const question: Turn = { role: 'user', text, asked: attachments, named, id: newId() };
		this.turns.push(question);
		this.turns.push({ role: 'assistant', text: '', model, of: question.id });
		// Opened here and never closed: a change held for review may be applied ten minutes and two
		// questions later, and it still belongs to the turn that proposed it. Nothing is written
		// down until a file is actually touched.
		this.checkpoints.begin(this.conversation, question.id!, titleOf(text));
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
		// Read here rather than where the system prompt is built, so a file that is being followed is
		// named on the trail beside everything else that was read for this question.
		const rules = await this.projectRules();
		if (run !== this.run || !this.stream) {
			return;
		}
		this.stream.rules = rules.blocked ? untrustedStep(rules.dropped) : rulesStep(rules.files, rules.dropped);
		this.stream.context = gatherStep({
			included: question.attached,
			dropped: question.left,
			searched: context?.searched ?? 0,
		}, Date.now() - askedAt);
		this.sendSteps(answerIndex, this.stepsFor(splitReasoning(this.stream.raw)));

		const working = modeOf(this.mode).tools === true;
		const messages: ChatMessage[] = [
			{ role: 'system', content: promptFor(this.mode, await this.surroundings(working, rules.prompt), toolProtocol()) },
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
		// Always, not only where the answer proposed edits: an agent writes through its tools and
		// proposes nothing, so a row drawn only from settled edit blocks would leave the run that
		// changed the most files as the one with no way back on screen.
		await this.sendChanges(this.turns.length - 1);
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
		// The checkpoint stays. Retrying puts no file back, so the changes that answer made are
		// still there, and going back to before it was asked is exactly what somebody retrying may
		// want next. The ledger keeps its own title and time, so an entry whose turn has left the
		// transcript is still an entry a person recognises.
		this.turns = this.turns.slice(0, index - 1);
		await this.refreshSession();
		this.post({ type: 'restore', turns: this.drawable(), pending: this.pending() ?? null, working: false });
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
