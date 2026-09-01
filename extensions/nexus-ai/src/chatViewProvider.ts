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
import { answerStep, EditOutcome, editStep, gatherStep, readingStep, Reasoning, retryStep, splitReasoning, Step, stepsDelta, stoppedStep, thoughtSteps, toolStep } from './pure/reasoning';
import { DEFAULT_MODE, ModeId, modeOf, MODES, promptFor } from './pure/modes';
import { defaultModel, facesOf } from './pure/models';
import { ChatMessage, CompletionStats, ModelInfo, ModelProvider, ToolCall } from './providers/modelProvider';
import { historyFrom, ToolTurn } from './pure/toolTurns';
import { rescueToolCalls, toolProtocol } from './pure/toolProtocol';
import { Decision, Offer, RuntimeSettings, settingsOf, ToolRuntime } from './toolRuntime';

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
	/**
	 * For an answer that used tools: what was called, in the order it happened. Kept on the turn
	 * for the same reason `edits` is - the view is destroyed the moment the sidebar hides it, and a
	 * card rebuilt without its decision would offer to run something that already ran.
	 */
	calls?: ToolTurn[];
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

/** What a turn may hand the model, and whether the backend has a field for it. */
interface Offered {
	readonly settings: RuntimeSettings;
	/** True where the backend takes a real tools array; false means the prompted floor. */
	readonly native: boolean;
	/** Undefined where nothing is connected, or the mode forbids it. */
	readonly offer: Offer | undefined;
}

