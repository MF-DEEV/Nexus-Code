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
import { CodebaseSearch, DocsSearch, findFolders, findMentionable, findSymbols, gatherContext, previewContext } from './contextGatherer';
import { FileIcons } from './fileIcons';
import { titleOf } from './pure/history';
import { ConversationStore } from './conversationStore';
import type { TaskManager } from './tasks/taskManager';
import { RUN_IN_PANEL, stateOf, stripOf, wordFor } from './pure/tasks/words';
import { newId, Turn } from './turn';
import { BlueprintTarget, ChangeTarget, proposeChanges, targetFor } from './changeFunctionCommand';
import { EditService, EditState } from './editService';
import { CheckpointStore } from './checkpointStore';
import { ChangesReview } from './changesReview';
import { RestoreService, RestoreReport } from './restoreService';
import { ChangesState, PendingChanges, SessionChanges, TurnChanges, UndoFile, UndoPreview, baseName, countLabel, describeChanges, describePending, describeSession, describeUndo, parentOf } from './pure/changes';
import { contextBudget, windowOf } from './pure/context';
import { CurrentFile, OMISSIONS, TurnSummary, planRestore, stillChanged, summarise } from './pure/checkpoints';
import { SessionState, SessionTurn, SessionWindow } from './sessionWindow';
import { InlineReview } from './inlineReview';
import { NextEditWatch } from './nextEditWatch';
import { ProjectRules, Read } from './projectRules';
import { DEFAULT_RULE_CHARS } from './pure/projectRules';
import { ProjectCommands } from './projectCommands';
import { commandRows, goneNote, invocationNotes, ListedModel, modeFor, movedNote } from './pure/projectCommands';
import { ModelInstaller } from './modelInstaller';
import { EditBlock, placeEdit, PROBLEMS, sizeOf } from './pure/edits';
import { describeDiffRefusal, describeProposal, drawableAsGraph } from './pure/blueprintChange';
import { describeBlueprintUnavailable, getBlueprintApi } from './blueprintBridge';
import { NexusBlueprintApi } from './api/nexusBlueprint';
import { nearestRegion, retryPrompt } from './pure/retry';
import { Block, blocksFrom, deltaFrom } from './pure/markdown';
import { answerStep, commandStep, EditOutcome, editStep, gatherStep, readingStep, Reasoning, retryStep, rulesStep, splitReasoning, Step, stepsDelta, stoppedStep, thoughtSteps, toolStep, untrustedStep } from './pure/reasoning';
import { describeRung } from './pure/index/retrieval';
import { DEFAULT_MODE, ModeId, modeOf, MODES, promptFor, Surroundings } from './pure/modes';
import { defaultModel, facesOf, ModelFace } from './pure/models';
import { PickerTab, pickerViews } from './pure/picker';
import { ChatMessage, CompletionStats, ModelInfo, ModelProvider, ToolCall } from './providers/modelProvider';
import { promptFrom } from './providers/cliProvider';
import { addUsage, ModelSpend, NO_USAGE, Purse, report as usageReport, Thresholds, TurnLine, turnLine, UsageCounts, warningFor } from './pure/usage';
import { PriceOverrides, priceFor } from './pure/prices';
import { AttachedImage, ChatImage, IMAGE_TYPES, MOST_IMAGES, MOST_IMAGE_BYTES, MOST_IMAGE_EDGE, NOT_AN_IMAGE, cannotSee, describeImages, dataUrl, base64From, extensionOf, imageNote, mediaTypeOf, megabytes, refuseImage, withImageBudget, withoutImages } from './pure/images';
import { ImageStore } from './imageStore';
import { blueprintAsked, historyFrom, ToolTurn } from './pure/toolTurns';
import { mcpToolProtocol, rescueToolCalls } from './pure/toolProtocol';
import { Decision, DISABLED_TOOLS, nextCallId, Offer, RuntimeSettings, settingsOf, ToolRuntime } from './toolRuntime';
import { AgentSession, AgentStep } from './agent/agentSession';
import { Approval, ToolRunner } from './agent/toolRunner';
import { ToolOutcome } from './pure/agentLoop';
import { CommandRunner, shellName } from './agent/commandRunner';
import { DEFAULT_ALLOWED } from './pure/commandSafety';
import { allowCommandPrefix, readAgentSettings } from './agentSettings';
import {
	chooseTestCommand, describeTests, keepTestCommand, KeptTestCommand, NoTests, noTests, rememberedTestCommand, TestCommand,
	TestCommandsFound, TestsHook, testsPrompt, TestsVerdict, TEST_COMMAND_KEY, TESTS_ASKING,
} from './pure/testLoop';
import { whyNoTools } from './pure/toolPolicy';
import { ToolCall as AgentToolCall, TOOLS, ToolSpec, toolProtocol } from './pure/tools';
import { agentToolsFromMcp, mcpInputFromTags } from './pure/mcpAgentTools';
import { cliFollowUp, CliHandoff, cliHandoff, drivesAgentHere, isAgentItself, serviceOf, splitModel } from './pure/cloud';
import { approvalReply, claudeStepLabel, ClaudeToolUse, fileChangedBy, sessionGone } from './pure/claudeAgent';
import { ApprovalServer } from './agent/approvalServer';
import { runClaudeAgent } from './agent/claudeAgentRun';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { describeTerminal, lastFailure, lastFinished, questionAbout, RanCommand } from './pure/terminal';
import { explainQuestion, Pinned, pinnedLabel, samePinned } from './pure/picked';
import { Scopes, scopesOf } from './pure/scopes';
import { sourcesOf, WEB_SEARCH_TOOL, webBlock, webQueryOf } from './pure/webSearch';
import { WebSearcher } from './webSearch';
import { describeProblemsWithin, MOST_PROBLEMS, worthRaising } from './pure/diagnostics';
import { ProblemWatch } from './agent/problemWatch';
import type { GitContext } from './gitContext';
import { BrowserServer, browserSettingsOf } from './browserServer';
import { BrowserTools } from './agent/browserTools';
import { Detected, DevServers } from './devServers';
import { browserToolsFor, reservedBrowserNames } from './pure/browserTools';
import { describeApp } from './pure/devServer';
import { browserChipOf } from './pure/browserChip';

/** Where the reader's last choice of model is kept, so the panel opens on it next time. */
const CHOSEN_MODEL = 'nexusAi.model';

/** What the panel may do with an answer here. Per workspace: it is a decision about this project. */
const MODE = 'nexusAi.mode';

/**
 * Where a reply stops whatever the model thinks. Long enough for any answer worth reading - a
 * thousand lines of code - and short enough that a model which has started repeating itself stops
 * rather than filling the panel until somebody notices and presses Stop.
 */
const MOST_REPLY_TOKENS = 4096;

/**
 * How many installed models are asked whether they can read a picture, to word one refusal.
 *
 * There is nothing to ask a remote wire, so this only ever counts local models, and it sits behind
 * the `/api/show` cache - but a machine with a hundred of them should not pay a hundred round trips
 * for a sentence that names two.
 */
const MOST_MODELS_ASKED = 20;

/** How often the panel is told about a growing reply. Long enough to coalesce a fast local model
 * into one repaint a frame, short enough that nobody sees it arrive in steps. */
const STREAM_INTERVAL_MS = 60;

/** A CLI that Agent mode opened in a terminal for one conversation. */
interface CliSession {
	readonly terminal: vscode.Terminal;
	readonly model: string;
	/** Forgets the session when its terminal is closed. */
	readonly closing: vscode.Disposable;
}

/**
 * The share of a message a terminal transcript may take.
 *
 * Larger than the workspace search's, and deliberately: a retrieved passage is the part of a
 * message most likely to be nearly-right, whereas a stack trace is the question itself. Smaller
 * than the files a question names by path, because those are still the code the answer has to be
 * written against - a log says what broke and the file says what to change.
 */
const TERMINAL_SHARE = 0.35;

/**
 * The share of a message the problems may take. A little less than a terminal's: each problem comes
 * with the lines it is about, and the file those lines are in is usually named in the question too.
 */
const PROBLEMS_SHARE = 0.3;

/**
 * The share of a message the reader's changes may take - `@git`, and a review.
 *
 * The largest of the scopes, because a diff is the subject of the question whenever it is asked for
 * at all: a review of half a change reviews half a change. Not half, because the files a question
 * names take up to half (`MENTION_SHARE`) and are placed ahead of it, and the assembler drops a part
 * whole - at an even split the diff was the part that did not fit, by a few separators.
 */
const GIT_SHARE = 0.45;
/** What of the context budget `@web` may take: a list of sources and some of their pages. */
const WEB_SHARE = 0.4;
/** How long a web search and the pages it reads may hold up the question. */
const WEB_MS = 15_000;

/**
 * What a question looks like in the transcript afterwards.
 *
 * The model reads the whole context block on the turn it was gathered for, and a note of what was
 * read on every turn after that. Keeping the block would mean re-sending it forever: a workspace
 * search is thousands of characters, and by the third question the conversation is mostly a
 * description of the workspace as it was when the first question was asked.
 */
function remembered(text: string, attached: readonly string[], hits: readonly string[]): string {
	const read = [...hits, ...attached.filter(one => one !== 'codebase' && one !== 'docs')];
	return read.length === 0 ? text : `${text}

(read: ${read.join(', ')})`;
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
	/**
	 * How much of `stream.raw` the loop has already put in the history, as an offset into it.
	 *
	 * A round that asked for tools is pushed as it happens, because the call and its result have to
	 * sit together and the next round is built on them. Whatever comes after the last of those is
	 * still nobody's, and is what `ask` pushes. Left out, `ask` pushed the whole accumulated answer
	 * on top, and the model was told its own first round twice.
	 */
	readonly committed: number;
}

type FromPanel =
	| { type: 'ready' }
	| { type: 'history' }
	| { type: 'open'; id: string }
	| { type: 'forget'; id: string }
	| { type: 'refresh' }
	| { type: 'pull'; model: string }
	| { type: 'cancelPull' }
	| { type: 'browse'; tab?: PickerTab }
	| { type: 'chat'; model: string; text: string; attachments: readonly string[]; named?: readonly string[]; pinned?: readonly Pinned[]; codebase?: boolean; terminal?: boolean; problems?: boolean; docs?: boolean; git?: boolean; web?: boolean }
	| { type: 'attachImage'; name: string; url: string }
	| { type: 'dropImage'; id: string }
	| { type: 'openImage'; id: string }
	| { type: 'openApp' }
	| { type: 'stop' }
	| { type: 'pick'; model: string }
	| { type: 'insert'; text: string }
	| { type: 'retry'; index: number }
	| { type: 'mode'; id: string }
	| { type: 'findFiles'; query: string }
	| { type: 'findCommands' }
	| { type: 'newCommand'; name?: string }
	| { type: 'icons'; paths: readonly string[] }
	| { type: 'applyEdit'; index: number; block: number }
	| { type: 'discardEdit'; index: number; block: number }
	| { type: 'showEditGraph'; index: number; block: number }
	| { type: 'toolDecision'; call: string; decision: Decision }
	| { type: 'mcp' }
	| { type: 'sideTip'; top: number; bottom: number; text: string }
	| { type: 'sideTipHide' }
	| { type: 'acceptAll' }
	| { type: 'rejectAll' }
	| { type: 'openPending'; path: string }
	| { type: 'undoPreview'; index: number }
	| { type: 'undoDiff'; index: number }
	| { type: 'restoreCheckpoint'; index: number }
	| { type: 'openSessionWindow' }
	| { type: 'background'; text: string; named?: readonly string[]; pinned?: readonly Pinned[] }
	| { type: 'taskAction'; action: string }
	| { type: 'openTasks' }
	| { type: 'clear' }
	/** The chip saying which function on the Blueprint the conversation is changing was taken away. */
	| { type: 'dropBlueprintTarget' };

export class ChatViewProvider implements vscode.WebviewViewProvider {

	static readonly viewType = 'nexusAi.chat';

	private view: vscode.WebviewView | undefined;
	/**
	 * The view that has said `ready`, rather than a flag saying one has.
	 *
	 * `dispose()` runs every time the sidebar hides the panel and shares its `disposables` with the
	 * view resolved next, so a boolean can be left standing by an ordering nobody controls. Holding
	 * the view itself and comparing it to `this.view` cannot be wrong about which one is listening.
	 */
	private readyView: vscode.WebviewView | undefined;
	/**
	 * What the editor has handed the composer and the panel has not taken yet.
	 *
	 * A queue and not a post, because "add this to the chat" is most often pressed with the panel
	 * closed: `post()` is a no-op with no view, and unlike the pictures - which are re-sent whole on
	 * every `ready` - handing these over twice would leave two pills.
	 */
	private staged: Pinned[] = [];
	/**
	 * The function this conversation is changing on the Blueprint, while the reader has one aimed
	 * at. Every message sent with it set is a request for changes to that function, answered with
	 * proposals on the canvas rather than with text - see `blueprintTurn`.
	 */
	private blueprintTarget: BlueprintTarget | undefined;
	/** What the container icon says about the background tasks, kept across the view being rebuilt. */
	private badge: { readonly value: number; readonly tooltip: string } | undefined;
	/**
	 * The background tasks, handed in once both exist.
	 *
	 * Optional because the panel has to work without them - a window with no folder open, or a build
	 * where the manager could not be made - and because the manager is built from this panel's own
	 * conversation store, so one of the two has to come second.
	 */
	private tasks: TaskManager | undefined;
	/**
	 * The task whose conversation is on screen, while it is.
	 *
	 * The panel is a *viewer* here and owns none of it: the turns belong to the run, the abort
	 * belongs to the manager, and `run`, `chatAbort` and `stream` are untouched. Without that split
	 * the panel's own single-answer machinery would abort a task the moment anybody asked anything
	 * else, which is exactly what a background task exists not to do.
	 */
	private mirror: { readonly task: string; blocks: readonly Block[]; readonly watching: vscode.Disposable } | undefined;
	private chatAbort: AbortController | undefined;
	private history: ChatMessage[] = [];
	private readonly disposables: vscode.Disposable[] = [];
	private model = '';
	/**
	 * The chosen model changing, wherever it was chosen: the picker, the library, or a default when
	 * the one chosen is gone. The library's window marks the chosen model too, and redraws on it.
	 * Not in `disposables`: those go with the view, and the library outlives it.
	 */
	private readonly chosenChange = new vscode.EventEmitter<string>();
	readonly onDidChooseModel = this.chosenChange.event;
	/** Set while a reply is arriving, so the panel is told about it at a steady rate. */
	private stream: {
		raw: string;
		reply: string;
		thought: string;
		blocks: readonly Block[];
		context?: Step;
		/** The project's own instructions, where there are any. Read once, before the question goes out. */
		rules?: Step;
		/** The project command this question ran, where it ran one. */
		command?: Step;
		/** What the agent has done this turn. Empty in every mode but Agent. */
		tools: readonly AgentStep[];
		askedAt: number;
		timer?: NodeJS.Timeout;
		/** Which model is answering, so what it is spending can be attributed while it spends it. */
		model: string;
		/**
		 * What this turn has counted so far.
		 *
		 * Kept while the answer is still arriving, because the expensive mode is the one that takes
		 * longest: an Agent run is a dozen requests over a minute or two, and a reader who can only
		 * see the bill once it has finished cannot stop it before it is paid. Cleared with the
		 * stream, at which point the same numbers are on the turn instead.
		 */
		usage?: UsageCounts;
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
	/**
	 * The sentence about a turn that went over what the reader asked to be warned at.
	 *
	 * Held for the conversation rather than for the turn: an agent loop that quietly spent a budget
	 * is exactly the thing somebody comes back to the panel and looks for, and a warning that has
	 * already scrolled away is a warning nobody got. Cleared when the conversation is.
	 */
	private overspend: string | undefined;
	/**
	 * Which conversation has already been told out loud. A modal per expensive turn is a modal
	 * people learn to dismiss, so this is said once and then only drawn.
	 */
	private warned: string | undefined;
	/** A download in flight, so a rebuilt panel can show that it is still going. */
	private pulling: string | undefined;
	/** The file the reader was last in. `visibleTextEditors` is ordered by column, not by use. */
	private lastEditor: vscode.TextEditor | undefined;
	/** Which conversation is on screen. A fresh one is only written down once it has been used. */
	private conversation = newId();
	/**
	 * The CLI each conversation handed Agent mode's questions to, by conversation id, so its next
	 * question goes to the same session rather than opening another. Not cleared in `dispose()`, which
	 * runs whenever the sidebar hides the panel: the terminal and the agent in it keep going.
	 */
	private readonly cliSessions = new Map<string, CliSession>();
	/** Where Claude Code asks for leave in Agent mode; started the first time it is asked a question. */
	private readonly approvals = new ApprovalServer();
	/**
	 * What the reader allowed for the rest of a conversation with Claude Code, by conversation: a
	 * tool by name, or for Bash the exact command, since "always" for a shell is everything.
	 */
	private readonly claudeAllowed = new Map<string, Set<string>>();
	/**
	 * The list of past conversations, and the only thing that writes it. Public because a task
	 * running in the background keeps its conversation in the same list, through this same store.
	 */
	readonly conversationStore: ConversationStore;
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
	 * Calls waiting on the reader, by call id.
	 *
	 * A view destroyed while one is waiting does not reject it - the loop keeps waiting, and the
	 * card is redrawn from `turn.calls` when the panel comes back. A timeout that silently denied
	 * would be a feature that sometimes does not work.
	 */
	private readonly awaiting = new Map<string, (decision: Decision) => void>();
	/**
	 * Tools whose agreement was dropped because the tool is not what it was when it was allowed.
	 *
	 * Kept until the chip has drawn them rather than passed straight through: they are reported by
	 * the one call that drops them, and that call happens while a question is being answered - long
	 * before the next time anything asks what the chip should say.
	 */
	private revoked: readonly string[] = [];
	/**
	 * The offer the running agent turn was given, held for the length of that turn.
	 *
	 * A call has to be judged against the tools that were actually taught, not against whatever the
	 * servers happen to be offering by the time it arrives - a run lasts minutes, and a tool that
	 * appeared halfway through was never in the prompt and is not what the reader agreed to.
	 */
	private offeredForAgent: (Offered & { readonly mode: ModeId }) | undefined;
	/**
	 * What Agent mode runs commands with, and the loop that drives it. Both are built once and kept:
	 * the runner owns the terminal everything it runs is mirrored into, and a fresh one per question
	 * would leave a trail of dead terminal tabs behind every conversation.
	 */
	private readonly commands = new CommandRunner(() => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
	/** What this project says about how it is built, tested and written. Read again for every question. */
	private readonly rules = new ProjectRules();
	private readonly projectCommands = new ProjectCommands();
	/** What the editor is showing as wrong, read for `@problems`. Holds nothing between questions. */
	private readonly problems = new ProblemWatch();
	/** Where the app is running, worked out before each agent question. */
	private readonly devServers: DevServers;
	/** The agent's browser tools, where the window has a browser server to drive. */
	private readonly browserTools: BrowserTools | undefined;
	/**
	 * Set once the question about the test command was dismissed, so it is asked once a window and
	 * not once an answer. Deliberately not remembered any longer than that: Escape means "not now",
	 * and a "no" that outlives the window is what the palette command is for.
	 */
	private testsAsked = false;
	/** Set by the picker where the reader chose to forget what they had answered. */
	private forgotTests = false;
	/** What detection last found, for the chip: redrawn between questions from this, not from a probe. */
	private lastDetected: Detected = { servers: [] };
	/** The conversation the reader agreed to send screenshots off this machine for. */
	private screenshotsAllowedIn: string | undefined;
	private readonly tools: ToolRunner;
	private readonly agent: AgentSession;
	/** Where the bytes of a picture live, keyed by their own hash. */
	private readonly pictureStore: ImageStore;
	/**
	 * The bytes of every picture this session has in hand, by hash.
	 *
	 * The turns carry references and the wires need bytes, so this is where the two meet. Filled
	 * when an image is attached (the bytes are already in hand) and when a conversation is reopened
	 * (read back from the store, once, before the history is rebuilt from it). A reference with
	 * nothing here is a picture whose copy is gone, and `historyFrom` says so rather than quietly
	 * sending the question without it.
	 */
	private readonly pictures = new Map<string, ChatImage>();
	/** What the composer is holding but has not sent. Cleared by the question that carries it. */
	private draftImages: AttachedImage[] = [];
	/** The one read of the store, and the one sweep of it. See `picturesReady`. */
	private loadingPictures: Promise<void> | undefined;
	/** Which draft post is the current one. See `sendDraftImages`. */
	private draftPost = 0;

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly provider: ModelProvider,
		private readonly installer: ModelInstaller,
		private readonly popular: () => readonly { model: string; family: string; size?: string }[],
		private readonly checkpoints: CheckpointStore,
		private readonly mcpTools?: ToolRuntime,
		/**
		 * The workspace search, where there is one. Optional so the panel works in a window with no
		 * folder open, and reached two ways: the reader putting `@codebase` in a message, and the
		 * agent calling `search_codebase`. Nothing else touches it, and nothing touches it at all
		 * until one of those two happens.
		 */
		private readonly index?: CodebaseSearch & {
			hold(): vscode.Disposable;
			/**
			 * Whether a search asked of it could answer at all - which is not the same as whether an
			 * index exists. See `RepoIndex.searchable`.
			 */
			searchable(): boolean;
		},
		/**
		 * What the reader's own terminals have been doing, where the watcher is running. Optional
		 * for the same reason the index is: the panel has to work in a window where nothing has
		 * been set up, and `@terminal` simply contributes nothing there.
		 */
		private readonly terminals?: { forTerminal(): RanCommand[]; why(): string | undefined; all?(): RanCommand[] },
		/**
		 * The browser the agent looks at the app with, where this window has one. Optional like the
		 * index and the terminals, and for the same reason: the panel has to work without it, and
		 * the agent is simply not taught the page where there is nothing to look with.
		 */
		private readonly browserServer?: BrowserServer,
		/**
		 * The watch that points at the next place a change belongs, where this window has one.
		 * It is handed the two services that write so it can tell our writing from somebody's
		 * editing, and told about reviews so it stays quiet while a change of ours is on screen.
		 */
		nextEdit?: NextEditWatch,
		/**
		 * The documentation of the installed dependencies, for `@docs`. An index of its own, idle
		 * until the first question that asks it anything, and held still by the same hold as the
		 * workspace's while an answer streams, since the two share the embedder.
		 */
		private readonly docs?: DocsSearch & { why(): Promise<string | undefined> },
		/**
		 * The reader's repositories, for `@git` and for a review of their changes. Optional like the
		 * rest: with no git, `@git` says why and contributes nothing.
		 */
		private readonly git?: GitContext,
		/**
		 * The web search behind `@web` and the agent's `web_search`, asked each time rather than held:
		 * it exists only while a search engine is connected in the Cloud tab, which can change under
		 * an open panel. Undefined - the default - and neither path makes a request at all.
		 */
		private readonly webSearch: () => WebSearcher | undefined = () => undefined,
	) {
		this.conversationStore = new ConversationStore(context.workspaceState);
		this.model = context.globalState.get<string>(CHOSEN_MODEL, '');
		this.mode = modeOf(context.workspaceState.get<string>(MODE)).id;
		this.pictureStore = new ImageStore(context);
		// The strip above the composer is the one thing here a setting can take off the screen
		// without another question being asked, so it redraws on the setting rather than waiting
		// for one - switched off, a strip that stayed up until the next answer is a setting that
		// looks like it did nothing.
		this.disposables.push(vscode.workspace.onDidChangeConfiguration(change => {
			if (change.affectsConfiguration('nexusAi.usage')) {
				this.sendUsage();
			}
		}));
		// Before the tool runner, which writes through the same EditService and so has to be handed
		// the one that keeps copies.
		const holdNextEdit = nextEdit ? () => nextEdit.aiIsEditing() : undefined;
		this.edits = new EditService(checkpoints, holdNextEdit);
		context.subscriptions.push({ dispose: () => this.approvals.dispose() });
		this.inlineReview = new InlineReview((message, block, applied) => this.markEdit(message, block, applied
			? { state: 'applied', because: '' }
			: { state: 'discarded', because: '' }), checkpoints);
		this.restores = new RestoreService(checkpoints, this.edits, this.inlineReview, holdNextEdit);
		nextEdit?.watchReviews(() => this.inlineReview.reviewing);
		this.review = new ChangesReview(checkpoints);
		this.session = new SessionWindow(this);
		this.devServers = new DevServers(
			() => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
			() => this.commands.running().map(one => ({ command: one.command, url: one.url, alive: one.alive })),
			terminals?.all ? { all: () => terminals.all!() } : undefined,
		);
		this.browserTools = browserServer ? new BrowserTools({
			server: browserServer,
			commands: this.commands,
			settings: browserSettingsOf,
			memory: context.workspaceState,
			exists: relative => this.devServers.exists(relative),
			packageJson: () => this.devServers.packageJson(),
			ask: (what, because, offerAlways) => this.askBrowser(what, because, offerAlways),
			allowedCommands: () => vscode.workspace.getConfiguration('nexusAi').get<string[]>('agent.allowedCommands', [...DEFAULT_ALLOWED]),
		}) : undefined;
		if (browserServer) {
			this.disposables.push(browserServer.onDidChange(() => this.sendBrowser()));
		}
		this.tools = new ToolRunner(
			this.edits,
			this.commands,
			// Read at the moment a tool runs rather than held: letting a command through by
			// remembering its prefix has to take effect on the next command, not the next window.
			readAgentSettings,
			(command, because) => this.askAbout(command, because),
			allowCommandPrefix,
			// The answer being written now. An agent works for minutes and writes many times; every
			// one of those writes belongs to the question that started it, which is what makes the
			// whole run reviewable and undoable as one thing.
			() => this.turns[this.turns.length - 1]?.of,
			// Anything the seven built-in tools do not answer to, which is a tool from a connected
			// server. Held on the run rather than looked up again here: `offer` is what decided
			// which tools the prompt named, and a call has to be judged against that same offer.
			(call, signal) => this.runMcpFromAgent(call, signal),
			// The whole-workspace search behind `search_codebase`. Passed as the object rather than
			// read through a getter because it never changes for the life of the panel, and absent
			// in a window with no folder open - where the tool is not taught either.
			index,
			undefined,
			// The browser and the dev server, where the window has a browser server; the tools are
			// taught only where there is a page to look at, decided beside the prompt.
			this.browserTools,
			// The connected search engine, if any, for `web_search` - taught only while one is.
			webSearch,
		);
		this.agent = new AgentSession(provider, this.tools);
	}

	/** What the panel may do with an answer, for anything that has to say the same thing. */
	get currentMode(): ModeId {
		return this.mode;
	}

	resolveWebviewView(webviewView: vscode.WebviewView): void {
		this.view = webviewView;
		// The view is new; whatever the tasks were saying about themselves has to be said again.
		webviewView.badge = this.badge;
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
		this.readyView = undefined;
		// The listener would go on posting into a view that is gone. The *task* is untouched: it
		// keeps running in its own folder, and the mirror is put back when the panel returns.
		this.detachMirror();
		this.chatAbort?.abort();
		// The answer behind them has just been aborted, so a card still offering Allow is offering
		// to run something that cannot happen. `run` asks the token before it reads the decision,
		// so these settle as stopped rather than as refused - which is what actually happened.
		this.settleAwaiting();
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
		this.aimBlueprint(undefined);
		void this.inlineReview.clear();
		this.detachMirror();
		this.chatAbort?.abort();
		// Like every other place that abandons an answer. Left out, a card still waiting on the
		// reader kept the whole offer and the messages behind it parked on an await that only the
		// next question would ever unwind.
		this.settleAwaiting();
		this.run++;
		this.remember();
		void this.checkpoints.flush();
		this.history = [];
		this.turns = [];
		this.live = { files: [], added: 0, removed: 0 };
		this.conversation = newId();
		// The warning belongs to the conversation that earned it. Carried into a fresh one it would
		// be a red strip over a chat that has not asked anything yet.
		this.overspend = undefined;
		this.stopStream();
		this.nameView();
		this.post({ type: 'cleared' });
		this.sendUsage();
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

	/**
	 * Writes the conversation on screen into the list, under a title taken from its first question.
	 * An empty one is not written down: a panel opened and closed is not a conversation. What is
	 * kept of the turns, and how many, is the store's decision rather than this method's.
	 */
	private remember(): void {
		const first = this.turns.find(turn => turn.role === 'user');
		if (!first) {
			return;
		}
		// Over whatever the entry already carries, so a conversation that belongs to a background
		// task still does after the panel has written it back.
		void this.conversationStore.put({
			...this.conversationStore.find(this.conversation),
			id: this.conversation,
			title: titleOf(first.text),
			updatedAt: Date.now(),
			turns: this.turns,
		});
	}

	private sendHistory(): void {
		this.post({
			type: 'history',
			current: this.conversation,
			items: this.conversationStore.list().map(one => {
				const task = this.tasks?.taskForConversation(one.id);
				return {
					id: one.id,
					title: one.title,
					updatedAt: one.updatedAt,
					exchanges: one.turns.filter(turn => turn.role === 'user').length,
					...(task ? { task: stateOf(task.status), taskWord: wordFor(task.status) } : {}),
				};
			}),
		});
	}

	/**
	 * Puts an earlier conversation back on screen. What the model is told is rebuilt from what is
	 * on screen rather than from what was sent at the time: the context attached to those questions
	 * described files that have since been edited, and replaying it would describe a past that is
	 * no longer true.
	 */
	/**
	 * Puts a conversation on screen from outside the panel - a row in the tasks window, a button on a
	 * notification. The panel is revealed first, because a conversation opened in a view nobody can
	 * see is a click that did nothing.
	 */
	async openConversation(id: string): Promise<void> {
		try {
			await vscode.commands.executeCommand('nexusAi.chat.focus');
		} catch {
			// The view would not come forward. The conversation is still switched to, and it is
			// there when the panel is next opened.
		}
		await this.open(id);
	}

	/** Which conversation is on screen, or nothing while the panel is not. */
	shownConversation(): string | undefined {
		return this.view?.visible ? this.conversation : undefined;
	}

	/** Whether this conversation is the one a reader is looking at right now. */
	isShowing(conversationId: string): boolean {
		return this.shownConversation() === conversationId;
	}

	/**
	 * The count on the panel's own container icon.
	 *
	 * Kept, because the view is destroyed and rebuilt whenever the sidebar hides it and a badge set
	 * on the old one goes with it - so it is put back in `resolveWebviewView` as well.
	 */
	setBadge(badge: { readonly value: number; readonly tooltip: string } | undefined): void {
		this.badge = badge;
		if (this.view) {
			this.view.badge = badge;
		}
	}

	/**
	 * The background tasks, handed in once both this and the manager exist.
	 *
	 * Everything here follows from the panel being a viewer of a task rather than its owner: the
	 * strip is redrawn on every change to the ledger, and a task's conversation on screen is a
	 * mirror of turns the run holds, not a copy the panel keeps.
	 */
	attachTasks(tasks: TaskManager): vscode.Disposable {
		this.tasks = tasks;
		return tasks.onDidChange(event => {
			if (event.task.conversationId === this.conversation) {
				this.sendTaskStrip();
			}
			// The mark on a row in the history is the task's state, so a change of state redraws the
			// list - but only where somebody has it open.
			if (event.kind !== 'changed') {
				this.sendHistory();
			}
		});
	}

	/**
	 * What a task is told about the things the reader pointed at.
	 *
	 * Labels and not resources: a task works in a worktree of its own, so the `file://` a pill
	 * carries points at a checkout the agent is not in, and a range read here would be a range of
	 * the wrong copy. A task gathers no context at all - what the reader named becomes a sentence
	 * and the agent reads the files itself with `read_file` - so a label is exactly the right
	 * shape, and this is also what stops a pinned range being dropped on the floor on its way to a
	 * task, which is what happened to it before.
	 */
	private static namedForTask(named: readonly string[], pinned: readonly Pinned[] = []): string[] {
		const all = [...pinned.map(pinnedLabel), ...named];
		return [...new Set(all)];
	}

	/** A follow-up typed into a task's conversation: the same task again, in the worktree it has. */
	private async continueHere(id: string, text: string, named: readonly string[]): Promise<void> {
		const ran = await this.forTask(text);
		const outcome = await this.tasks?.continueTask(id, { text, ...ran, named });
		if (outcome?.refused !== undefined) {
			void vscode.window.showInformationMessage(outcome.refused);
			return;
		}
		this.post({ type: 'begin', text, model: this.model, images: [] });
		this.watchTask(id);
		this.sendTaskStrip();
	}

	/**
	 * What a task is handed for a message that runs one of the project's commands: the prompt it
	 * stands for, and which command it was, so the task's own transcript draws the pill. Nothing
	 * for any other message.
	 */
	private async forTask(text: string): Promise<{ said?: string; command?: { name: string; from: string } }> {
		const invoked = await this.projectCommands.resolve(text, this.mode, this.model, () => this.listedModels());
		return invoked ? { said: invoked.said, command: { name: invoked.name, from: invoked.from } } : {};
	}

	/**
	 * The models a command's own `model:` is checked against: the chooser's list, asked for here when
	 * it has not arrived yet, or a command naming a model that is installed is told it is not.
	 */
	private async listedModels(): Promise<readonly ListedModel[]> {
		if (this.installed.length === 0) {
			try {
				this.installed = await this.provider.listModels();
			} catch {
				// Nothing answered, so nothing can be chosen, and the note says the model is not there.
			}
		}
		return facesOf(this.installed);
	}

	/** A new command file in the project, opened for writing. What `Nexus AI: New Project Command` runs. */
	newCommand(name?: string): Promise<void> {
		return this.projectCommands.create(name);
	}

	/** The strip's own buttons, which are the row's buttons under another name. */
	private async actOnTask(id: string, action: string): Promise<void> {
		switch (action) {
			case 'allow':
				this.tasks?.answer(id, 'run');
				return;
			case 'always':
				this.tasks?.answer(id, 'always');
				return;
			case 'deny':
				this.tasks?.answer(id, 'skip');
				return;
			case 'review':
				await this.tasks?.review(id);
				return;
			case 'apply': {
				const report = await this.tasks?.apply(id);
				if (report) {
					void vscode.window.showInformationMessage(report);
				}
				return;
			}
			default:
				return;
		}
	}

	/** What the strip above the composer says, or nothing where this conversation is not a task. */
	private sendTaskStrip(): void {
		const record = this.tasks?.taskForConversation(this.conversation);
		this.post({ type: 'task', strip: stripOf(record) ?? null });
	}

	/**
	 * Draws a running task's conversation as it happens.
	 *
	 * The turns belong to the run; this copies them, works out what changed in the answer's blocks
	 * and sends the difference, exactly as a streaming reply does - so the trail pulses, the answer
	 * grows and the panel looks like what it is. When the task leaves a live state the mirror is
	 * taken down and the conversation is drawn from what was written.
	 */
	private mirrorTick(): void {
		const mirror = this.mirror;
		const live = mirror && this.tasks?.liveTurns(mirror.task);
		if (!mirror || !live) {
			return;
		}
		this.turns = live.map(one => ({ ...one }));
		const answer = this.turns[this.turns.length - 1];
		if (answer?.role !== 'assistant') {
			return;
		}
		const next = blocksFrom(answer.text);
		const delta = deltaFrom(mirror.blocks, next);
		mirror.blocks = next;
		if (delta) {
			this.post({ type: 'delta', ...delta });
		}
		this.sendSteps(this.turns.length - 1, answer.steps ?? []);
	}

	/** Watches a task's live turns while its conversation is the one on screen. */
	private watchTask(id: string): void {
		this.detachMirror();
		const tasks = this.tasks;
		if (!tasks) {
			return;
		}
		this.mirror = { task: id, blocks: [], watching: tasks.onDidChangeTurns(id, () => this.onMirrorTick(id)) };
		this.mirrorTick();
	}

	private onMirrorTick(id: string): void {
		const record = this.tasks?.find(id);
		this.mirrorTick();
		if (record && !this.tasks?.liveTurns(id)) {
			// The run has ended and let its turns go; what it wrote is in the conversation now.
			this.detachMirror();
			// Its own message rather than the panel's `done`: what ended is a task in another folder,
			// not the answer this panel was writing, and the two are worth telling apart on the wire
			// as much as on screen.
			this.post({ type: 'taskDone', word: record ? wordFor(record.status) : 'Finished' });
			this.sendTaskStrip();
		}
	}

	private detachMirror(): void {
		this.mirror?.watching.dispose();
		this.mirror = undefined;
	}

	private async open(id: string): Promise<void> {
		const found = this.conversationStore.find(id);
		if (!found) {
			return;
		}
		this.detachMirror();
		this.chatAbort?.abort();
		this.settleAwaiting();
		this.run++;
		this.stopStream();
		this.remember();
		// The function was aimed at in the conversation being left, not in this one.
		this.aimBlueprint(undefined);
		this.conversation = found.id;
		this.overspend = undefined;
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
		// Through `historyFrom`, not by mapping: a conversation reopened in the middle of a tool call
		// holds an assistant turn that declared one and never got its answer, and replaying that as
		// it stands is a flat 400 from Anthropic and a silent hole everywhere else. An assistant turn
		// that only made calls has no text of its own, so it is kept by its calls.
		// The bytes first, then the history: `historyFrom` resolves a picture against what is in hand
		// and says so where it cannot, so a history built before the copies were read would tell the
		// model every image in the conversation had been lost - permanently, until it was reopened.
		const run = this.run;
		await this.readPictures(this.turns);
		// Reading the copies is the first await this method has ever had, and `receive` does not
		// serialise its handlers: a question asked while the blobs are being read runs `chat` to
		// completion, and without this guard the lines below then overwrite the history that
		// question is being answered from, mid-stream.
		if (run !== this.run) {
			return;
		}
		this.history = historyFrom(this.turns.filter(turn => turn.role === 'user' || turn.text.length > 0 || (turn.calls?.length ?? 0) > 0), this.pictures);
		this.nameView();
		// A task that is still running holds the truer copy of its own conversation: what was written
		// down is as far as it had got when the last write went out, which for a run in the middle of
		// a turn is a paragraph behind.
		const task = this.tasks?.taskForConversation(id);
		const live = task && this.tasks?.liveTurns(task.id);
		if (task && live) {
			this.turns = live.map(one => ({ ...one }));
			this.tasks?.markSeen(task.id);
		} else if (task) {
			this.tasks?.markSeen(task.id);
		}
		void this.refreshChanges().then(() => {
			this.post({ type: 'restore', turns: this.drawable(), pending: this.pending() ?? null, working: !!live, task: stripOf(task) ?? null });
			this.sendUsage();
			if (task && live) {
				this.watchTask(task.id);
			}
		});
		this.sendHistory();
	}

	private forget(id: string): void {
		const task = this.tasks?.taskForConversation(id);
		if (task) {
			// The record would be left naming a transcript nobody can read, and its worktree would be
			// on disk with nothing on screen pointing at it. Discarding the task is the way, and it
			// says what goes with it.
			void vscode.window.showInformationMessage(vscode.l10n.t('This conversation belongs to a background task. Discard the task to remove it, which also takes its copy of the folder.'));
			return;
		}
		void this.conversationStore.forget(id);
		// The copies go with it. A conversation nobody can read is not one anybody can go back in.
		this.checkpoints.drop(id);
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
		const settings = this.usageSettings();
		return this.turns.map(turn => ({
			...turn,
			blocks: turn.role === 'assistant' ? blocksFrom(turn.text, { final: true }) : undefined,
			// What it cost, in words rather than in numbers. The panel draws and does not decide,
			// and whether an answer is shown a price at all is the single most consequential
			// decision in this feature - it is made in `pure/usage.ts`, once, and read here.
			usage: this.usageLine(turn, settings),
			// What became of the tests, in words, so a panel rebuilt after the sidebar hid it still
			// says whether the change was ever checked.
			tests: turn.tests ? describeTests(turn.tests) : undefined,
			// The bytes travel with the drawing rather than being fetched by the page: a webview
			// cannot read the extension's storage, and a picture whose copy is gone comes through
			// with no url at all, which is what the chip draws as "no longer here" rather than as
			// a broken image.
			images: turn.images?.map(one => ({ ...one, url: this.urlFor(one), size: megabytes(one.bytes) })),
			// The pictures on the trail's rows travel the same way, for the same reason.
			steps: turn.steps ? this.withPictures(turn.steps) : undefined,
		}));
	}

	/** The trail's rows with the bytes of their pictures beside the references, for drawing. */
	private withPictures(steps: readonly Step[]): Step[] {
		return steps.map(step => {
			if (!step.image) {
				return step;
			}
			const bytes = this.pictures.get(step.image.id);
			return { ...step, image: { ...step.image, ...(bytes ? { url: dataUrl(bytes) } : {}) } };
		});
	}

	/**
	 * Which purse a model draws on, and what anybody publishes it costs.
	 *
	 * The purse is read off the name the way everything else here reads it - a model not named for
	 * a connected service runs on this machine - and it decides every word: a local model is never
	 * shown a price because it bills nobody, and a signed-in CLI is never shown one because the
	 * plan behind that sign-in is not charged per token however many the tool counted.
	 */
	private spendFor(model: string, usage: UsageCounts, overrides?: PriceOverrides): ModelSpend {
		const split = splitModel(model);
		const service = split ? serviceOf(split.service) : undefined;
		const purse: Purse = !service ? 'local' : service.kind === 'cli' ? 'subscription' : 'key';
		// What the backend published about this exact name, which outranks any table here. Carried on
		// the model by `cloudConnections`, off the same `/models` call the picker already makes.
		const listed = this.installed.find(one => one.name === model);
		const price = priceFor(split?.service, split?.model ?? model, {
			overrides: overrides ?? vscode.workspace.getConfiguration('nexusAi').get<PriceOverrides>('usage.prices'),
			live: listed?.price,
			liveReadOn: listed?.priceReadOn,
		});
		return { model, purse, usage, ...(price ? { price } : {}) };
	}

	/**
	 * The two settings every line and every row is measured against, read once.
	 *
	 * `drawable()` draws every turn of the conversation and is called on every restore, so reading
	 * these per turn is eighty configuration lookups to answer the same two questions.
	 */
	private usageSettings(): { readonly overrides: PriceOverrides | undefined; readonly thresholds: Thresholds } {
		const settings = vscode.workspace.getConfiguration('nexusAi');
		return {
			overrides: settings.get<PriceOverrides>('usage.prices'),
			// Clamped, because `minimum: 0` in the manifest is what the settings *editor* enforces and
			// not what `get` returns: a hand-edited negative threshold is crossed by every answer
			// there has ever been, and the sentence it produces names a number below zero.
			thresholds: {
				usd: Math.max(0, settings.get<number>('usage.warnAtUsd', 1)),
				tokens: Math.max(0, settings.get<number>('usage.warnAtTokens', 0)),
			},
		};
	}

	/**
	 * What each model has spent in this conversation, the one still answering included.
	 *
	 * Grouped by model rather than summed into one number, because a conversation asked partly of
	 * Ollama and partly of Anthropic has a token count that means nothing as a total and two costs
	 * that could not be added even if it did.
	 */
	private spends(): ModelSpend[] {
		const overrides = vscode.workspace.getConfiguration('nexusAi').get<PriceOverrides>('usage.prices');
		const byModel = new Map<string, UsageCounts>();
		for (const turn of this.turns) {
			if (turn.role !== 'assistant' || !turn.model) {
				continue;
			}
			byModel.set(turn.model, addUsage(byModel.get(turn.model), turn.stats));
		}
		const live = this.stream;
		if (live?.usage && live.model) {
			byModel.set(live.model, addUsage(byModel.get(live.model), live.usage));
		}
		return [...byModel].map(([model, usage]) => this.spendFor(model, usage, overrides));
	}

	/**
	 * The strip above the composer, and the breakdown behind it.
	 *
	 * Switched off, an empty report is sent rather than nothing at all: the panel is destroyed and
	 * rebuilt every time the sidebar hides it, so a strip that is only ever *not* drawn by silence
	 * stays on screen from before the setting changed until somebody asks another question.
	 */
	private sendUsage(): void {
		const on = vscode.workspace.getConfiguration('nexusAi').get<boolean>('usage.show', true);
		this.post({
			type: 'usage',
			report: on
				? usageReport(this.spends(), this.overspend ? { warning: this.overspend } : undefined)
				: { line: '', short: '', said: '', estimated: false, rows: [] },
		});
	}

	/** What one answer's own line says. Undefined for a question, which spends nothing. */
	private usageLine(turn: Turn, settings?: { overrides: PriceOverrides | undefined; thresholds: Thresholds }): TurnLine | undefined {
		if (turn.role !== 'assistant' || !turn.model) {
			return undefined;
		}
		const read = settings ?? this.usageSettings();
		return turnLine(this.spendFor(turn.model, turn.stats ?? NO_USAGE, read.overrides), read.thresholds);
	}

	/**
	 * Counted while the answer is still arriving, from inside the loops that make the requests.
	 *
	 * Both of those already hold a running total for the turn, so this replaces rather than adds:
	 * adding here and there would count every step twice.
	 */
	private noteUsage(usage: UsageCounts, run: number): void {
		// The run guard is not belt and braces. A run abandoned by the reader asking something else
		// calls this from its own unwinding, one microtask later - and `chat()` has by then already
		// aborted, stopped the stream and built a *new* one, synchronously, before its first await.
		// Unguarded, the abandoned run's tokens land on the new question: measured, nine thousand
		// Anthropic prompt tokens attributed to a local model, and drawn on the strip at once.
		if (run !== this.run || !this.stream) {
			return;
		}
		this.stream.usage = usage;
		this.sendUsage();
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
			case 'ready': {
				// Which view is listening, rather than a flag saying one is - see `readyView`.
				this.readyView = this.view;
				this.flushStaged();
				// A rebuilt view knows nothing of the function it was aimed at.
				this.post({ type: 'blueprintTarget', target: this.blueprintTarget && { name: this.blueprintTarget.name, path: this.blueprintTarget.path } });
				// The view was just built, which happens every time the sidebar shows it again. It
				// knows nothing; everything it should be showing is here.
				// A view that is rebuilt mid-reply has never seen the blocks the stream is counted
				// against, so the count starts again: otherwise the next delta would splice at an
				// index the drawing does not have and the answer would come apart in silence.
				if (this.stream) {
					this.stream.blocks = [];
				}
				// A task's conversation is drawn from the run rather than from what was written down,
				// and the mirror went with the view that was destroyed; both are put back here, which
				// is the only moment a rebuilt view is known to be listening.
				const shownTask = this.tasks?.taskForConversation(this.conversation);
				const live = shownTask && this.tasks?.liveTurns(shownTask.id);
				if (shownTask && live) {
					this.turns = live.map(one => ({ ...one }));
				}
				this.nameView();
				// The world moved while the panel was hidden. Whether an answer can still be put
				// back is the one thing that must never be served from what was true last time.
				await this.refreshChanges();
				// The pictures on the trail have to be in hand before the turns are drawn, or a
				// conversation reopened from the history draws its rows with no picture on them.
				await this.readPictures(this.turns);
				this.post({
					type: 'restore',
					turns: this.drawable(),
					pending: this.pending() ?? null,
					working: !!this.stream || !!live,
					task: stripOf(shownTask) ?? null,
					pulling: this.pulling,
					mode: this.mode,
					// The table itself, not just which one is on: what a mode allows is decided in
					// pure/modes.ts, and a second copy in the webview is a second answer to it.
					modes: MODES,
					expandThoughts: vscode.workspace.getConfiguration('nexusAi').get<boolean>('reasoning.expandWhileThinking', true),
					// The numbers the page scales a pasted picture against. Sent rather than written
					// down twice: the page owns the only decoder in this product and so has to do the
					// scaling, but what "too big" means is decided in `pure/images.ts` alone.
					imageLimits: { enabled: this.imagesAllowed, most: MOST_IMAGES, mostBytes: MOST_IMAGE_BYTES, mostEdge: MOST_IMAGE_EDGE, types: IMAGE_TYPES },
				});
				if (shownTask && live) {
					this.watchTask(shownTask.id);
				}
			}
				this.sendIconFont();
				this.sendUsage();
				this.sendHistory();
				await this.sendStatusAndModels();
				await this.sendAttachments();
				await this.sendDraftImages();
				await this.sendTools();
				// Whether this project can start a server is a `stat` or two, so the chip can say
				// "no server" from the first draw rather than after the first question; whether one
				// is already up - in the reader's own terminal, most often - is a probe, so it
				// arrives a moment later and the chip redraws. Detection only knocks on ports where
				// the project can start a server, so this is cheap in a folder with no app in it.
				if (this.lastDetected.servers.length === 0 && !this.lastDetected.startable) {
					const startable = this.devServers.startable();
					this.lastDetected = { servers: [], ...(startable ? { startable } : {}) };
				}
				this.sendBrowser();
				if (this.browserServer) {
					void this.devServers.detect().then(detected => {
						this.lastDetected = detected;
						this.sendBrowser();
					});
				}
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
				// The picker's cloud half sends the tab, because the one thing worth doing there is
				// connecting a service, and the library opens on its local half unless told.
				await vscode.commands.executeCommand('nexusAi.browseModels', message.tab);
				return;
			case 'dropBlueprintTarget':
				this.aimBlueprint(undefined);
				return;
			case 'chat': {
				const task = this.tasks?.taskForConversation(this.conversation);
				// Aimed at a function on the Blueprint, a message is a request for changes to it - but
				// never in a task's conversation, which is the task's to answer in its own folder.
				if (this.blueprintTarget && !task) {
					await this.blueprintTurn(message.model, message.text, this.blueprintTarget);
					return;
				}
				if (task) {
					await this.continueHere(task.id, message.text, ChatViewProvider.namedForTask(message.named ?? [], message.pinned));
					return;
				}
				await this.chat(message.model, message.text, message.attachments, message.named ?? [], scopesOf(message), undefined, undefined, message.pinned ?? []);
				return;
			}
			case 'background': {
				// A command runs in a task as well, as the prompt it stands for. Its mode and model are
				// not taken: a task is always an agent, on the model it was started with.
				const ran = await this.forTask(message.text);
				const outcome = await this.tasks?.start({ text: message.text, ...ran, named: ChatViewProvider.namedForTask(message.named ?? [], message.pinned) });
				if (!outcome) {
					this.post({ type: 'backgroundStarted', ok: false, said: 'Background tasks are not available in this window.' });
					return;
				}
				if (outcome.refused !== undefined) {
					this.post({ type: 'backgroundStarted', ok: false, said: outcome.refused });
					if (outcome.offerPanel) {
						const pressed = await vscode.window.showInformationMessage(outcome.refused, RUN_IN_PANEL);
						if (pressed === RUN_IN_PANEL) {
							await this.chat(this.model, message.text, undefined, message.named ?? [], {}, undefined, undefined, message.pinned ?? []);
						}
					}
					return;
				}
				this.post({ type: 'backgroundStarted', ok: true, said: `Started in the background: ${outcome.started.title}` });
				this.sendHistory();
				return;
			}
			case 'taskAction': {
				const task = this.tasks?.taskForConversation(this.conversation);
				if (task) {
					await this.actOnTask(task.id, message.action);
				}
				return;
			}
			case 'openTasks':
				await vscode.commands.executeCommand('nexusAi.tasks.show');
				return;
			case 'attachImage':
				await this.attachImage(message.name, message.url);
				return;
			case 'dropImage':
				this.dropImage(message.id);
				return;
			case 'openImage':
				await this.openImage(message.id);
				return;
			case 'openApp':
				await this.openApp();
				return;
			case 'stop': {
				const task = this.mirror && this.tasks?.find(this.mirror.task);
				if (task) {
					this.tasks?.stop(task.id);
					return;
				}
				this.chatAbort?.abort();
				this.settleAwaiting();
				return;
			}
			case 'pick':
				void this.sendToolsSoon();
				this.model = message.model;
				void this.context.globalState.update(CHOSEN_MODEL, message.model);
				this.describeView();
				// Whether the new model can see is worth saying now, while there is still time to
				// pick another one. Said only where something is attached; asked of the backend, so
				// it rides the `/api/show` cache and costs nothing after the first time.
				void this.sendDraftImages();
				this.sendPicker();
				this.chosenChange.fire(this.model);
				return;
			case 'insert':
				await this.insert(message.text);
				return;
			case 'retry':
				await this.retry(message.index);
				return;
			case 'findFiles': {
				// Folders ahead of files: a few rows against a dozen, and each one stands for many of them.
				const [folders, found] = await Promise.all([findFolders(message.query), findMentionable(message.query)]);
				this.post({ type: 'files', query: message.query, files: [...folders, ...found.map(one => ({ ...one, icon: this.icons.of(one.path) }))] });
				// Second, and on their own: a language server's first answer after a window opens can
				// take a second or more, and the file rows are not made to wait for it. The query goes
				// back with them, so an answer for a prefix somebody has since typed past is dropped.
				const symbols = await findSymbols(message.query);
				if (symbols.length) {
					this.post({ type: 'symbols', query: message.query, symbols });
				}
				return;
			}
			case 'findCommands': {
				// Read again each time the list opens, so a command saved a moment ago is there. Whether
				// each would get the mode it asks for is decided here, by the same rule the message is
				// sent under, so the list and the answer cannot disagree about it.
				const catalog = await this.projectCommands.catalog();
				this.post({
					type: 'commands',
					// The mode each row would actually run in, worked out by the same rule the message is
					// sent under - `atLeast` included, or the list would draw `/test` as an Edit command
					// in the one mode where it runs as an Agent.
					commands: commandRows(catalog.commands).map(row => {
						const would = modeFor(row.mode, this.mode, row.atLeast);
						// Only a row that asked for a mode is drawn with one: `modeFor(undefined, …)` answers
						// with the panel's own, and writing that back would put a mode glyph and a
						// "Runs in Agent" tooltip on every command that never asked for either.
						return { ...row, ...(row.mode && would.mode !== row.mode ? { mode: would.mode } : {}), held: would.wanted !== undefined };
					}),
					blocked: catalog.blocked,
				});
				return;
			}
			case 'newCommand':
				await this.projectCommands.create(message.name);
				return;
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
			case 'showEditGraph':
				await this.showEditGraph(message.index, message.block);
				return;
			case 'toolDecision':
				this.awaiting.get(message.call)?.(message.decision);
				return;
			case 'mcp':
				await vscode.commands.executeCommand('nexusAi.mcpServers');
				return;
			// A menu row's tooltip, drawn by the workbench beside the panel (`contrib/nexus/browser/webviewTip.ts`),
			// because the panel cannot paint past its own edge. Without that command, the panel places its own.
			case 'sideTip': {
				// Rejected where nobody registered the command, and the panel places its own from then on;
				// false where the workbench had no room beside the panel this once, and it places this one.
				const drawn = await vscode.commands.executeCommand<boolean>('nexus.webviewTip.show', { view: ChatViewProvider.viewType, top: message.top, bottom: message.bottom, text: message.text })
					.then(answer => answer === true ? 'drawn' : 'declined', () => 'missing');
				if (drawn !== 'drawn') {
					this.post({ type: 'sideTipLocal', always: drawn === 'missing' });
				}
				return;
			}
			case 'sideTipHide':
				void vscode.commands.executeCommand('nexus.webviewTip.hide').then(undefined, () => { });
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
				await this.open(message.id);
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
		// The mode the answer was written in, not the one the panel is in now. A command may run one
		// message in Edit while the panel stays in Chat, and a mode switched while an answer streams
		// must not change what becomes of the edits that answer proposed.
		const mode = modeOf(turn?.mode ?? this.mode);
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
			const one = await this.oneMoreGo(proposal, turn.model, mode.id);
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
				graphable: drawableAsGraph(one.edit.path),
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
	private async oneMoreGo(proposal: { at: number; edit: EditBlock }, model: string | undefined, mode: ModeId = this.mode): Promise<{ at: number; edit: EditBlock }> {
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
				// The answer's own mode: Chat's prompt does not teach `nexus-edit`, and a command can
				// have run this answer in Edit while the panel stayed in Chat.
				[{ role: 'system', content: promptFor(mode) }, { role: 'user', content: asked }],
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
	 * The comparisons this panel has opened, by the id it opened them under. Kept so that a change
	 * answered here can take its own drawing down and nothing else's - and so that answering a change
	 * nobody ever drew does not start the Blueprint extension up to tell it about one.
	 */
	private readonly graphed = new Map<string, NexusBlueprintApi>();

	/**
	 * One edit, applied because somebody asked for it - from the card, or from the lens in the file.
	 * Where a review is already open in the file, both halves are sitting in the buffer and the work
	 * is to drop one of them; applying the edit a second time would put the change in twice.
	 */
	private async settleOne(index: number, at: number): Promise<void> {
		// A change is answered once. Every button that reaches here is switched off the moment it is
		// pressed, but a drawing on the canvas is a second surface with its own timing, and an answer
		// arriving from one after the other has already settled would apply an edit twice - or apply
		// one that was refused.
		if (!this.stillWaiting(index, at)) {
			return;
		}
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

	/**
	 * The same change, drawn as a difference in the Blueprint graph rather than as lines of text.
	 *
	 * What goes over is the file as it would read, worked out here and written nowhere: the Blueprint
	 * needs no idea what kind of change this is or who proposed it, and works out for itself which
	 * function to draw. What comes back is only the reader's answer, which is then carried out here,
	 * through exactly the calls the card's own buttons make. The graph is a way of looking at a
	 * change and never a second place to decide about one.
	 */
	private async showEditGraph(index: number, at: number): Promise<void> {
		const turn = this.turns[index];
		const found = turn ? editsIn(turn.text).find(one => one.at === at) : undefined;
		const status = turn?.edits?.[at];
		if (!turn || !found || !status) {
			return;
		}
		// Read again after every wait rather than closed over: opening a comparison deliberately leaves
		// the card's buttons live, so the reader can answer it while the Blueprint is still starting up
		// or working the difference out. Writing the state captured here back afterwards brought a card
		// they had already discarded back to life, offering Apply again.
		const complain = (because: string) => {
			const now = this.turns[index]?.edits?.[at];
			if (now && (now.state === 'proposed' || now.state === 'held')) {
				this.markEdit(index, at, { ...now, because });
			}
		};
		const waiting = () => this.stillWaiting(index, at);

		const api = await getBlueprintApi();
		if (typeof api === 'string') {
			complain(describeBlueprintUnavailable(api));
			return;
		}
		const uri = this.edits.uriOf(found.edit.path);
		const text = await this.edits.textOfPath(found.edit.path);
		if (!uri || text === undefined) {
			// A file being made has no reading before it to compare against, which is a difference of
			// one thing rather than between two.
			complain('there is nothing to compare this against yet');
			return;
		}
		// A proposal drawn in the file is already in the buffer, so what is read there is the *after*
		// and placing the edit against it finds nothing. Turned round, the same block places against
		// the proposal and gives back the reading it replaced - which is the before. Which of the two
		// the buffer holds is not guessed at: the review says whether it put one there.
		const inFile = !!this.inlineReview.idFor(index, at);
		const block = inFile ? { ...found.edit, search: found.edit.replace, replace: found.edit.search } : found.edit;
		const placed = placeEdit(text, block);
		if (!placed.ok) {
			complain(PROBLEMS[placed.reason]);
			return;
		}
		const other = text.slice(0, placed.start) + placed.replacement + text.slice(placed.end);

		if (!waiting()) {
			return;
		}
		const id = `edit-${index}-${at}`;
		const outcome = await api.diff({
			uri: uri.toString(),
			before: inFile ? other : text,
			after: inFile ? text : other,
			label: found.edit.path,
			id,
			settled: accepted => void (accepted ? this.settleOne(index, at) : this.dropOne(index, at)),
		});
		if (outcome === 'shown') {
			// Answered while the difference was being worked out - opening one deliberately leaves the
			// card live, and this waits on a document being opened and four readings of it. Without
			// this the drawing came up for a change that had just been discarded, and Accept on it
			// went through `settleOne` and wrote an edit the reader had said no to.
			if (!waiting()) {
				await api.closeDiff(id);
				return;
			}
			this.graphed.set(id, api);
			return;
		}
		complain(describeDiffRefusal(outcome));
	}

	/** Takes a comparison of this change down, where one was ever opened for it. */
	private async closeEditGraph(index: number, at: number): Promise<void> {
		const id = `edit-${index}-${at}`;
		const api = this.graphed.get(id);
		if (!api) {
			return;
		}
		this.graphed.delete(id);
		await api.closeDiff(id);
	}

	/** Whether this change is still somebody's to answer. */
	private stillWaiting(index: number, at: number): boolean {
		const state = this.turns[index]?.edits?.[at]?.state;
		return state === 'proposed' || state === 'held';
	}

	/** Dropped from the card. A review open in the file has to be taken back out of the buffer. */
	private async dropOne(index: number, at: number): Promise<void> {
		if (!this.stillWaiting(index, at)) {
			return;
		}
		const open = this.inlineReview.idFor(index, at);
		if (open) {
			await this.inlineReview.discard(open);
			return;
		}
		this.markEdit(index, at, { state: 'discarded', because: '' });
	}

	private markEdit(index: number, at: number, what: { state: EditState | 'proposed'; because: string; loose?: boolean; graphable?: boolean }): void {
		const turn = this.turns[index];
		if (!turn) {
			return;
		}
		// Whether this file has a graph at all is a fact about the path, not about how this answer
		// went, so it is carried across rather than dropped by every caller that does not think to
		// mention it. Without this a change held back by the safety check came back answerable and
		// with no way to see it drawn.
		turn.edits = {
			...turn.edits,
			[at]: { ...what, graphable: what.graphable ?? turn.edits?.[at]?.graphable },
		};
		// Answered here, so a comparison of it drawn on the canvas is offering something that has
		// already happened. There is one place to answer for a change, and this is the moment every
		// other place showing it has to stop.
		if (what.state !== 'proposed' && what.state !== 'held') {
			void this.closeEditGraph(index, at);
		}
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
		return windowOf(this.installed.find(one => one.name === model), readAgentSettings().contextWindow);
	}

	/**
	 * Where the agent is standing, for the part of the prompt that tells it. Two folders deep and
	 * capped at 200 entries: enough for the first call to name a file that exists, small enough
	 * that a large repository does not spend the window on a directory tree.
	 *
	 * It also carries what the project says about itself, which every mode gets - hence the flag:
	 * this is asked for in Chat as well, where the listing would be a page of paths nobody can act on.
	 */
	private async surroundings(listing: boolean, rules: string, app?: string, tests?: string): Promise<Surroundings | undefined> {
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
			...(app ? { app } : {}),
			...(tests ? { tests } : {}),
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
	 * How this run checks itself, or nothing where it does not.
	 *
	 * Nothing has three causes and they are all deliberate: the reader turned it off, this mode has
	 * no way to run a command, or the model was not taught `run_command` - the loop must not run
	 * something through a tool the prompt never offered, because the trail would then show a
	 * command nobody can account for.
	 */
	private testsHook(rules: Read, agentTools: readonly ToolSpec[]): TestsHook | undefined {
		const settings = readAgentSettings();
		if (!settings.runTests || !agentTools.some(one => one.name === 'run_command')) {
			return undefined;
		}
		const chosen = this.chosenTests(rules, settings.testCommand);
		return {
			...(chosen && !noTests(chosen) ? { known: chosen } : {}),
			writeTests: settings.writeTests,
			resolve: async (signal, note) => {
				// Read again rather than closed over: the question is asked minutes after the run
				// started, and by then the answer may have arrived from somewhere else - the command
				// in the palette, or a hand-typed setting.
				const now = this.chosenTests(rules, readAgentSettings().testCommand);
				if (now) {
					return now;
				}
				if (this.testsAsked) {
					return { none: vscode.l10n.t('nothing says how this project runs its tests'), unknown: true };
				}
				note(TESTS_ASKING);
				const answer = await this.askTestCommand(rules.tests, false, signal);
				if (!answer) {
					// Dismissed: not asked again in this window, because a question that comes back on
					// every answer is one people learn to press Escape on without reading. Stopping the
					// answer is **not** dismissing the question, though - the picker is taken away by
					// the Stop - and holding that against every later question would quietly turn the
					// feature off for the rest of the window.
					if (!signal.aborted) {
						this.testsAsked = true;
					}
					return { none: vscode.l10n.t('you have not said how the tests are run'), unknown: true };
				}
				if (!signal.aborted) {
					await this.rememberTests(answer);
				}
				return answer;
			},
		};
	}

	/** The command as far as anything but a person knows it. */
	private chosenTests(rules: Read, typed: string): TestCommand | NoTests | undefined {
		// A command read out of one folder's AGENTS.md and run in another folder is the wrong
		// project's tests, reported as this change's verdict. In a multi-root workspace the rules
		// follow the open file and commands run in the first folder, so where those two differ the
		// project has not, in the only sense that matters here, said anything - and a person is
		// asked instead.
		const runsIn = vscode.workspace.workspaceFolders?.[0]?.uri.toString();
		const sameFolder = rules.root === undefined || rules.root === runsIn;
		return chooseTestCommand({
			setting: vscode.workspace.isTrusted ? typed : '',
			remembered: this.rememberedTests(),
			...(rules.tests && sameFolder ? { fromRules: rules.tests } : {}),
		});
	}

	/**
	 * What the reader answered when they were asked, per workspace.
	 *
	 * In workspace state and not in settings, which is the difference between remembering an answer
	 * and writing in somebody's repository: `.vscode/settings.json` is a checked-in file in plenty
	 * of projects - this one included - and a panel that edits it to remember a question has made a
	 * commit out of a click. `nexusAi.agent.testCommand` is there for anybody who *wants* it written
	 * down, and the palette command is the way back out of a wrong answer.
	 */
	private rememberedTests(): TestCommand | NoTests | undefined {
		return rememberedTestCommand(this.context.workspaceState.get<KeptTestCommand>(TEST_COMMAND_KEY));
	}

	private async rememberTests(answer: TestCommand | NoTests): Promise<void> {
		await this.context.workspaceState.update(TEST_COMMAND_KEY, keepTestCommand(answer));
	}

	/**
	 * How this project runs its tests, asked once.
	 *
	 * A quick pick rather than the modal every approval here uses, and the reason is the difference
	 * between the two questions: an approval is about something that is about to happen and must
	 * survive the panel being hidden, while this is a fact about the project that the reader may
	 * want to type. `ignoreFocusOut` is what keeps it standing while they go and look it up.
	 *
	 * What the project itself named is offered first, with the line it was read from underneath, so
	 * the answer to "why is it suggesting that" is on screen. Nothing is preselected: this repository
	 * names two commands, one for the extensions and one for the core, and either of them chosen for
	 * somebody would be wrong half the time - which is the whole reason there is a question here.
	 */
	private async askTestCommand(found: TestCommandsFound | undefined, forgettable = false, signal?: AbortSignal): Promise<TestCommand | NoTests | undefined> {
		type Row = vscode.QuickPickItem & { readonly command?: TestCommand; readonly none?: string; readonly forget?: boolean };
		const named: Row[] = (found?.commands ?? []).map(one => ({
			label: one.line,
			description: one.cwd ? vscode.l10n.t('from {0}, run in {1}', one.from, one.cwd) : vscode.l10n.t('from {0}', one.from),
			...(one.context ? { detail: one.context } : {}),
			command: one,
		}));
		const rest: Row[] = [
			{ label: vscode.l10n.t('This project has no tests'), description: vscode.l10n.t('nothing will be run'), none: vscode.l10n.t('you said this project has no tests') },
			...(forgettable ? [{ label: vscode.l10n.t('Forget what I answered'), description: vscode.l10n.t('go back to reading AGENTS.md'), forget: true }] : []),
		];
		const picker = vscode.window.createQuickPick<Row>();
		try {
			picker.title = vscode.l10n.t('How are this project\'s tests run?');
			picker.placeholder = named.length
				? vscode.l10n.t('Pick one, or type the command to run')
				: vscode.l10n.t('Type the command that runs the tests, for example: npm test');
			// The question is asked in the middle of an answer, and the window's focus is wherever the
			// reader put it. Left to close on focus, it would vanish the moment they looked at a file
			// to work out what to type.
			picker.ignoreFocusOut = true;
			picker.matchOnDetail = true;
			picker.items = [...named, ...rest];
			picker.onDidChangeValue(value => {
				const typed = value.trim();
				// What they are typing is the first row, so Enter runs it. Without this the only way
				// to give a command the project never names is to know that Enter on a filter that
				// matches nothing does nothing at all.
				picker.items = typed
					? [{ label: typed, description: vscode.l10n.t('run this'), command: { line: typed, from: 'you' } }, ...named, ...rest]
					: [...named, ...rest];
			});
			const chosen = await new Promise<Row | undefined>(resolve => {
				picker.onDidAccept(() => resolve(picker.selectedItems[0]));
				picker.onDidHide(() => resolve(undefined));
				// Stop takes the question with it. Left standing, it would be a picker about a run that
				// is over, and an answer to it would be remembered as though somebody had meant it now.
				if (signal) {
					if (signal.aborted) {
						resolve(undefined);
						return;
					}
					signal.addEventListener('abort', () => picker.hide(), { once: true });
				}
				picker.show();
			});
			if (!chosen) {
				return undefined;
			}
			if (chosen.forget) {
				await this.context.workspaceState.update(TEST_COMMAND_KEY, undefined);
				this.testsAsked = false;
				this.forgotTests = true;
				return undefined;
			}
			return chosen.none ? { none: chosen.none } : chosen.command;
		} finally {
			picker.dispose();
		}
	}

	/**
	 * `Nexus AI: Set the Command That Runs the Tests…`, which is the way out of a wrong answer.
	 *
	 * The same question as the one the loop asks, with what was answered before offered back for
	 * forgetting - and it says what it settled, because a command that silently does nothing
	 * visible is one people run twice.
	 */
	async setTestCommand(): Promise<void> {
		const rules = await this.projectRules();
		this.forgotTests = false;
		const answer = await this.askTestCommand(rules.tests, this.rememberedTests() !== undefined);
		if (!answer) {
			// Forgetting is an answer too, and one that leaves nothing on screen unless it says so.
			if (this.forgotTests) {
				void vscode.window.showInformationMessage(vscode.l10n.t('Nexus will read the test command out of this project again.'));
			}
			return;
		}
		await this.rememberTests(answer);
		this.testsAsked = false;
		void vscode.window.showInformationMessage(noTests(answer)
			? vscode.l10n.t('Nexus will not run tests in this project.')
			: vscode.l10n.t('Nexus will run the tests with `{0}`.', answer.line));
	}

	/**
	 * Asking about something the agent wants to do that is not on the list.
	 *
	 * A modal, and not a card in the panel, for one reason that decides it: this webview is
	 * destroyed the moment the sidebar hides it. A card asking permission would disappear with it
	 * while the loop waited on an answer that could no longer arrive. A modal belongs to the
	 * window, so hiding the panel, opening a file or switching editors all leave it standing.
	 */
	/**
	 * The same modal for the browser, in the browser's words: "Nexus Agent wants to open … in its
	 * own browser", "click the Delete button on /admin". Always is offered where the thing being
	 * agreed to is a place - an origin, or clicking in this project - and not where it is one click.
	 */
	private async askBrowser(what: string, because: string, offerAlways: boolean): Promise<Approval> {
		const always = vscode.l10n.t('Always Allow');
		const allow = vscode.l10n.t('Allow');
		const answer = await vscode.window.showWarningMessage(
			vscode.l10n.t('Nexus Agent wants to {0}', what),
			{ modal: true, detail: because ? `${because[0].toUpperCase()}${because.slice(1)}.` : undefined },
			...(offerAlways ? [allow, always] : [allow]),
		);
		if (answer === always) {
			return 'always';
		}
		return answer === allow ? 'run' : 'skip';
	}

	/**
	 * Whether a picture the agent took may go to the service answering this conversation.
	 *
	 * A local model is on this machine and the question does not arise. A connected service is
	 * asked about once per conversation, in a modal naming the service, because a screenshot of a
	 * local dashboard is the one thing the agent can take that the reader never attached.
	 */
	private async mayShowPictures(model: string): Promise<boolean> {
		const remote = splitModel(model);
		if (!remote) {
			return true;
		}
		if (this.screenshotsAllowedIn === this.conversation) {
			return true;
		}
		const service = serviceOf(remote.service)?.title ?? remote.service;
		const yes = vscode.l10n.t('Send for This Conversation');
		const answer = await vscode.window.showWarningMessage(
			vscode.l10n.t('Send screenshots of your app to {0}?', service),
			{ modal: true, detail: vscode.l10n.t('The agent took a picture of the page it is looking at. Sending it lets {0} see the page; the picture stays in the trail either way.', service) },
			yes,
		);
		if (answer === yes) {
			this.screenshotsAllowedIn = this.conversation;
			return true;
		}
		return false;
	}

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
			const was = this.model;
			this.model = defaultModel(faces, this.model) ?? '';
			if (this.model !== was) {
				this.chosenChange.fire(this.model);
			}
			void this.context.globalState.update(CHOSEN_MODEL, this.model);
			this.describeView();
			this.post({ type: 'models', models: faces, picker: pickerViews(faces, this.model), current: this.model, popular: this.popular() });
			// The list is where a published price arrives from, so the strip is worth redrawing on
			// it: before the first list there is no price for an OpenRouter model and the same
			// conversation would say it cost nothing knowable.
			this.sendUsage();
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
		this.sendPicker();
		this.chosenChange.fire(model);
	}

	/**
	 * The picker's two halves, rebuilt because the chosen model has changed.
	 *
	 * Which half the picker opens on is worked out from that model, so it goes stale the moment
	 * somebody picks something without the list itself being re-sent - which is every pick, from
	 * the panel and from the library both. Re-sending is a walk over a list of a few dozen names
	 * and no I/O, and it is cheaper than a second copy of the rule living in the webview.
	 */
	private sendPicker(): void {
		this.post({ type: 'picker', picker: pickerViews(facesOf(this.installed), this.model) });
	}

	get chosenModel(): string {
		return this.model;
	}

	/** The approval server Claude Code asks through, which a background task on it shares. */
	get approvalServer(): ApprovalServer {
		return this.approvals;
	}

	/**
	 * Every model the provider lists, in the picker's order, for the tasks window's own picker. Asked
	 * for here where the panel has not been opened yet, since the list otherwise arrives with it.
	 */
	async modelFaces(): Promise<readonly ModelFace[]> {
		await this.listedModels();
		return facesOf(this.installed);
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
		// First, because it happened first: which prompt the model was given is what everything
		// under it was read for.
		if (stream?.command) {
			steps.push(stream.command);
		}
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
		const raw = stepsDelta(turn.steps ?? [], shown);
		turn.steps = shown;
		// What is kept is the reference; what is drawn carries the bytes.
		const delta = raw?.kind === 'replace' ? { ...raw, steps: this.withPictures(raw.steps) } : raw;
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
		if (!this.mcpTools || !settings.enabled || !this.model) {
			this.post({ type: 'tools', available: false, because: '' });
			return;
		}
		const native = await this.provider.supportsTools?.(this.model) ?? false;
		const offer = await this.mcpTools.offer(this.mode, settings);
		const usable = native || settings.promptedFallback;
		const revoked = [...new Set([...this.revoked, ...offer.revoked])];
		// Only once it has somewhere to be drawn. Cleared on a post that went nowhere, a tool that
		// stopped being what the reader allowed would be dropped with nothing ever saying so.
		if (this.view) {
			this.revoked = [];
		}
		this.post({
			type: 'tools',
			available: usable,
			because: usable ? '' : `${this.model} cannot be handed tools.`,
			// What is connected, and whether this mode calls it, are two different questions. Asked
			// as one, a mode that offers no tools tells somebody with a server running to connect a
			// server. The reason is written here rather than in the panel, like every other sentence
			// the panel shows: Plan and Agent are both given no tools and it is not for the same
			// reason, and a panel deciding that itself is a second copy of the rule.
			connected: this.mcpTools.connectedTools().length,
			withheld: whyNoTools(this.mode),
			servers: new Set(offer.all.map(one => one.serverName)).size,
			count: offer.all.length,
			tokens: offer.selection.tokens,
			budget: offer.selection.budget,
			deferred: offer.selection.deferred.map(one => one.name),
			revoked,
			native,
		});
	}

	// --- pictures ---------------------------------------------------------------------------------

	/**
	 * Read once, and the folder tidied while we are there.
	 *
	 * Lazy rather than at activation because a reader who never attaches an image should never pay
	 * a directory listing for the feature. Everything that touches a picture goes through here
	 * first, so the sweep has happened before anything can be looked up or kept.
	 */
	private picturesReady(): Promise<void> {
		this.loadingPictures ??= (async () => {
			await this.pictureStore.load();
			await this.pictureStore.sweep(this.heldPictures());
		})();
		return this.loadingPictures;
	}

	/**
	 * Every picture anything can still reach: the remembered conversations, the one on screen, and
	 * whatever is sitting in the composer unsent.
	 *
	 * All three, because the sweep deletes what is not in here. The conversation on screen is not in
	 * the remembered list until it is written down, so leaving it out would delete the pictures of
	 * the question being asked right now.
	 */
	private heldPictures(): Set<string> {
		const held = new Set<string>();
		// A turn holds pictures in two places: the ones the reader attached, and the ones the
		// agent's browser took, by reference on the trail's rows. Both are held, or the sweep on
		// the next start takes the second kind with it.
		const hold = (turn: Turn) => {
			for (const image of turn.images ?? []) {
				held.add(image.id);
			}
			for (const step of turn.steps ?? []) {
				if (step.image) {
					held.add(step.image.id);
				}
			}
		};
		for (const conversation of this.conversationStore.list()) {
			conversation.turns.forEach(hold);
		}
		this.turns.forEach(hold);
		for (const image of this.draftImages) {
			held.add(image.id);
		}
		return held;
	}

	/** The bytes for every picture on these turns, into the cache the history is resolved against. */
	private async readPictures(turns: readonly Turn[]): Promise<void> {
		const wanted: AttachedImage[] = turns.flatMap(turn => [
			...(turn.images ?? []),
			...(turn.steps ?? []).flatMap(step => step.image ? [{ id: step.image.id, mediaType: step.image.mediaType as AttachedImage['mediaType'], name: 'page', bytes: 0 }] : []),
		]).filter(one => !this.pictures.has(one.id));
		if (wanted.length === 0) {
			return;
		}
		await this.picturesReady();
		for (const image of wanted) {
			const found = await this.pictureStore.read(image);
			if (found) {
				this.pictures.set(image.id, found);
			}
		}
	}

	/**
	 * Takes a picture off the composer's hands.
	 *
	 * The bytes arrive as a data URL because that is what a canvas produces and the webview is the
	 * only place with a decoder - so the scaling happens there, against limits this side sent it,
	 * and what arrives here is already within them. They are checked again anyway: `refuseImage` is
	 * the one place that decides, and a check that lives only in the drawing layer is a check.
	 *
	 * A refusal is said out loud. The alternative - an image quietly not attached, with the question
	 * sent as though it had been - is the failure this whole feature has to avoid.
	 */
	private async attachImage(name: string, url: string): Promise<void> {
		if (!this.imagesAllowed) {
			// The page hides the button and drops a paste when this is off, so reaching here means
			// the setting changed under an open panel. Said rather than ignored.
			this.post({ type: 'imageRefused', because: vscode.l10n.t('Attaching images is turned off in settings (nexusAi.images.enabled).') });
			return;
		}
		const payload = base64From(url);
		const bytes = payload ? Buffer.from(payload, 'base64') : undefined;
		// What the page said it was is not consulted. That string is whatever the operating system
		// handed the clipboard, and a `.png` that is really a JPEG is a flat 400 from Anthropic
		// naming a field the reader has never heard of. The first bytes of the file are the only
		// thing that has to be true, so they are what decides.
		const mediaType = bytes ? mediaTypeOf(bytes) : undefined;
		if (!payload || !bytes || !mediaType) {
			// The same sentence `refuseImage` gives for a type it does not know, from the same place.
			// Two spellings of one refusal is two answers to "what may I attach".
			this.post({ type: 'imageRefused', because: NOT_AN_IMAGE });
			return;
		}
		const image: ChatImage = { mediaType, data: payload };
		await this.picturesReady();
		const id = this.pictureStore.idFor(image);
		// The same picture twice is one picture. Pasting it again is not a request for two copies of
		// it, and a model handed the same screenshot twice answers about it twice.
		//
		// Settled *before* the limits are checked, and that order matters: asked the other way
		// round, re-pasting a picture the question already carries is refused for being one too
		// many - a refusal about a change that was never going to happen.
		if (this.draftImages.some(one => one.id === id)) {
			// The bytes go back in hand even though the chip is already there. After a reopen whose
			// copy could not be read, that chip is drawn as "no longer here" and re-pasting the
			// same picture is exactly how a reader fixes it - which only works if this line runs.
			this.pictures.set(id, image);
			await this.sendDraftImages();
			return;
		}
		// Decided before anything is written. Keeping first and refusing after leaves a blob on disk
		// for every picture that was too big or one too many, and the sweep that would collect it
		// has already run for this session.
		const because = refuseImage({ mediaType, bytes: bytes.length }, this.draftImages.length,
			this.draftImages.reduce((total, one) => total + one.bytes, 0));
		if (because) {
			this.post({ type: 'imageRefused', because });
			return;
		}
		const kept = await this.pictureStore.keep(image, name);
		this.pictures.set(kept.id, image);
		this.draftImages = [...this.draftImages, kept];
		await this.sendDraftImages();
	}

	private dropImage(id: string): void {
		this.draftImages = this.draftImages.filter(one => one.id !== id);
		void this.sendDraftImages();
	}

	/**
	 * What the composer is holding, drawn from here so a view rebuilt by the sidebar hiding it gets
	 * its pictures back - the same reason the transcript lives here and not in the webview.
	 *
	 * Whether the chosen model can look at them travels with the list, because that is the moment it
	 * is worth knowing: after the question has gone out it is too late to pick another model, and
	 * before anything is attached it is not news.
	 */
	private async sendDraftImages(): Promise<void> {
		// Numbered, because this suspends. `blindTo` can be a round trip and, on the refusal path,
		// twenty of them - so two removals in quick succession finish out of order and the earlier
		// post lands last, putting a chip the reader just removed back on screen while
		// `draftImages` no longer holds it. A panel and an extension disagreeing about what is
		// attached is the one thing this split exists to prevent.
		const mine = ++this.draftPost;
		const blind = await this.blindTo(this.model, this.draftImages.length);
		if (mine !== this.draftPost) {
			return;
		}
		this.post({
			type: 'draftImages',
			images: this.draftImages.map(one => ({ ...one, url: this.urlFor(one), size: megabytes(one.bytes) })),
			blind,
		});
	}

	/** The picture as a page can draw it, or nothing where the copy is gone. */
	private urlFor(image: AttachedImage): string | undefined {
		const found = this.pictures.get(image.id);
		return found ? dataUrl(found) : undefined;
	}

	/**
	 * Why this model cannot be asked about a picture, or nothing.
	 *
	 * Asked of the backend rather than read off the name: `gemma3` sees and `gemma2` does not, and
	 * they are one character apart. A backend that does not answer the question at all is treated as
	 * unable, which costs a refusal a reader can act on rather than the backend's own - measured on
	 * Ollama 0.32.15, that is HTTP 400 "Multimodal data provided, but model does not support
	 * multimodal requests", which is true and names nothing to do about it.
	 */
	private async canSee(model: string): Promise<boolean> {
		if (!model) {
			return true;
		}
		try {
			const can = await this.provider.supportsVision?.(model) === true;
			// Remembered for the chip, which says in a sentence whether this model sees the
			// pictures the agent takes - a fact worth a line, not worth a request per redraw.
			this.seeing.set(model, can);
			return can;
		} catch {
			// The backend could not be asked. Nothing is claimed either way and the question goes
			// out: a service that cannot read the picture says so in its own words, which is better
			// than a refusal invented here out of a failed lookup.
			return true;
		}
	}

	private async blindTo(model: string, count: number): Promise<string | undefined> {
		if (!model || count === 0 || await this.canSee(model)) {
			return undefined;
		}
		return cannotSee(model, count, this.installed.find(one => one.name === model)?.remote === true, await this.othersThatSee(model));
	}

	/**
	 * Which installed models would have been able to read the picture.
	 *
	 * Asked of the backend, one model at a time, and not read off the names. Reading the names is
	 * what this did first, from the same `faceOf` the picker draws with, and it does not work: that
	 * pattern matches `llava` and `moondream` and matches neither `gemma3` nor `qwen2.5vl` - which
	 * are two of the three models the fallback sentence tells the reader to go and install. A reader
	 * with `gemma3` already on disk was told to download it.
	 *
	 * And no widening of the pattern fixes it, which is why this asks instead: `gemma3:4b` reads
	 * pictures and `gemma3:270m` cannot, so the tag decides and the family says nothing.
	 *
	 * Only local models are asked. The remote wires answer `true` for everything - they have nothing
	 * to ask - so including them would list an account's entire catalogue as the suggestion. This is
	 * on the refusal path alone, behind the `/api/show` cache, and capped: a machine with a hundred
	 * models is not worth a hundred round trips to word one sentence.
	 */
	private async othersThatSee(besides: string): Promise<string[]> {
		const asking = this.installed.filter(one => !one.remote && one.name !== besides).slice(0, MOST_MODELS_ASKED);
		const seeing: string[] = [];
		for (const one of asking) {
			try {
				if (await this.provider.supportsVision?.(one.name)) {
					seeing.push(one.name);
				}
			} catch {
				// Not reachable, or the server would not say. It contributes nothing to the sentence.
			}
		}
		return seeing;
	}

	/**
	 * Whether a picture may be attached at all.
	 *
	 * There is a switch for this and not for every gesture in the panel, because this is the one
	 * that sends bytes somewhere. With a service connected in the Cloud tab an attached image is
	 * uploaded like any other part of the question, and a workspace where a screenshot must not
	 * leave the machine needs a way to say so that does not depend on nobody pressing Ctrl+V.
	 */
	private get imagesAllowed(): boolean {
		return vscode.workspace.getConfiguration('nexusAi').get<boolean>('images.enabled', true);
	}

	private showsReasoning(): boolean {
		return vscode.workspace.getConfiguration('nexusAi').get<boolean>('reasoning.show', true);
	}

	/**
	 * What the active terminal has been doing, as the model will read it.
	 *
	 * Read at the moment the question is asked rather than when the pill was typed, which is the
	 * same rule `placeEdit` follows about a file: what the reader means by "the terminal" is what
	 * is in it now. It follows that a retry re-reads too, so retrying a question about a test run
	 * asks about the run that is there now - which is nearly always what somebody retrying wants.
	 */
	private terminalBlock(budget: number): string | undefined {
		const commands = this.terminals?.forTerminal() ?? [];
		if (commands.length === 0) {
			return undefined;
		}
		return describeTerminal(commands, Math.floor(budget * TERMINAL_SHARE));
	}

	/**
	 * What the editor is showing as wrong, as the model will read it - `@problems` in the composer.
	 *
	 * Errors and warnings, fitted to their share, with the lines around the ones that will actually
	 * be sent: quoting the code around every problem in the workspace would open every file that has
	 * one, to throw nearly all of it away. With nothing to show it still says so, because "there are
	 * no problems" is the answer to the question somebody asked, and a model handed nothing answers
	 * about problems it imagined.
	 */
	private async problemsBlock(budget: number): Promise<string> {
		// Every folder of the workspace, not only the one the agent writes to: this is what is on screen.
		const shown = this.problems.everywhere();
		const serious = worthRaising(shown.problems);
		const quoted = await this.problems.withContext(serious.slice(0, MOST_PROBLEMS), shown.where);
		return describeProblemsWithin([...quoted, ...serious.slice(MOST_PROBLEMS)], Math.floor(budget * PROBLEMS_SHARE));
	}

	/**
	 * What the reader has changed since the last commit, as the model will read it - `@git` in the
	 * composer, or a review asked for from Source Control. Read when the question is sent, for the
	 * terminal's reason, so a retry after committing half of it asks about the half that is left.
	 * Where there is no repository to read, why - which is the reader's to fix.
	 */
	private async gitBlock(budget: number): Promise<{ text?: string; why?: string }> {
		if (!this.git) {
			return { why: vscode.l10n.t('No git repository is open in this window.') };
		}
		const read = await this.git.describeChanges(Math.floor(budget * GIT_SHARE));
		return read.ok ? { text: read.found } : { why: read.why };
	}

	/**
	 * What `@web` found, fitted to its share, or why nothing was searched.
	 *
	 * With no search engine connected nothing is sent anywhere: the pill says so, as an unread pill
	 * does, and points at where one is connected. The question is not held up for a search that
	 * fails either - an engine that is down is a sentence on screen, not an error in place of the
	 * answer.
	 */
	private async webBlock(question: string, budget: number, stop: AbortSignal): Promise<{ text?: string; sources?: string[]; why?: string; unconnected?: boolean }> {
		const searcher = this.webSearch();
		if (!searcher) {
			return { why: vscode.l10n.t('@web needs a search engine, and none is connected. Connect one in the Cloud tab of the model library; until then nothing is searched.'), unconnected: true };
		}
		const query = webQueryOf(question);
		if (!query) {
			return { why: vscode.l10n.t('There was nothing to search the web for: the question is only code or the pill itself.') };
		}
		try {
			// Stop, or a newer question, ends the search and the pages it is reading, not only the wait.
			const found = await searcher.search(query, AbortSignal.any([stop, AbortSignal.timeout(WEB_MS)]));
			return { text: webBlock(found, Math.floor(budget * WEB_SHARE)), sources: sourcesOf(found) };
		} catch (error) {
			if (stop.aborted) {
				return {};
			}
			return { why: vscode.l10n.t('The web search did not answer: {0}', error instanceof Error ? error.message : String(error)) };
		}
	}

	/**
	 * A review of everything changed since the last commit, asked from Source Control.
	 *
	 * Through the project's `/review` - the built-in, or the project's own where it has one - with the
	 * changes attached as `@git` attaches them, and always in Chat: a review is somebody reading, and a
	 * model in Agent mode asked to review goes and changes what it was shown. Nothing is asked where
	 * nothing has changed, since the answer to that is one sentence the reader can have now.
	 */
	async reviewChanges(): Promise<void> {
		const changed = await this.git?.anythingChanged();
		if (!changed?.ok) {
			void vscode.window.showInformationMessage(changed?.why ?? vscode.l10n.t('No git repository is open in this window.'));
			return;
		}
		if (!changed.found) {
			void vscode.window.showInformationMessage(vscode.l10n.t('Nothing has changed since the last commit, so there is nothing to review.'));
			return;
		}
		await this.ask('/review the changes since the last commit', { scopes: { git: true }, mode: 'chat' });
	}

	/**
	 * A question put to the panel from somewhere else in the editor.
	 *
	 * The terminal commands, Explain This, a task handed to the panel, the lightbulb's Explain with
	 * Nexus AI and Review My Changes all come through here rather than through a second path of their
	 * own, so that everything the panel does with a question goes on holding: it is drawn in the
	 * transcript, it gets a checkpoint, it can be retried, and the trail names what was read.
	 * `attachments` is left undefined on purpose - there is no composer state to carry, so what the
	 * editor is offering is what it offers.
	 *
	 * `scopes` is what a pill would have asked to have read - the terminal for the terminal commands,
	 * the changes for a review - as the one record `chat()` takes, so a question from here reads them
	 * through the same path a typed `@terminal` or `@git` does, and a retry reads them again.
	 *
	 * `mode` is for a question that has to be answered in one mode whatever the panel is in: an
	 * explanation asked from the lightbulb is a question about a problem, and in Agent mode a model
	 * asked about a problem goes and fixes it. It is kept on the question, so asking again asks in it
	 * again.
	 */
	async ask(question: string, options: { scopes?: Scopes; pinned?: readonly Pinned[]; mode?: ModeId } = {}): Promise<void> {
		// Revealing the panel is a courtesy and asking the question is the job, so a failure to
		// reveal must not take the question with it. `<viewId>.focus` is minted by the workbench
		// rather than registered here, and a question that vanished because a *view* would not come
		// forward is a bug with nothing on screen to explain it - the transcript is the extension's
		// own, so the answer is waiting whenever the panel is next opened either way.
		try {
			await vscode.commands.executeCommand('nexusAi.chat.focus');
		} catch {
			// Left where it is. The answer lands in the transcript regardless.
		}
		// `chat()` opens by aborting whatever is in flight, which is right when the reader typed the
		// next question themselves and wrong when a command fired from the palette. The composer has
		// refused to send while an answer streams since it was written; this is the same refusal for
		// the surface that does not go through the composer.
		if (this.stream) {
			void vscode.window.showInformationMessage(
				vscode.l10n.t('Nexus AI is still answering. Wait for it to finish, or press Stop in the panel.'));
			return;
		}
		// The composer has refused to send without a model since it was written; this surface did
		// not, and on a fresh install it drew a question and then an error from the backend. The
		// list is asked for first because the panel may only just have been revealed, and until it
		// has answered `ready` nothing here has been told what is installed.
		if (!this.model) {
			await this.sendStatusAndModels();
		}
		if (!this.model) {
			void vscode.window.showInformationMessage(this.installed.length
				? vscode.l10n.t('Choose a model in the Nexus AI panel first.')
				: vscode.l10n.t('Install a model first. Open the Nexus AI panel to browse them.'));
			return;
		}
		// An empty list of pictures rather than none at all, and the difference is the whole point.
		// `chat()` reads "no pictures handed in" as "take whatever the composer is holding, and
		// clear it" - which is right for a question somebody typed there, and wrong for one fired
		// from the palette: a screenshot staged for the half-written question would be swallowed by
		// a question about the terminal and cleared out of the composer on the way. Handing in an
		// empty list takes none and leaves the draft alone.
		await this.chat(this.model, question, undefined, [], scopesOf(options.scopes), [], undefined, options.pinned ?? [], options.mode);
	}

	/**
	 * Aims the conversation at a function on the Blueprint: the canvas's Ask AI and the palette's
	 * Change This Function come here. Nothing is asked yet - the reader says what they want in the
	 * panel, in the composer they already know, to whichever model the panel has chosen.
	 */
	async aimAtBlueprint(target?: ChangeTarget): Promise<void> {
		const found = await targetFor(target);
		if (typeof found === 'string') {
			void vscode.window.showInformationMessage(found);
			return;
		}
		// A task's conversation is the task's; aiming it at a function would send the next message
		// past the task. A new conversation is started for it instead.
		if (this.tasks?.taskForConversation(this.conversation)) {
			this.newChat();
		}
		this.aimBlueprint(found);
		try {
			await vscode.commands.executeCommand('nexusAi.chat.focus');
		} catch {
			// The chip is waiting whenever the panel is next opened.
		}
		this.post({ type: 'blueprintTarget', target: { name: found.name, path: found.path }, focus: true });
	}

	private aimBlueprint(target: BlueprintTarget | undefined): void {
		this.blueprintTarget = target;
		this.post({ type: 'blueprintTarget', target: target && { name: target.name, path: target.path } });
	}

	/**
	 * A request for changes to the function the conversation is aimed at. It is a turn like any
	 * other - drawn in the transcript, stoppable, kept with the conversation - whose answer is a
	 * set of proposals put on the canvas for review, with the same list written here. The model is
	 * the panel's, local or connected, because asking in the panel means asking the model it shows.
	 */
	private async blueprintTurn(model: string, text: string, target: BlueprintTarget): Promise<void> {
		this.chatAbort?.abort();
		this.settleAwaiting();
		this.stopStream();
		const abort = new AbortController();
		this.chatAbort = abort;
		const run = ++this.run;
		if (!text.trim()) {
			void vscode.window.showInformationMessage(vscode.l10n.t('Say what to change in {0}.', target.name));
			return;
		}
		const question: Turn = { role: 'user', text, named: [], id: newId(), blueprint: target };
		this.turns.push(question);
		this.turns.push({ role: 'assistant', text: '', model, of: question.id, mode: this.mode });
		const answerIndex = this.turns.length - 1;
		this.nameView();
		this.post({ type: 'begin', text, model, images: [] });
		this.stream = { raw: '', reply: '', thought: '', blocks: [], tools: [], askedAt: Date.now(), model };
		this.sendSteps(answerIndex, [readingStep()]);

		let outcome: Awaited<ReturnType<typeof proposeChanges>>;
		try {
			outcome = await proposeChanges(this.provider, model, target, text, abort.signal);
		} catch (error) {
			outcome = { ok: false, reason: error instanceof Error ? error.message : String(error) };
		}
		if (run !== this.run) {
			return;
		}
		const cancelled = abort.signal.aborted;
		const reply = cancelled ? '' : outcome.ok ? describeProposal(target.name, outcome.verdicts, outcome.unresolved) : outcome.reason;
		const answer = this.turns[answerIndex];
		if (answer?.role === 'assistant') {
			answer.text = reply;
			answer.stopped = cancelled;
		}
		this.stopStream();
		this.post({ type: 'delta', kind: 'replace', from: 0, blocks: blocksFrom(reply, { final: true }) });
		this.sendSteps(answerIndex, []);
		// Ended the way every answer ends, so the panel stops working and draws the foot under it.
		const ended = { type: 'done' as const, text: reply, cancelled, usage: answer ? this.usageLine(answer) : undefined };
		this.post(ended);
		this.sendUsage();
		// A follow-up in ordinary chat is answered by a model that otherwise knows nothing of this.
		this.history.push({ role: 'user', content: blueprintAsked(text, target.name) });
		if (reply) {
			this.history.push({ role: 'assistant', content: reply });
		}
		this.remember();
		this.sendHistory();
	}

	/**
	 * The editor the reader was last in.
	 *
	 * `activeTextEditor` is the right answer while they are in one and the wrong answer the moment
	 * they are not: a command run from the palette runs with the composer focused, and one run from
	 * the file tree runs with the tree focused. The panel already follows this for the context chips,
	 * which is why there is something here to fall back on.
	 */
	get lastTextEditor(): vscode.TextEditor | undefined {
		return vscode.window.activeTextEditor ?? this.lastEditor;
	}

	/**
	 * Something in the editor put in the composer, and nothing sent.
	 *
	 * The panel is revealed and then handed the pills, in that order and not the other way round:
	 * `post()` is a no-op with no view, and a view that exists has still not attached its listener
	 * until it has said `ready` - so what cannot be handed over now waits in `staged` and goes over
	 * the moment one does. Adding to the chat with the panel closed is the ordinary case, not the
	 * edge one.
	 */
	async stage(parts: readonly Pinned[]): Promise<void> {
		if (parts.length === 0) {
			return;
		}
		for (const one of parts) {
			if (!this.staged.some(already => samePinned(already, one))) {
				this.staged.push(one);
			}
		}
		try {
			await vscode.commands.executeCommand('nexusAi.chat.focus');
		} catch {
			// The view would not come forward. What was pointed at is still waiting in `staged`, and
			// goes into the composer whenever the panel is next opened.
		}
		this.flushStaged();
	}

	/** Handed over once and taken off the queue, because two of the same pill is not one pill. */
	private flushStaged(): void {
		if (this.staged.length === 0 || !this.view || this.readyView !== this.view) {
			return;
		}
		const parts = this.staged;
		this.staged = [];
		// The icon travels with the pill, exactly as it does for a row of the `@` list: what the file
		// tree draws is something only this side knows, and a pill that had to ask for it afterwards
		// wore the letters of its extension until the answer came back - `refreshIcons` runs when the
		// icon font arrives and not when a pill does, so for a pill staged after that it never came.
		this.post({ type: 'stage', parts: parts.map(one => ({ ...one, icon: one.folder ? undefined : this.icons.of(one.path) })) });
	}

	/** A selection explained, which is the one entry in the menu that asks rather than stages. */
	async askAboutSelection(one: Pinned): Promise<void> {
		await this.ask(explainQuestion(one), { pinned: [one] });
	}

	/**
	 * "Explain what that printed" and "fix it", from the palette or the terminal's own menu.
	 *
	 * Which command it is about is worked out here rather than asked: `fix` is about the last one
	 * that *failed*, because that is what the word means, and `explain` is about the last one that
	 * finished, because somebody asking what happened is asking about what just happened. Where
	 * there is no such command the reason is said - and it is the watcher's sentence, since "shell
	 * integration is not active" and "nothing has run" look identical from here and only one of
	 * them is the reader's to fix.
	 */
	async askAboutTerminal(intent: 'explain' | 'fix'): Promise<void> {
		const commands = this.terminals?.forTerminal() ?? [];
		const one = intent === 'fix' ? lastFailure(commands) : lastFinished(commands);
		if (!one) {
			const why = this.terminals?.why()
				?? (intent === 'fix'
					? vscode.l10n.t('Nothing has failed in this terminal.')
					: vscode.l10n.t('Nothing has finished running in this terminal yet.'));
			void vscode.window.showInformationMessage(why);
			return;
		}
		// Only the sentence is taken from here. The transcript travels the ordinary way, through
		// the same `terminal` flag `@terminal` sets, so there is one path into the prompt and not
		// two - and the trail says "the terminal" either way.
		await this.ask(questionAbout(one, intent), { scopes: { terminal: true } });
	}

	/**
	 * The one place a question becomes a turn.
	 *
	 * `scopes` is what the reader asked to have read that is not a file - the codebase, the terminal,
	 * the problems - as one record rather than a boolean each, so a caller that counts arguments
	 * cannot hand one the value meant for another. `replaying` hands back the pictures a retry is
	 * repeating, and `pinned` is one record and not two lists for the same reason. `askedIn` is the
	 * mode a question from elsewhere has to be answered in whatever the panel is in; a retry finds it
	 * on the question it is repeating.
	 */
	private async chat(model: string, text: string, attachments: readonly string[] | undefined, named: readonly string[] = [], scopes: Scopes = {}, replaying?: readonly AttachedImage[], again?: Turn, pinned: readonly Pinned[] = [], askedIn?: ModeId): Promise<void> {
		this.chatAbort?.abort();
		this.settleAwaiting();
		this.stopStream();
		this.chatAbort = new AbortController();
		const run = ++this.run;

		// A message that runs one of the project's commands is worked out before anything else,
		// because it decides three things everything below reads: what the model is sent, in which
		// mode, and on which model. What was typed stays what the transcript shows. A message that
		// does not start with `/` costs nothing here.
		const invoked = await this.projectCommands.resolve(text, this.mode, model, () => this.listedModels());
		if (run !== this.run) {
			return;
		}
		// A retry of a command whose file has since gone: asked again with what it said last time,
		// and said so, rather than as a bare `/name` that now means nothing to the model.
		const gone = !invoked && again?.command && again.said ? { ...again.command, said: again.said } : undefined;
		const answerIn = askedIn ?? again?.askedIn;
		const mode = invoked?.mode ?? answerIn ?? this.mode;
		const expanded = invoked?.said ?? gone?.said ?? text;
		model = invoked?.model ?? model;
		// And a retry whose command now answers from somewhere else - the project's file deleted and
		// the built-in of the same name taking over - runs what is there now, and says it is not the
		// prompt it ran last time.
		const moved = invoked && again?.command && again.command.from !== invoked.from ? movedNote(invoked.name, again.command.from, invoked.from) : undefined;
		const notes = invoked ? [...invocationNotes(invoked, mode, model), ...(moved ? [moved] : [])] : gone ? [goneNote(gone.name, gone.from)] : [];
		const ran = invoked ?? gone;

		// The exchange is drawn before the context is gathered, not after. Gathering asks two other
		// extensions and is allowed up to a second and a half; a panel that drew nothing until it
		// finished would look, for that second and a half, like it had swallowed the question.
		// It is created here rather than optimistically in the panel so there is one author of what
		// the conversation is: two transcripts agree until the first retry, and then disagree in a
		// way nobody can see.
		// Taken off the composer here rather than sent up with the message: the extension owns them,
		// exactly as it owns the transcript, so a view destroyed by the sidebar hiding it cannot lose
		// them and cannot disagree with what was sent.
		// A retry hands its own pictures in; everything else takes what the composer is holding, and
		// clears it in the same breath so the next question does not carry the last one's screenshot.
		const pictures = replaying ? [...replaying] : this.draftImages;
		if (!replaying) {
			this.draftImages = [];
			void this.sendDraftImages();
		}
		const question: Turn = {
			role: 'user', text, asked: attachments, named, ...scopes, id: newId(),
			...(pinned.length ? { pinned } : {}),
			...(answerIn ? { askedIn: answerIn } : {}),
			...(pictures.length ? { images: pictures } : {}),
			...(ran ? { command: { name: ran.name, from: ran.from, ...(notes.length ? { note: notes.join(' ') } : {}) }, said: expanded } : {}),
		};
		this.turns.push(question);
		this.turns.push({ role: 'assistant', text: '', model, of: question.id, mode });
		// Opened here and never closed: a change held for review may be applied ten minutes and two
		// questions later, and it still belongs to the turn that proposed it. Nothing is written
		// down until a file is actually touched.
		this.checkpoints.begin(this.conversation, question.id!, titleOf(text));
		this.nameView();
		this.post({ type: 'begin', text, model, images: pictures.map(one => ({ ...one, url: this.urlFor(one), size: megabytes(one.bytes) })), command: question.command });
		const askedAt = Date.now();
		this.stream = { raw: '', reply: '', thought: '', blocks: [], tools: [], askedAt, model };
		const answerIndex = this.turns.length - 1;
		this.sendSteps(answerIndex, [readingStep()]);

		const budget = contextBudget(vscode.workspace.getConfiguration('nexusAi').get<number>('context.maxChars', 24000), this.remoteWindowOf(model));
		// Always asked, even with every chip dropped and nothing open: the question itself may name
		// the file it is about, and that is not something the editor offered - it is something the
		// reader wrote.
		const fromTerminal = scopes.terminal ? this.terminalBlock(budget) : undefined;
		// A pill the reader placed on purpose that contributes nothing has to say so. Without this
		// the message went out with no terminal content, nothing in the trail, and a model
		// answering from memory about a terminal it was never shown - which is the exact failure
		// `why()` exists to prevent, and it was being asked by only one of the three surfaces.
		if (scopes.terminal && !fromTerminal) {
			void vscode.window.showInformationMessage(
				this.terminals?.why() ?? vscode.l10n.t('There is nothing in the terminal to read yet.'));
		}
		// The command's own prompt is read for file names - a command that says "follow the helpers in
		// src/test/fixtures.ts" gets that file - but not its frame, which names the command's own file,
		// and a workspace search is for what was typed after it.
		// Read now, not when the pill was typed, for the terminal's reason: the problems somebody means
		// are the ones on screen when they press Enter, and a retry asks about the ones there then.
		const fromProblems = scopes.problems ? await this.problemsBlock(budget) : undefined;
		// Read now for the same reason, and where there is nothing to read from - no repository, git
		// turned off, a workspace not trusted - said, and named on the message as not read, the rule
		// every pill follows. "Nothing has changed" is not that: it is sent, since it is an answer.
		const fromGit = scopes.git ? await this.gitBlock(budget) : undefined;
		if (fromGit?.why) {
			void vscode.window.showInformationMessage(fromGit.why);
		}
		// Searched now, with the question as it was sent. With nothing connected this returns at
		// once with the reason and no request is made: the gate is `webSearch()`, nothing else.
		const fromWeb = scopes.web ? await this.webBlock(invoked?.request ?? text, budget, this.chatAbort.signal) : undefined;
		if (fromWeb?.why) {
			// Where nothing is connected the toast leads to where one is: the Cloud tab, opened on it.
			const connect = fromWeb.unconnected ? vscode.l10n.t('Open the Cloud Tab') : undefined;
			void vscode.window.showInformationMessage(fromWeb.why, ...(connect ? [connect] : [])).then(chosen => {
				if (chosen && chosen === connect) {
					void vscode.commands.executeCommand('nexusAi.browseModels', 'cloud');
				}
			});
		}
		if (run !== this.run || !this.stream) {
			return;
		}
		const context = await gatherContext(budget, attachments, invoked?.request ?? text, named, scopes.codebase ? this.index : undefined, fromTerminal, invoked?.args, pinned, { problems: fromProblems, docs: scopes.docs ? this.docs : undefined, git: fromGit?.text, web: fromWeb?.text ? { text: fromWeb.text, sources: fromWeb.sources ?? [] } : undefined });
		// In that moment the reader may have asked something else or started a new chat, and this
		// question is no longer the question.
		if (run !== this.run || !this.stream) {
			return;
		}
		// Said out loud rather than left to be guessed at: an assistant that quietly reads more than
		// you offered it is one you stop trusting.
		question.attached = context?.included ?? [];
		question.left = context?.dropped ?? [];
		// A pill the reader placed on purpose that contributed nothing has to say so, and "did not
		// fit" is the wrong sentence for a file that is not there any more. Same rule the terminal
		// pill already follows a few lines up; this is the surface that was still missing it.
		question.unread = [...(context?.unread ?? []), ...(fromGit?.why ? ['the changes'] : []), ...(fromWeb?.why ? ['the web'] : [])];
		// `@docs` that found nothing says why where the reason is the reader's to fix - nothing
		// installed, no package.json - as `@terminal` does. A question that simply matched none of
		// the documentation is already said on the message, as "nothing was read from the docs".
		if (scopes.docs && !context?.docHits?.length) {
			void this.docs?.why().then(why => why && vscode.window.showInformationMessage(why));
		}
		this.post({ type: 'attached', included: question.attached, dropped: question.left, unread: question.unread });
		// Read here rather than where the system prompt is built, so a file that is being followed is
		// named on the trail beside everything else that was read for this question.
		const rules = await this.projectRules();
		if (run !== this.run || !this.stream) {
			return;
		}
		this.stream.rules = rules.blocked ? untrustedStep(rules.dropped) : rulesStep(rules.files, rules.dropped);
		this.stream.command = ran ? commandStep({ name: ran.name, from: ran.from, mode: modeOf(mode).label, notes }) : undefined;
		this.stream.context = gatherStep({
			included: question.attached,
			dropped: question.left,
			searched: context?.searched ?? 0,
			hits: context?.hits,
			docHits: context?.docHits,
			webSources: context?.webSources,
			rung: context?.rung ? describeRung(context.rung, 0, 0) : undefined,
		}, Date.now() - askedAt);
		this.sendSteps(answerIndex, this.stepsFor(splitReasoning(this.stream.raw)));

		// Agent mode drives its own loop with its own tools, taught as tags; every other mode goes
		// through `converse` with the MCP tools. The two are kept apart on purpose - a model handed
		// both protocols in one prompt writes one inside the other.
		const working = modeOf(mode).tools === true;
		const offered = await this.offerTools(model, mode);
		if (run !== this.run || !this.stream) {
			return;
		}
		// Agent mode is taught one protocol, and a server's tools are taught in it rather than
		// beside it: a model handed two protocols in one prompt writes one inside the other. So the
		// seven built-in tools and the connected ones become one list, and the prompt that teaches it,
		// the parser that reads it back and the runner that answers it are all given that same list.
		// Where the app is running, worked out once per question and read by three things that must
		// agree: which browser tools are taught, the paragraph the prompt says about the app, and
		// the executor's idea of which addresses are the reader's own. Asked before the tools are
		// listed, because a prompt that names a server the tool list does not offer is the drift
		// the wiring tests exist to prevent. Only Agent asks; the other modes have no page tools.
		const looks = working && this.browserTools ? await this.canSee(model) : false;
		if (run !== this.run || !this.stream) {
			return;
		}
		const detected = working && this.browserTools ? await this.devServers.detect() : { servers: [] };
		if (run !== this.run || !this.stream) {
			return;
		}
		this.lastDetected = detected;
		const browserSpecs = working ? this.browserSpecs(detected, looks && this.imagesAllowed) : [];
		this.browserTools?.beginRun({ detected, taught: browserSpecs.map(one => one.name), vision: looks && this.imagesAllowed, mayShow: () => this.mayShowPictures(model) });
		this.sendBrowser();
		// `web_search` is taught only where a search engine is connected, and stands with the
		// browser's tools: a tool taught and then refused is a step spent on a refusal.
		const webSpecs = working && this.webSearch() ? [WEB_SEARCH_TOOL] : [];
		const agentTools = working ? this.agentTools(offered, [...browserSpecs, ...webSpecs]) : TOOLS;
		this.offeredForAgent = working ? { ...offered, mode } : undefined;
		// Worked out once and given to whichever prompt is built below. The listing inside it is
		// Agent's alone; the project's own instructions are every mode's, which is the point of them.
		const app = working
			? describeApp(detected.servers, detected.startable, {
				open: 'open_page',
				...(browserSpecs.some(one => one.name === 'start_server') ? { start: 'start_server' } : {}),
			})
			: undefined;
		// How this run proves itself, worked out before the prompt is built because the prompt says
		// what it is: a model told the command runs that one instead of guessing `npm test` at a
		// project whose `npm test` prints "please run one of the test scripts".
		const testing = working ? this.testsHook(rules, agentTools) : undefined;
		// Said only where the page can be opened: a paragraph naming open_page to a model that was
		// not taught it is an instruction to call a tool that does not exist.
		const where = await this.surroundings(
			working,
			rules.prompt,
			browserSpecs.some(one => one.name === 'open_page') ? app : undefined,
			testing?.known ? testsPrompt(testing.known) : undefined);
		// The bytes for this turn's pictures, and only the ones actually in hand. A reference whose
		// blob is gone - swept, or a write that failed - must not be counted anywhere below: named
		// in the words as attached, refused over, or promised to a model that will not receive it.
		const carried = pictures.map(one => this.pictures.get(one.id)).filter((one): one is ChatImage => !!one);
		const sending = pictures.filter(one => this.pictures.has(one.id));
		const lost = pictures.length - sending.length;

		// Whether this model can look at a picture at all, asked once the model is known and before
		// anything is sent. `supportsVision` rides the same `/api/show` cache as the tools question,
		// so it costs one round trip per model per session and nothing after that.
		//
		// Asked about the whole request rather than about this turn, and that is not a nicety. A
		// conversation *keeps* its pictures, so switching to a model with no vision and typing a
		// plain follow-up would carry the earlier screenshots to a model that cannot read them -
		// measured on Ollama 0.32.15, an HTTP 400 naming no way out, for a question the reader
		// attached nothing to. What this turn carries decides whether to refuse; what the history
		// carries decides whether to strip.
		//
		// Asked *here* rather than beside the send, and that placement is the whole of it: every
		// guard in this method has to sit above the `setInterval` below, because a return past that
		// point is outside the `try`/`finally` that stops it - and a flush timer nobody cancelled
		// redraws a reply nobody is waiting for, for the life of the window.
		const anyPictures = sending.length > 0 || this.history.some(one => one.images?.length);
		const sees = anyPictures ? await this.canSee(model) : true;
		if (run !== this.run || !this.stream) {
			return;
		}
		const blind = !sees && sending.length > 0 ? await this.blindTo(model, sending.length) : undefined;
		if (run !== this.run || !this.stream) {
			return;
		}
		const messages: ChatMessage[] = [
			{
				role: 'system',
				content: working
					// The second argument is a promise about what will happen, so it follows the
					// setting: told that errors arrive without asking while that is switched off,
					// the model reads the silence that follows as the change having been clean.
					? promptFor(mode, where, toolProtocol(agentTools, vscode.workspace.getConfiguration('nexusAi').get<boolean>('agent.problems', true)))
					: this.systemPrompt(offered, where, mode),
			},
			// Stripped for a model that cannot read them, and the turns that had them say so - rather
			// than sending pictures that come back as a 400, or removing them in silence and
			// leaving the model to answer "what about the one below it?" from nothing.
			...(sees ? this.history : withoutImages(this.history)),
		];
		// `context.text` and not `context`: a message that read nothing and has only something to say
		// about what it could not read is still an object, and prefixing the question with its empty
		// text put two blank lines above every such question.
		const asked = context?.text ? `${context.text}\n\n${expanded}` : expanded;
		// Several pictures are numbered in the words, because nothing on any of the three wires gives
		// an image a name and "the second screenshot" has otherwise nothing to resolve against. One
		// picture gets nothing at all: a note on it was tried, measured against a live model, and
		// changed only the wording of the answer - see `imageNote`.
		// Built from what is actually going, never from what the turn remembers. A picture whose copy
		// is gone is not named as attached - saying "3 images, in this order" while sending two is
		// the failure this whole file is written against - and where one was lost, that is said.
		const note = imageNote(sending);
		const missing = lost > 0 ? `[${describeImages(lost)} attached to this message could not be read back and ${lost === 1 ? 'is' : 'are'} not included.]` : '';
		const preface = [note, missing].filter(Boolean).join('\n');
		const said = preface ? `${preface}\n\n${asked}` : asked;
		messages.push({ role: 'user', content: said, ...(carried.length ? { images: carried } : {}) });
		// The history keeps the question and a note of what was read, never the whole context block.
		// A workspace search attaches several thousand characters, and left in the transcript that one
		// search would be paid for again on every later turn - crowding out the answers it was meant
		// to help with, and describing a workspace that has since been edited.
		//
		// The pictures do stay, because a follow-up about them is the most ordinary thing there is:
		// "and the button below it?" is a question about the screenshot, not about the sentence. What
		// stops that growing without bound is `withImageBudget`, which lets the oldest go and says so.
		this.history.push({
			role: 'user',
			// What the model was sent, so a follow-up to `/test` is asked of a model that still knows
			// what the command said.
			content: preface ? `${preface}\n\n${remembered(expanded, question.attached ?? [], [...context?.hits ?? [], ...context?.docHits ?? []])}` : remembered(expanded, question.attached ?? [], [...context?.hits ?? [], ...context?.docHits ?? []]),
			// Not where the model cannot see them. A refused question that put its pictures in the
			// history anyway poisons every later turn with the same model: the next plain question
			// carries them and comes back a 400, about an image nobody attached to it.
			...(carried.length && sees ? { images: carried } : {}),
		});
		// The oldest pictures in the conversation are let go here, not when they were attached: what
		// can be afforded depends on what has been asked since, and the turn they are let go from
		// says so in its own text. Done in place because the tool loop appends to this same array.
		messages.splice(0, messages.length, ...withImageBudget(messages));
		this.stream.timer = setInterval(() => this.flush(), STREAM_INTERVAL_MS);

		// `NO_USAGE`, not `{}`. Two branches below answer without a request being made - a picture
		// handed to a model that cannot see, and Agent mode handing Codex or Gemini CLI to a terminal - and an
		// empty object folds in as one request that reported nothing, which marks the conversation as
		// a floor and says "1 of 2 requests reported no count" where nothing at all is missing.
		let stats: CompletionStats = NO_USAGE;
		let failure: string | undefined;
		let cancelled = false;
		// What became of the project's tests, where anything ran them. Read off the loop's outcome
		// rather than worked out here: whether a change was proved is the loop's own finding.
		let verdict: TestsVerdict | undefined;
		let changed: readonly string[] = [];
		/** How much of the answer the tool loop has already put in the history. */
		let committed = 0;
		// Ollama serves one request at a time per model, and loading the embedder evicts whatever
		// this is chatting with. Without this, an index building in the background makes every
		// answer pay a cold model load - which is worse than having no index at all.
		const hold = this.index?.hold();
		try {
			if (blind) {
				// Refused before it is sent, and the question is left in the transcript with its
				// pictures on it - so picking a model that can see and pressing Ask again is the
				// whole of the way out. The alternative, sending the words with the pictures quietly
				// left off, is the one failure here that looks exactly like a success.
				failure = blind;
			} else if (working && drivesAgentHere(model)) {
				// Claude Code is answered here, in the panel, as the panel's own agent is: its own
				// agent does the work and asks for leave on the same card any other tool does.
				const outcome = await this.askClaudeAgent(run, answerIndex, question.id!, model, messages);
				if (run !== this.run) {
					return;
				}
				stats = outcome.stats ?? NO_USAGE;
				failure = outcome.failure;
				cancelled = outcome.cancelled;
				changed = outcome.wrote;
			} else if (working && isAgentItself(model)) {
				// The vendor's own agent cannot drive this loop - asked through it, it reads the tool
				// protocol as a persona somebody pasted at it - and a run through here would change files
				// the panel could not then put back. What this reader wanted is an agent working on this
				// folder, and they are already paying for one, so the question goes to it, in a terminal
				// on this workspace, and the answer here says where it went rather than refusing.
				const handoff = cliHandoff(model, expanded, process.platform === 'win32');
				// The same conversation, the same model, and that agent still running in its terminal:
				// the question is its next message there. A new chat, another model, or an agent that
				// has since exited starts a session of its own.
				const session = this.cliSessions.get(this.conversation);
				const next = session && session.model === model && !session.terminal.exitStatus ? cliFollowUp(expanded) : undefined;
				if (handoff && session && next) {
					session.terminal.show();
					session.terminal.sendText(next, true);
					if (this.stream) {
						this.stream.raw = vscode.l10n.t('Sent to {0} in its terminal.', handoff.title);
					}
				} else if (handoff) {
					this.openCliTerminal(handoff, model);
					// A shell the question could not be spelled for still gets the agent, and the
					// question is where a paste will find it.
					if (!handoff.asked) {
						await vscode.env.clipboard.writeText(expanded);
					}
					if (run === this.run && this.stream) {
						this.stream.raw = handoff.asked
							? vscode.l10n.t('Asked {0} in a terminal on this folder.', handoff.title)
							: vscode.l10n.t('Opened {0} in a terminal on this folder. The question is on the clipboard, to paste there.', handoff.title);
					}
				} else {
					failure = vscode.l10n.t('{0} answers through a coding agent of its own, which has its own tools and its own idea of what it is working on, so it cannot drive Agent mode. Use it in Chat, Edit, Auto or Plan, or pick a model that answers directly — anything local, or a service connected with an API key.', model);
				}
			} else if (working) {
				// The loop writes the whole visible answer each time rather than appending a token,
				// because what is visible is the prose with the tool calls taken out - and a call is
				// only recognised once it is whole, so the tail of the text can shorten as well as grow.
				const outcome = await this.agent.run(model, messages, {
					maxSteps: readAgentSettings().maxSteps,
					contextWindow: this.windowFor(model),
					replyTokens: MOST_REPLY_TOKENS,
					tools: agentTools,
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
					// A run of a dozen requests is where a budget actually goes, and it is the one
					// place where a total that only arrives at the end arrives too late to act on.
					onUsage: usage => this.noteUsage(usage, run),
					// A picture the browser took, put where the panel can draw it again: under its
					// hash beside the checkpoints, exactly as a picture the reader pasted is. The
					// store has to have been read first or the file it just wrote reads as gone.
					keep: async (image, alt) => {
						await this.picturesReady();
						const kept = await this.pictureStore.keep(image, 'page');
						this.pictures.set(kept.id, image);
						return { id: kept.id, mediaType: kept.mediaType, alt };
					},
				}, this.chatAbort.signal, testing);
				if (run !== this.run) {
					return;
				}
				verdict = outcome.tests;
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
				// One round of plain chat where nothing is connected, and the loop around it where
				// something is. `converse` answers both and reports its own failures, so there is no
				// try here: a tool that failed is something the model reads and corrects.
				//
				// The signal is taken once. The next question makes a fresh AbortController, and a loop
				// still reading `this.chatAbort` would be cancelling that one's work as it tidied up.
				const ended = await this.converse(run, answerIndex, model, messages, offered, this.chatAbort.signal, mode);
				stats = ended.stats;
				failure = ended.failure;
				cancelled = ended.cancelled;
				committed = ended.committed;
			}
		} finally {
			hold?.dispose();
		}

		const rawAtEnd = this.stream?.raw ?? '';
		const thoughtAtEnd = this.stream?.thought ?? '';
		const settledSplit = splitReasoning(rawAtEnd, true);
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

		// Only what is not in the history already. A round that asked for tools was pushed at the
		// time, with its calls and their results beside it; pushing the whole answer on top told the
		// model its own first round twice, and left the live conversation disagreeing with the one
		// the same chat is rebuilt from after a restore or a retry.
		const untold = committed > 0 ? splitReasoning(rawAtEnd.slice(committed), true).answer.trim() : reply;
		// The same reason the changed files are noted: a follow-up ("why did they fail?", "run them
		// again") is answered by a model that otherwise knows nothing about a run it did not make.
		const proved = verdict ? `\n\n(${describeTests(verdict).text}.)` : '';
		const noted = changed.length ? `${untold}\n\n(Files I changed while answering: ${changed.join(', ')}.)${proved}` : `${untold}${proved}`;
		if (noted.length > 0) {
			this.history.push({ role: 'assistant', content: noted });
		}
		const answer = this.turns[this.turns.length - 1];
		if (answer?.role === 'assistant') {
			// Only where there are calls to replay it with, because that is the only thing that
			// needs it - and it is several times the length of the answer.
			if (answer.calls?.length) {
				answer.reasoning = thoughtAtEnd || settledSplit.thinking || undefined;
			}
			answer.text = reply;
			answer.stats = stats;
			answer.error = failure;
			answer.stopped = cancelled;
			answer.tests = verdict;
		}
		// Worked out once the numbers are on the turn, so the line under the answer and the strip
		// above the composer are the same arithmetic rather than two attempts at it.
		const spent = answer?.role === 'assistant' && answer.model ? this.spendFor(answer.model, stats) : undefined;
		const crossed = spent ? warningFor(spent, this.usageSettings().thresholds) : undefined;
		if (crossed) {
			this.overspend = crossed;
			// Said out loud once per conversation and drawn every time after that. An agent loop can
			// spend a budget while the panel is behind another view, which is the case a strip alone
			// does not reach; a modal on every expensive turn afterwards is one people stop reading.
			if (this.warned !== this.conversation) {
				this.warned = this.conversation;
				void vscode.window.showWarningMessage(crossed);
			}
		}
		this.post({
			type: 'done',
			text: reply,
			usage: answer ? this.usageLine(answer) : undefined,
			// Worded here, as the usage line is: the panel draws what it is given and decides nothing
			// about what "unverified" is called.
			tests: verdict ? describeTests(verdict) : undefined,
			error: failure,
			cancelled,
		});
		this.sendUsage();
		await this.settleEdits(this.turns.length - 1);
		// Always, not only where the answer proposed edits: an agent writes through its tools and
		// proposes nothing, so a row drawn only from settled edit blocks would leave the run that
		// changed the most files as the one with no way back on screen.
		await this.sendChanges(this.turns.length - 1);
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
	private async offerTools(model: string, mode: ModeId = this.mode): Promise<Offered> {
		const settings = settingsOf();
		const nothing: Offered = { settings, native: false, offer: undefined };
		if (!this.mcpTools || !settings.enabled) {
			return nothing;
		}
		const offer = await this.mcpTools.offer(mode, settings);
		// `offer` is destructive: an agreement whose tool has changed since is dropped from the
		// workspace there and then, and reported here once. Nobody read it, so the rug-pull defence
		// fired in silence - the reader was asked again with no hint that anything had changed, and
		// by the time the chip next asked, `revoked` was empty. Held until the chip has said it.
		this.revoked = [...new Set([...this.revoked, ...offer.revoked])];
		if (offer.revoked.length > 0) {
			this.sendToolsSoon();
		}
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
	private systemPrompt(offered: Offered, where?: Surroundings, mode: ModeId = this.mode): string {
		const base = promptFor(mode, where);
		if (!offered.offer || offered.offer.selection.offered.length === 0) {
			return base;
		}
		const parts = [base];
		if (!offered.native) {
			parts.push(mcpToolProtocol(offered.offer.selection.offered));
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
	private async converse(run: number, answerIndex: number, model: string, messages: ChatMessage[], offered: Offered, signal: AbortSignal, mode: ModeId = this.mode): Promise<Ended> {
		const cancellation = new vscode.CancellationTokenSource();
		const stopping = () => cancellation.cancel();
		signal.addEventListener('abort', stopping);
		const contextTokens = this.contextTokensOf(model);
		let stats: CompletionStats = {};
		let committed = 0;
		try {
			for (let step = 0; step < Math.max(1, offered.settings.maxSteps); step++) {
				const pending: ToolCall[] = [];
				const before = this.stream?.raw.length ?? 0;
				// Taken off the wire as it arrives, so a request that failed or was stopped part way
				// through still contributes what it had already been told. The same reason the agent
				// loop reads it this way, and it matters here for Stop rather than for a cut.
				let counted: CompletionStats | undefined;
				try {
					// Added, never replaced. This loop makes one request per step and each carries the
					// whole conversation plus every tool result so far, so the last step is the one that
					// says least about what the turn cost.
					stats = addUsage(stats, await this.provider.chat(model, messages, token => {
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
						onUsage: one => { counted = one; },
					}));
					this.noteUsage(stats, run);
				} catch (error) {
					const cancelled = signal.aborted;
					stats = addUsage(stats, counted ?? { requests: 1, counted: 0 });
					return { stats, committed, cancelled, failure: cancelled ? undefined : (error instanceof Error ? error.message : String(error)) };
				}
				if (run !== this.run) {
					return { stats, committed, cancelled: false };
				}

				const { calls: found, prompted } = this.callsIn(pending, before, offered);
				// Re-identified here, and this is not cosmetic. Every wire mints `call_1..n` per
				// *request* - Ollama has no id on the wire at all and one is invented - and this
				// loop makes one request per step, so step two's first call arrives as `call_1`
				// again. The cards are keyed on the id (`recordCall` replaces a call with the same
				// one), as are the awaiting map and the editor's cancellation, so the second step
				// silently deleted the first step's card from the transcript and from what the
				// conversation is rebuilt from. Both sides of the replay are written here, so
				// renaming them is consistent by construction.
				const calls = found.map(call => ({ ...call, id: nextCallId() }));
				if (calls.length === 0 || !this.mcpTools || !offered.offer) {
					return { stats, committed, cancelled: false };
				}

				// Drawn together and decided one at a time, but run in order: the same argument
				// `settleEdits` already makes about edits, which is that they are not independent.
				const ran: ToolTurn[] = [];
				for (const call of calls) {
					// The turn's mode, as the tools were offered in it: whether a call needs asking about
					// is judged when it runs, which may be well after the panel's own mode has moved on.
					const answered = await this.mcpTools.run(call, {
						mode,
						offer: offered.offer,
						settings: offered.settings,
						prompted,
						contextTokens,
					}, one => this.askTool(answerIndex, one), cancellation.token);
					if (run !== this.run) {
						return { stats, committed, cancelled: false };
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
				committed = this.stream?.raw.length ?? committed;
				if (signal.aborted) {
					return { stats, committed, cancelled: true };
				}
			}
			// Never silent. A loop that stopped without saying so reads as a model that gave up.
			if (this.stream) {
				this.stream.raw += `\n\nI stopped after ${offered.settings.maxSteps} tool calls without finishing. Ask again if you want me to carry on.`;
			}
			return { stats, committed, cancelled: false };
		} finally {
			signal.removeEventListener('abort', stopping);
			cancellation.dispose();
		}
	}

	/**
	 * Agent mode on Claude Code, answered in the panel.
	 *
	 * Claude Code runs headless on the workspace and does the work itself; what it does is drawn as
	 * the panel's own agent draws it - its words as the answer, each tool as a step in the trail -
	 * and every action that needs leave comes to the reader as a card (`pure/claudeAgent.ts` says how
	 * it is asked). A file is kept as it was the moment its change is allowed, before Claude Code
	 * writes it, so the change can be gone back on like any other; one allowed by the reader's own
	 * Claude Code settings never reaches the card and so is not kept. The session is kept on the
	 * answer, so the next question of the conversation - after a reload too - resumes it.
	 *
	 * What it is asked is what any other model would be, less the panel's own system prompt, which
	 * teaches a tool protocol Claude Code does not use: the question with what was gathered for it
	 * (a selection, `@terminal`, `@problems`), and where no session holds the conversation yet - its
	 * earlier turns were asked in Chat, say - those turns written out above it, as the CLI provider
	 * writes them.
	 */
	private async askClaudeAgent(run: number, answerIndex: number, turn: string, model: string, messages: readonly ChatMessage[]): Promise<{ stats?: CompletionStats; failure?: string; cancelled: boolean; wrote: string[] }> {
		const opened = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		const signal = this.chatAbort?.signal;
		if (!opened || !signal) {
			return { failure: vscode.l10n.t('Claude Code works on a folder. Open one, then ask again.'), cancelled: false, wrote: [] };
		}
		// Claude Code names files by the folder's real path, so a folder opened through a symlink -
		// `/tmp` on macOS, a linked project - is compared by its real one too, or every write it makes
		// looks to be outside the workspace and none is kept.
		const root = await fs.promises.realpath(opened).catch(() => opened);
		const conversation = this.conversation;
		const allowed = this.claudeAllowed.get(conversation) ?? new Set<string>();
		this.claudeAllowed.set(conversation, allowed);
		const earlier = [...this.turns].reverse().find(one => one.role === 'assistant' && one.claudeSession);
		const said = messages.filter(one => one.role !== 'system');
		const steps: AgentStep[] = [];
		const uses = new Map<string, { readonly use: ClaudeToolUse; readonly step: number; readonly at: number }>();
		const cards = new Map<string, ToolTurn>();
		const wrote = new Set<string>();
		const settling: Promise<void>[] = [];
		const live = () => run === this.run && this.stream !== undefined;
		const publish = () => {
			if (live() && this.stream) {
				this.stream.tools = steps.map(one => ({ ...one }));
				this.flush();
			}
		};
		const relative = (file: string) => {
			for (const base of new Set([root, opened])) {
				const inside = path.relative(base, path.resolve(base, file));
				if (inside && !inside.startsWith('..') && !path.isAbsolute(inside)) {
					return inside.split(path.sep).join('/');
				}
			}
			return undefined;
		};
		const ask = async (request: { readonly tool_name: string; readonly input: Record<string, unknown>; readonly tool_use_id?: string }) => {
			const key = request.tool_name === 'Bash' ? `Bash:${String(request.input['command'] ?? '')}` : request.tool_name;
			const file = fileChangedBy({ name: request.tool_name, input: request.input });
			const keep = async () => {
				const inside = file ? relative(file) : undefined;
				if (inside) {
					await this.checkpoints.touch(turn, inside, await this.edits.textOfPath(inside));
					wrote.add(inside);
				}
			};
			if (allowed.has(key)) {
				await keep();
				return approvalReply(true, request.input);
			}
			const card: ToolTurn = {
				id: request.tool_use_id ?? nextCallId(), server: 'claude-code', serverName: 'Claude Code', name: request.tool_name, tool: request.tool_name,
				input: request.input, inputText: JSON.stringify(request.input, undefined, 2), state: 'awaiting',
			};
			const decision = await this.askTool(answerIndex, card);
			if (signal.aborted || !live()) {
				// Only into the conversation that asked: after another was opened, the turn at this
				// index is somebody else's question.
				if (run === this.run) {
					this.recordCall(answerIndex, { ...card, state: 'cancelled' });
				}
				return approvalReply(false, request.input);
			}
			if (decision === 'deny') {
				this.recordCall(answerIndex, { ...card, state: 'denied', because: vscode.l10n.t('you said no') });
				return approvalReply(false, request.input);
			}
			if (decision === 'always') {
				allowed.add(key);
			}
			await keep();
			const running: ToolTurn = { ...card, state: 'running' };
			cards.set(card.id, running);
			this.recordCall(answerIndex, running);
			return approvalReply(true, request.input);
		};
		// A resumed session already holds the earlier turns and their pictures; only the new one goes.
		// A new one - the first, or the one started because the old is gone - is sent the whole of it.
		const attempt = (session: string, resume: boolean, asked = promptFrom(resume ? said.slice(-1) : said)) => runClaudeAgent(this.approvals, {
			model: splitModel(model)?.model ?? model,
			session,
			resume,
			cwd: root,
			prompt: asked.stdin,
			images: asked.images,
			signal,
			ask,
			hooks: {
				text: delta => {
					if (live() && this.stream) {
						this.stream.raw += delta;
					}
				},
				thought: delta => {
					if (live() && this.stream) {
						this.stream.thought += delta;
					}
				},
				started: use => {
					uses.set(use.id, { use, step: steps.length, at: Date.now() });
					steps.push({ label: claudeStepLabel(use, root, false), state: 'running' });
					publish();
				},
				ended: (id, ok, output) => {
					const known = uses.get(id);
					if (known) {
						steps[known.step] = {
							label: claudeStepLabel(known.use, root, true),
							...(ok ? {} : { detail: output.split('\n').find(line => line.trim())?.slice(0, 200) }),
							ms: Date.now() - known.at,
							state: ok ? 'done' : 'failed',
						};
						const file = fileChangedBy(known.use);
						const inside = file ? relative(file) : undefined;
						const uri = inside ? this.edits.uriOf(inside) : undefined;
						if (ok && inside && uri && wrote.has(inside)) {
							// Written to disk by another process: an open editor takes it in only when
							// the file watcher says so, and the copy kept is read from that editor.
							settling.push(new Promise<void>(resolve => setTimeout(resolve, 400)).then(() => this.checkpoints.settle(turn, inside, uri)));
						}
					}
					const card = cards.get(id);
					if (card && live()) {
						cards.delete(id);
						this.recordCall(answerIndex, { ...card, state: ok ? 'done' : 'failed', output: output.slice(0, 4000), isError: !ok });
					}
					publish();
				},
			},
		});
		let outcome = await attempt(earlier?.claudeSession ?? randomUUID(), earlier !== undefined);
		if (earlier && sessionGone(outcome.failure) && !signal.aborted) {
			outcome = await attempt(randomUUID(), false);
		}
		await Promise.all(settling);
		const answer = run === this.run ? this.turns[answerIndex] : undefined;
		if (answer?.role === 'assistant' && outcome.session && !sessionGone(outcome.failure)) {
			answer.claudeSession = outcome.session;
		}
		// A run that ended - stopped, failed - with steps still going leaves none of them spinning.
		for (const [index, step] of steps.entries()) {
			if (step.state === 'running') {
				steps[index] = { ...step, state: 'failed' };
			}
		}
		publish();
		return { stats: outcome.stats, failure: outcome.failure, cancelled: outcome.cancelled, wrote: [...wrote] };
	}

	/**
	 * Opens the vendor's own agent in a terminal on this workspace, as that terminal's own process.
	 *
	 * A real terminal and not the `Nexus Agent` pseudoterminal the runner mirrors into: that one
	 * shows what a spawned command printed and takes no input, and this is a thing the reader is
	 * about to talk to. No shell in front of it (`cliHandoff` says why), so when the agent exits the
	 * terminal says so and its `exitStatus` is set - which is how the next question knows whether it
	 * can still be sent there.
	 *
	 * Nothing here pretends the panel is watching: what happens in that terminal is between the
	 * reader and that tool, which is the whole reason this is a terminal and not a mode.
	 */
	private openCliTerminal(handoff: CliHandoff, model: string): void {
		const terminal = vscode.window.createTerminal({
			name: handoff.title,
			cwd: vscode.workspace.workspaceFolders?.[0]?.uri,
			iconPath: new vscode.ThemeIcon('terminal'),
			shellPath: handoff.executable,
			shellArgs: [...handoff.args],
		});
		terminal.show();
		const conversation = this.conversation;
		this.cliSessions.get(conversation)?.closing.dispose();
		const closing = vscode.window.onDidCloseTerminal(closed => {
			if (closed === terminal) {
				closing.dispose();
				if (this.cliSessions.get(conversation)?.terminal === terminal) {
					this.cliSessions.delete(conversation);
				}
			}
		});
		this.cliSessions.set(conversation, { terminal, model, closing });
	}

	/**
	 * The tools this agent run may call: the built-in ones this window can honour, and the
	 * connected servers' too.
	 *
	 * Capped at `MOST_AGENT_TOOLS` and never silently - the tools that did not fit are named in the
	 * prompt, which is the rule `toolBudget.ts` is built on. There is no `find_tools` here on
	 * purpose: the agent already searches and reads by itself, and a second way to look things up
	 * is a second thing for a 7b model to get wrong.
	 */
	private agentTools(offered: Offered, browser: readonly ToolSpec[] = []): readonly ToolSpec[] {
		const connected = offered.offer?.all ?? [];
		// The browser's tools stand with the built-ins: taught in the same voice, and reserved
		// against a server's tool taking one of their names as a bare alias.
		const own = [...this.builtInTools(), ...browser];
		if (connected.length === 0) {
			return own;
		}
		const fitted = agentToolsFromMcp(connected, undefined, reservedBrowserNames(browser));
		const left = connected.length - fitted.length;
		if (left === 0) {
			return [...own, ...fitted];
		}
		// Named, never dropped in silence. That is the rule `toolBudget.ts` is built on, and saying
		// it in a comment while slicing the list is exactly the behaviour this product exists to not
		// have. It goes on the last tool's summary because a `ToolSpec` is all the prompt is built
		// from - there is nowhere else for a sentence to live.
		const last = fitted[fitted.length - 1];
		const said = `${last.summary} (Your servers offer ${left} more ${left === 1 ? 'tool' : 'tools'} than the ones listed here; say so if you need one and it can be turned on in the MCP window.)`;
		return [...own, ...fitted.slice(0, -1), { ...last, summary: said }];
	}

	/**
	 * The built-in tools this window can actually honour.
	 *
	 * Everything but `search_codebase` is unconditional. That one is dropped where there is no index
	 * to search - no folder open, nowhere to keep one, or the reader has turned indexing off - and
	 * dropped rather than left in to answer "not available", because the two are not the same cost.
	 * A tool that is taught and then refuses has spent a step, and on a small model a wasted step is
	 * not neutral: it has the refusal in its history and reaches for the tool again. The parser
	 * reads calls back against this same list, so a tool that is not taught cannot be called either.
	 *
	 * It asks `searchable()` rather than `state().available`, and the difference is a bug this had:
	 * `available` says an index *could* exist here and stays true with indexing switched off, which
	 * is how the status bar says so. Asked that question instead, the third of those three cases -
	 * the reader who turned it off - was taught the tool anyway.
	 */
	private builtInTools(): readonly ToolSpec[] {
		return this.index?.searchable() ? TOOLS : TOOLS.filter(one => one.name !== 'search_codebase');
	}

	/**
	 * The browser's tools this run is taught, by the same rule: nothing that cannot help.
	 *
	 * The page tools need a browser to drive and a page to look at - a server up, or a project
	 * that knows how to start one; `take_screenshot` needs a model that can see and pictures that
	 * may leave the composer at all; `start_server` needs only a start command. A Rust
	 * command-line tool gets none of them and no paragraph about an app.
	 */
	private browserSpecs(detected: Detected, vision: boolean): readonly ToolSpec[] {
		if (!this.browserTools || !this.browserServer) {
			return [];
		}
		// A tool the reader switched off in the MCP window is not taught, exactly as a server's
		// tool is not: the switch is the same switch, and it has to do the same thing.
		const off = this.context.workspaceState.get<string[]>(DISABLED_TOOLS, []);
		return browserToolsFor({
			browserReady: this.browserServer.readiness().ready,
			hasApp: detected.servers.length > 0 || detected.startable !== undefined,
			startable: detected.startable !== undefined,
			vision,
		}).filter(one => !off.includes(one.name));
	}

	/** Forgets every Always the reader gave the agent's browser in this workspace, and says so. */
	async forgetBrowserPermissions(): Promise<void> {
		if (!this.browserTools) {
			return;
		}
		await this.browserTools.forget();
		void vscode.window.showInformationMessage(vscode.l10n.t('Forgotten. The agent\'s browser will ask again before it clicks or types on your app, and before it opens an address that is not on this machine.'));
	}

	/**
	 * What the app's row under the composer's plus says. Composed here, drawn there.
	 *
	 * From what detection last found rather than from a fresh probe: a probe before every redraw
	 * would be a request to whatever answers on a dozen ports every time the sidebar shows.
	 */
	private sendBrowser(): void {
		const settings = browserSettingsOf();
		const readiness = this.browserServer?.readiness();
		// Claude Code works with its own tools, never the panel's browser, so whether it reads a
		// picture says nothing about the pictures the agent takes of the page.
		const vision = drivesAgentHere(this.model) ? undefined : this.seeing.get(this.model);
		// A server the agent started during the run is known here without a probe: the runner holds
		// it, and the chip said "no server" through a whole run that had started one.
		const started = this.commands.running().filter(one => one.url).map(one => ({ url: one.url!, source: 'agent' as const, command: one.command }));
		const known = new Set(started.map(one => one.url));
		this.post({
			type: 'browser',
			chip: browserChipOf({
				enabled: settings.enabled && !!this.browserServer,
				ready: readiness?.ready === true,
				...(readiness && !readiness.ready ? { why: readiness.why } : {}),
				installing: this.browserServer?.isInstalling === true,
				servers: [...started, ...this.lastDetected.servers.filter(one => !known.has(one.url))],
				...(this.lastDetected.startable ? { startable: this.lastDetected.startable } : {}),
				...(this.browserTools?.pageUrl ? { pageUrl: this.browserTools.pageUrl } : {}),
				...(this.model && vision !== undefined ? { model: { name: this.model, vision } } : {}),
			}),
		});
	}

	/** What each model answered when asked whether it can see, for the chip's sentence about it. */
	private readonly seeing = new Map<string, boolean>();

	/** A picture from the trail, opened full size in an editor tab: written out under its hash and opened as a file. */
	private async openImage(id: string): Promise<void> {
		await this.picturesReady();
		const image = this.pictures.get(id) ?? await this.pictureStore.read({ id, mediaType: 'image/png', name: '', bytes: 0 });
		if (!image) {
			void vscode.window.showInformationMessage(vscode.l10n.t('That picture is no longer here.'));
			return;
		}
		const home = this.context.storageUri ?? this.context.globalStorageUri;
		const file = vscode.Uri.joinPath(home, 'browser', 'pages', `${id.slice(0, 12)}.${extensionOf(image.mediaType)}`);
		try {
			await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(home, 'browser', 'pages'));
			await vscode.workspace.fs.writeFile(file, Buffer.from(image.data, 'base64'));
			await vscode.commands.executeCommand('vscode.open', file, { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false });
		} catch (error) {
			void vscode.window.showErrorMessage(vscode.l10n.t('The picture could not be opened: {0}', error instanceof Error ? error.message : String(error)));
		}
	}

	/**
	 * The app, opened beside the code in the editor's own Simple Browser.
	 *
	 * The reader's own view of it, not the agent's: the agent's browser is isolated and headless
	 * and its page is on the trail. Detected afresh when nothing is known yet, so the palette
	 * command works before any question has been asked.
	 */
	async openApp(): Promise<void> {
		if (this.lastDetected.servers.length === 0) {
			this.lastDetected = await this.devServers.detect();
			this.sendBrowser();
		}
		const first = this.lastDetected.servers[0];
		if (!first) {
			const startable = this.lastDetected.startable;
			void vscode.window.showInformationMessage(startable
				? vscode.l10n.t('No dev server is running. This project starts one with `{0}`.', startable.command)
				: vscode.l10n.t('No dev server is running, and Nexus does not know how this project starts one.'));
			return;
		}
		try {
			await vscode.commands.executeCommand('simpleBrowser.api.open', vscode.Uri.parse(first.url), { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true });
		} catch {
			await vscode.env.openExternal(vscode.Uri.parse(first.url));
		}
	}

	/**
	 * A call the agent made to a tool that is not one of its own.
	 *
	 * The whole of the difference between this and a built-in tool is who runs it and what it is
	 * asked first: an MCP tool goes through `ToolRuntime.run`, so it is judged by the same rules,
	 * asked about with the same card and budgeted the same way as it is in Chat, Edit and Auto. The
	 * arguments arrive as text out of tags and are turned into what the tool's own schema says it
	 * takes, because a server told `limit` is a number and handed "10" answers with a schema error
	 * the model then has to guess its way out of.
	 */
	private async runMcpFromAgent(call: AgentToolCall, signal: AbortSignal): Promise<ToolOutcome | undefined> {
		const offered = this.offeredForAgent;
		const tool = offered?.offer?.all.find(one => one.name === call.name);
		if (!this.mcpTools || !offered?.offer || !tool) {
			return undefined;
		}
		const started = Date.now();
		// Both taken *before* the await, exactly as the non-agent loop takes them. Read afterwards,
		// they are read minutes later - an approval card can sit unanswered for as long as the
		// reader likes - and by then `this.turns` may be a different conversation entirely: opening
		// one from the history settles the pending decision and replaces the turns synchronously, so
		// the card would be recorded onto an answer that never made the call, drawn in the panel,
		// written into the trail and then remembered.
		const answerIndex = this.turns.length - 1;
		const run = this.run;
		const cancellation = new vscode.CancellationTokenSource();
		const stopping = () => cancellation.cancel();
		signal.addEventListener('abort', stopping);
		try {
			const answered = await this.mcpTools.run({
				id: nextCallId(),
				name: call.name,
				input: mcpInputFromTags(tool.inputSchema, call.args),
				rawInput: JSON.stringify(call.args),
			}, {
				// The mode this run was started in. An agent run can call a tool minutes in, and a
				// command can have run it in a mode the panel is not in.
				mode: offered.mode,
				offer: offered.offer,
				settings: offered.settings,
				// Read out of tags the prompt taught, which is the agent's own protocol rather than
				// a call rescued from prose - so an agreement the reader gave means what it says.
				prompted: false,
				contextTokens: this.contextTokensOf(this.model),
			}, one => this.askTool(answerIndex, one), cancellation.token);
			if (run !== this.run) {
				// This answer is nobody's any more. Recording it now would put a card under whatever
				// question is there instead.
				return { ok: false, body: '', label: '' };
			}
			this.recordCall(answerIndex, answered);
			return {
				ok: !answered.isError,
				body: answered.shown ?? answered.output ?? '',
				label: `${tool.tool} — ${tool.serverName}`,
				detail: answered.because,
				ms: Date.now() - started,
				// A refusal by the reader ends the run rather than the step, exactly as it does for
				// a command: an agent told no and left running asks again in a different shape.
				declined: answered.state === 'denied',
			};
		} finally {
			signal.removeEventListener('abort', stopping);
			cancellation.dispose();
		}
	}

	/**
	 * The calls this round asked for, and whether they were read out of the model's prose.
	 *
	 * The wire is believed first. The scan over the text runs only where it produced nothing, which
	 * covers both a model that has no tools field and the well-reported Ollama failure where a model
	 * that does have one writes the call into its prose instead. An accepted block is then cut back
	 * out of the reply, so the panel does not print the call and then draw a card for it as well.
	 *
	 * `prompted` belongs to the *call* and not to the model, which is the whole reason it is
	 * returned from here rather than worked out from `offered.native` by the caller. A model that
	 * reports a tools field and writes the call into its prose anyway is not a rare shape - it is
	 * what `qwen2.5-coder:7b` did on the first question asked of it here - and read off the model,
	 * such a call is marked as having come off the wire. It could then be run under an agreement the
	 * reader gave to a real one, and grant one of its own. What was parsed out of prose is not what
	 * the reader agreed to, whatever the model says it can do.
	 */
	private callsIn(pending: readonly ToolCall[], before: number, offered: Offered): { calls: ToolCall[]; prompted: boolean } {
		if (pending.length > 0) {
			return { calls: [...pending], prompted: false };
		}
		if (!offered.offer || !offered.settings.promptedFallback || !this.stream) {
			return { calls: [], prompted: false };
		}
		const said = this.stream.raw.slice(before);
		// Against everything connected, not only what fitted the budget. `find_tools` exists to make
		// a deferred tool reachable and hands the model its name and its schema; matched against the
		// offered list alone, the block naming it is not a call, is not cut out of the reply, and
		// the reader is left looking at the raw JSON. The native path already resolves against
		// `all` - `ToolRuntime.run` does - and this is the same rule on the prompted floor.
		const rescued = rescueToolCalls(splitReasoning(said, true).answer, offered.offer.all);
		if (rescued.calls.length === 0) {
			return { calls: [], prompted: false };
		}
		this.stream.raw = `${this.stream.raw.slice(0, before)}${rescued.cleaned}`;
		// At once, rather than at the end of the turn. The blocks were already drawn, and a reader
		// left looking at the raw call object while the card asks about it is being shown the
		// machinery twice.
		this.flush();
		return { calls: [...rescued.calls], prompted: true };
	}

	/** How much the model can hold, which decides how much of a tool's answer it may be shown. */
	private contextTokensOf(model: string): number | undefined {
		return this.installed.find(one => one.name === model)?.contextTokens;
	}

	/** The window of a model answering somewhere else, which is what sizes its context budget. */
	private remoteWindowOf(model: string): number | undefined {
		const found = this.installed.find(one => one.name === model);
		return found?.remote ? found.contextTokens : undefined;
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
		// A retry is a question asked again here, in this folder. In a task's conversation that would
		// be the foreground agent writing into the reader's own checkout under a transcript that says
		// a task did it - so it is refused, and the way to ask again is to say so to the task.
		if (this.tasks?.taskForConversation(this.conversation)) {
			void vscode.window.showInformationMessage(vscode.l10n.t('This conversation belongs to a background task. Say what to do next in the box instead, and the task will carry on in its own copy of the folder.'));
			return;
		}
		this.chatAbort?.abort();
		this.settleAwaiting();
		this.run++;
		// The checkpoint stays. Retrying puts no file back, so the changes that answer made are
		// still there, and going back to before it was asked is exactly what somebody retrying may
		// want next. The ledger keeps its own title and time, so an entry whose turn has left the
		// transcript is still an entry a person recognises.
		this.turns = this.turns.slice(0, index - 1);
		// The transcript as well as the drawing. Left alone, the rejected exchange is still what the
		// next answer is built on - which used to cost a duplicated turn and, with tool calls in it,
		// costs a declared call whose answer is nowhere.
		this.history = historyFrom(this.turns, this.pictures);
		// The pictures are read back and handed straight to `chat`, never staged on the composer.
		// Staged there they would replace whatever the reader had attached and not yet sent - the
		// draft *text* survives a retry, because it lives in the webview, and the pictures must not
		// be the one part of a draft that a retry silently throws away.
		await this.readPictures([question]);
		await this.refreshSession();
		this.post({ type: 'restore', turns: this.drawable(), pending: this.pending() ?? null, working: false });
		this.sendUsage();
		// The model the chooser names, where there was nothing to reproduce. An answer that arrived is
		// worth asking of the same model again - that is what makes two attempts comparable - but an
		// answer that *failed* has nothing to repeat, and the thing most likely to have changed since
		// is which model is chosen. Measured in a running window: a question with a screenshot on it
		// is refused by a model that cannot read one, the refusal says to pick a model that can and
		// ask again, and Ask again asked the model that had just refused. Every time.
		//
		// `question.asked` and not `question.asked ?? []`, because those are opposite instructions.
		// The gatherer reads `undefined` as "everything the editor is offering" and `[]` as "none of
		// it", so the `??` silently stripped the open file, the selection, the enclosing function
		// and the workspace map from every retry of a question asked through `ask()` - which is
		// every question the two terminal commands put in the transcript.
		if (question.blueprint) {
			await this.blueprintTurn(answer.model ?? this.model ?? '', question.text, question.blueprint);
			return;
		}
		await this.chat(answer.error ? this.model : (answer.model ?? this.model), question.text, question.asked, question.named ?? [], scopesOf(question), question.images, question, question.pinned ?? []);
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
		// `data:` on img-src and nowhere else. A picture the reader attached has no URL anywhere -
		// it came off a clipboard - so a data URL is the only way it reaches the page, and this is
		// the one directive widened for it. Not `blob:`, and not on any other directive: `data:` on
		// script-src or style-src is the classic way to lose a strict CSP entirely, and the watermark
		// bug in this same file is the reminder that what the CSP drops, it drops silently.
		const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource}; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';">`;

		// The markup is a file rather than a string here so the design harness can render exactly
		// what ships. A preview that has drifted from the panel is worse than no preview.
		const template = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'panel.html');
		const bytes = require('fs').readFileSync(template.fsPath, 'utf8') as string;
		return bytes
			.replace(/\{\{style\}\}/g, String(media('main.css')))
			.replace(/\{\{script\}\}/g, String(media('main.js')))
			.replace(/\{\{logos\}\}/g, String(media('logos.js')))
			.replace(/\{\{motionStyle\}\}/g, String(media('nexusMotion.css')))
			.replace(/\{\{motionScript\}\}/g, String(media('nexusMotion.js')))
			.replace(/\{\{mark\}\}/g, String(media('nexus-mark.png')))
			.replace(/\{\{nonce\}\}/g, nonce)
			.replace(/\{\{csp\}\}/g, csp);
	}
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