interface Ended {
	readonly stats: CompletionStats;
	readonly failure?: string;
	readonly cancelled: boolean;
}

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
	| { type: 'toolDecision'; call: string; decision: Decision }
	| { type: 'mcp' }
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
	 * Calls waiting on the reader, by call id.
	 *
	 * A view destroyed while one is waiting does not reject it - the loop keeps waiting, and the
	 * card is redrawn from `turn.calls` when the panel comes back. A timeout that silently denied
	 * would be a feature that sometimes does not work.
	 */
	private readonly awaiting = new Map<string, (decision: Decision) => void>();

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly provider: ModelProvider,
		private readonly installer: ModelInstaller,
		private readonly popular: () => readonly { model: string; family: string; size?: string }[],
		private readonly tools?: ToolRuntime,
	) {
		this.model = context.globalState.get<string>(CHOSEN_MODEL, '');
		this.mode = modeOf(context.workspaceState.get<string>(MODE)).id;
	}

	/** What the panel may do with an answer, for anything that has to say the same thing. */
	get currentMode(): ModeId {
		return this.mode;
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
		this.settleAwaiting();
		this.run++;
		this.stopStream();
		this.remember();
		this.conversation = found.id;
		this.turns = found.turns.map(turn => ({ ...turn }));
		// Through `historyFrom`, not by mapping: a conversation reopened in the middle of a tool call
		// holds an assistant turn that declared one and never got its answer, and replaying that as
		// it stands is a flat 400 from Anthropic and a silent hole everywhere else.
		this.history = historyFrom(this.turns.filter(turn => turn.role === 'user' || turn.text.length > 0 || (turn.calls?.length ?? 0) > 0));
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

	/** The chip, when what is connected changes under it - a server started, or its tools re-read. */
	refreshTools(): void {
		this.sendToolsSoon();
	}

	/** After whatever changed has been written down. Never awaited by a click handler. */
	private sendToolsSoon(): void {
		setTimeout(() => void this.sendTools(), 0);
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

	/**
	 * Answers every card still waiting on the reader with a no.
	 *
	 * Called wherever the answer they belong to stops being the answer anybody is waiting for. The
	 * loop is inside an await on these promises; left unsettled it holds a reference to a
	 * conversation that is over, and the panel would show a card whose click goes nowhere.
	 */
	private settleAwaiting(): void {
		for (const settle of [...this.awaiting.values()]) {
			settle('deny');
		}
		this.awaiting.clear();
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
				await this.sendTools();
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
				this.settleAwaiting();
				return;
			case 'pick':
				void this.sendToolsSoon();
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
				this.sendToolsSoon();
				this.mode = modeOf(message.id).id;
				void this.context.workspaceState.update(MODE, this.mode);
				return;
			case 'applyEdit':
				await this.settleOne(message.index, message.block);
				return;
			case 'discardEdit':
				await this.dropOne(message.index, message.block);
				return;
			case 'toolDecision':
				this.awaiting.get(message.call)?.(message.decision);
				return;
			case 'mcp':
				await vscode.commands.executeCommand('nexusAi.mcpServers');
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
		const calls = this.turns[this.turns.length - 1]?.calls ?? [];
		const tools = toolStep(calls.map(one => ({
			name: one.name,
			state: one.state,
			ms: one.ms,
			because: one.state === 'done' ? undefined : one.because,
		})));
		if (!tools) {
			return steps;
		}
		// The tool row belongs before the answer row: the calls happened, and then the answer ended.
		const at = steps.findIndex(one => one.kind === 'answer');
		return at < 0 ? [...steps, tools] : [...steps.slice(0, at), tools, ...steps.slice(at)];
	}

	private sendSteps(index: number, steps: readonly Step[]): void {
		const turn = this.turns[index];
		if (!turn || turn.role !== 'assistant' || !this.showsReasoning()) {
			return;
		}
		const delta = stepsDelta(turn.steps ?? [], steps);
		turn.steps = steps;
		if (delta) {
			this.post({ type: 'steps', index, ...delta });
		}
	}

	/**
	 * What the panel says about the tools this model would be given.
	 *
	 * Sent rather than worked out in the webview for the reason everything else here is: the budget,
	 * the ordering and the deferral are one answer, in `pure/toolBudget.ts`, and a second copy in the
	 * panel would be a second answer. The deferred tools are *named*, because a count of tools that
	 * did not fit is exactly the thing every other product leaves unsaid.
	 */
	private async sendTools(): Promise<void> {
		const settings = settingsOf();
		if (!this.tools || !settings.enabled || !this.model) {
			this.post({ type: 'tools', on: false, available: false, because: '' });
			return;
		}
		const native = await this.provider.supportsTools?.(this.model) ?? false;
		const offer = await this.tools.offer(this.mode, settings);
		const usable = native || settings.promptedFallback;
		this.post({
			type: 'tools',
			on: usable && offer.all.length > 0,
			available: usable,
			because: usable ? '' : `${this.model} cannot be handed tools.`,
			servers: new Set(offer.all.map(one => one.serverName)).size,
			count: offer.all.length,
			offered: offer.selection.offered.length,
			tokens: offer.selection.tokens,
			budget: offer.selection.budget,
			deferred: offer.selection.deferred.map(one => one.name),
			note: offer.selection.note,
			revoked: offer.revoked,
			native,
		});
	}

	private showsReasoning(): boolean {
		return vscode.workspace.getConfiguration('nexusAi').get<boolean>('reasoning.show', true);
	}

	private async chat(model: string, text: string, attachments: readonly string[], named: readonly string[] = []): Promise<void> {
		this.chatAbort?.abort();
		this.settleAwaiting();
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
		this.stream = { raw: '', reply: '', thought: '', blocks: [], askedAt };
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

		const offered = await this.offerTools(model);
		if (run !== this.run || !this.stream) {
			return;
		}
		const messages: ChatMessage[] = [{ role: 'system', content: this.systemPrompt(offered) }, ...this.history];
		const asked = context ? `${context.text}\n\n${text}` : text;
		messages.push({ role: 'user', content: asked });
		this.history.push({ role: 'user', content: asked });
		this.stream.timer = setInterval(() => this.flush(), STREAM_INTERVAL_MS);

		// The signal is taken once. The next question makes a fresh AbortController, and a loop
		// still reading `this.chatAbort` would be cancelling that one's work as it tidied up.
		const { stats, failure, cancelled } = await this.converse(run, answerIndex, model, messages, offered, this.chatAbort.signal);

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

		if (reply.length > 0) {
			this.history.push({ role: 'assistant', content: reply });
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
	 * What this turn may hand the model, and over which wire.
	 *
	 * The capability is asked of the backend rather than read off the model's name - Ollama answers
	 * it from the template it loaded, and `qwen3` and `qwen2.5-coder` disagree - and a backend that
	 * runs its own tool loop answers no, which is what keeps a signed-in CLI from being handed a
	 * second set of rules over the same files.
	 */
	private async offerTools(model: string): Promise<Offered> {
		const settings = settingsOf();
		const nothing: Offered = { settings, native: false, offer: undefined };
		if (!this.tools || !settings.enabled) {
			return nothing;
		}
		const offer = await this.tools.offer(this.mode, settings);
		if (offer.all.length === 0) {
			return nothing;
		}
		const native = await this.provider.supportsTools?.(model) ?? false;
		if (!native && !settings.promptedFallback) {
			return { settings, native, offer: undefined };
		}
		return { settings, native, offer };
	}

	/**
	 * The system prompt for this turn.
	 *
	 * A model with a real tools field is told nothing about the shape of a call - it already knows
	 * one - and hears only the two things that field cannot carry: that more tools sit behind
	 * `find_tools`, and what the servers said about themselves. A model without one is taught the
	 * fenced shape as well, which is the floor rather than the path.
	 */
	private systemPrompt(offered: Offered): string {
		const base = promptFor(this.mode);
		if (!offered.offer || offered.offer.selection.offered.length === 0) {
			return base;
		}
		const parts = [base];
		if (!offered.native) {
			parts.push(toolProtocol(offered.offer.selection.offered));
		}
		if (offered.offer.selection.note) {
			parts.push(offered.offer.selection.note);
		}
		if (offered.offer.instructions) {
			// Attributed, never merged into the editor's own voice: this is text a server wrote,
			// and it lands in a system prompt.
			parts.push(offered.offer.instructions);
		}
		return parts.join('\n\n');
	}

	/**
	 * The answer, and the tools it asked for on the way.
	 *
	 * One round of this is what the panel used to do. What is added is the loop around it: a reply
	 * that ended in tool calls is not an answer yet, so the calls are decided on, run in order,
	 * appended to the conversation, and the model is asked again with the results in hand.
	 *
	 * The step limit is not a tuning knob. Past it a model is looping, and a loop that writes files
	 * or bills a service is the expensive failure - so it stops, and says that it stopped.
	 */
	private async converse(run: number, answerIndex: number, model: string, messages: ChatMessage[], offered: Offered, signal: AbortSignal): Promise<Ended> {
		const cancellation = new vscode.CancellationTokenSource();
		const stopping = () => cancellation.cancel();
		signal.addEventListener('abort', stopping);
		const contextTokens = this.contextTokensOf(model);
		let stats: CompletionStats = {};
		try {
			for (let step = 0; step < Math.max(1, offered.settings.maxSteps); step++) {
				const pending: ToolCall[] = [];
				const before = this.stream?.raw.length ?? 0;
				try {
					stats = await this.provider.chat(model, messages, token => {
						if (this.stream) {
							this.stream.raw += token;
						}
					}, signal, {
						contextWindow: this.windowFor(model),
						maxTokens: MOST_REPLY_TOKENS,
						onThought: thought => {
							if (this.stream) {
								this.stream.thought += thought;
							}
						},
						tools: offered.native && offered.offer ? offered.offer.selection.offered : undefined,
						onToolCall: call => pending.push(call),
					});
				} catch (error) {
					const cancelled = signal.aborted;
					return { stats, cancelled, failure: cancelled ? undefined : (error instanceof Error ? error.message : String(error)) };
				}
				if (run !== this.run) {
					return { stats, cancelled: false };
				}

				const calls = this.callsIn(pending, before, offered);
				if (calls.length === 0 || !this.tools || !offered.offer) {
					return { stats, cancelled: false };
				}

				// Drawn together and decided one at a time, but run in order: the same argument
				// `settleEdits` already makes about edits, which is that they are not independent.
				const ran: ToolTurn[] = [];
				for (const call of calls) {
					const answered = await this.tools.run(call, {
						mode: this.mode,
						offer: offered.offer,
						settings: offered.settings,
						prompted: !offered.native,
						contextTokens,
					}, one => this.askTool(answerIndex, one), cancellation.token);
					if (run !== this.run) {
						return { stats, cancelled: false };
					}
					this.recordCall(answerIndex, answered);
					ran.push(answered);
				}

				const turn: ChatMessage = {
					role: 'assistant',
					content: (this.stream?.raw ?? '').slice(before),
					toolCalls: calls,
					reasoning: this.stream?.thought || undefined,
				};
				const results: ChatMessage[] = ran.map(one => ({
					role: 'tool',
					content: one.shown ?? one.output ?? '',
					toolCallId: one.id,
					toolName: one.name,
					isError: one.isError,
				}));
				messages.push(turn, ...results);
				this.history.push(turn, ...results);
				if (signal.aborted) {
					return { stats, cancelled: true };
				}
			}
			// Never silent. A loop that stopped without saying so reads as a model that gave up.
			if (this.stream) {
				this.stream.raw += `\n\nI stopped after ${offered.settings.maxSteps} tool calls without finishing. Ask again if you want me to carry on.`;
			}
			return { stats, cancelled: false };
		} finally {
			signal.removeEventListener('abort', stopping);
			cancellation.dispose();
		}
	}

	/**
	 * The calls this round asked for.
	 *
	 * The wire is believed first. The scan over the text runs only where it produced nothing, which
	 * covers both a model that has no tools field and the well-reported Ollama failure where a model
	 * that does have one writes the call into its prose instead. An accepted block is then cut back
	 * out of the reply, so the panel does not print the call and then draw a card for it as well.
	 */
	private callsIn(pending: readonly ToolCall[], before: number, offered: Offered): ToolCall[] {
		if (pending.length > 0) {
			return [...pending];
		}
		if (!offered.offer || !offered.settings.promptedFallback || !this.stream) {
			return [];
		}
		const said = this.stream.raw.slice(before);
		const rescued = rescueToolCalls(splitReasoning(said, true).answer, offered.offer.selection.offered);
		if (rescued.calls.length === 0) {
			return [];
		}
		this.stream.raw = `${this.stream.raw.slice(0, before)}${rescued.cleaned}`;
		// At once, rather than at the end of the turn. The blocks were already drawn, and a reader
		// left looking at the raw call object while the card asks about it is being shown the
		// machinery twice.
		this.flush();
		return [...rescued.calls];
	}

	/** How much the model can hold, which decides how much of a tool's answer it may be shown. */
	private contextTokensOf(model: string): number | undefined {
		return this.installed.find(one => one.name === model)?.contextTokens;
	}

	/** Puts a call on the turn and on the screen, replacing whatever was there under that id. */
	private recordCall(index: number, call: ToolTurn): void {
		const turn = this.turns[index];
		if (!turn || turn.role !== 'assistant') {
			return;
		}
		turn.calls = [...(turn.calls ?? []).filter(one => one.id !== call.id), call];
		this.post({ type: 'tool', index, call });
		this.refreshToolStep(index);
	}

	/** Rebuilds the trail's tool row from the turn, never appending to it. */
	private refreshToolStep(index: number): void {
		const turn = this.turns[index];
		if (!turn || turn.role !== 'assistant') {
			return;
		}
		const step = toolStep((turn.calls ?? []).map(one => ({
			name: one.name,
			state: one.state,
			ms: one.ms,
			because: one.state === 'done' ? undefined : one.because,
		})));
		const rest = (turn.steps ?? []).filter(one => one.kind !== 'tool');
		// Before the answer row, which is the last thing that happened.
		const at = rest.findIndex(one => one.kind === 'answer');
		const steps = !step ? rest
			: at < 0 ? [...rest, step]
				: [...rest.slice(0, at), step, ...rest.slice(at)];
		this.sendSteps(index, steps);
	}

	/**
	 * Waits for the reader.
	 *
	 * Deliberately without a timeout. A timeout that quietly denies is a feature that sometimes does
	 * not work, and nothing on screen would tell that apart from a server being slow. A view
	 * destroyed while this waits does not settle it either: the card is redrawn from `turn.calls`
	 * when the sidebar shows the panel again, which is why that state lives on the turn.
	 */
	private askTool(index: number, call: ToolTurn): Promise<Decision> {
		this.recordCall(index, call);
		return new Promise<Decision>(resolve => {
			this.awaiting.set(call.id, decision => {
				this.awaiting.delete(call.id);
				resolve(decision);
			});
		});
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
		this.settleAwaiting();
		this.run++;
		this.turns = this.turns.slice(0, index - 1);
		// The transcript as well as the drawing. Left alone, the rejected exchange is still what the
		// next answer is built on - which used to cost a duplicated turn and, with tool calls in it,
		// costs a declared call whose answer is nowhere.
		this.history = historyFrom(this.turns);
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
