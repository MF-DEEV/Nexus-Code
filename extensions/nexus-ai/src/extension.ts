/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Nexus Code - Nexus AI extension entry point.

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { SNAPSHOT_SCHEME } from './changesReview';
import { CheckpointStore } from './checkpointStore';
import { registerAddToChat } from './addToChat';
import { registerProblemActions } from './problemActions';
import { ChatViewProvider } from './chatViewProvider';
import { McpBridge } from './mcpBridge';
import { showMcpServers } from './mcpServers';
import { McpWindow } from './mcpWindow';
import { ToolRuntime } from './toolRuntime';
import { CompletionContext } from './completionContext';
import { NextEditModel } from './nextEditModel';
import { NextEditSetup } from './nextEditSetup';
import { NextEditWatch } from './nextEditWatch';
import { NexusInlineCompletionProvider } from './inlineCompletionProvider';
import { InlineModelChooser } from './inlineModel';
import { InlinePromptService } from './inlinePrompt';
import { InlineStatus } from './inlineStatus';
import { TerminalWatcher } from './terminalContext';
import { BrowserServer } from './browserServer';
import { CommandRunner } from './agent/commandRunner';
import { TerminalPromptService } from './terminalPrompt';
import { ProjectRules } from './projectRules';
import { CloudConnections } from './cloudConnections';
import { filterGraphFromDescription, resolveModel } from './filterCommand';
import { ChangeTarget } from './changeFunctionCommand';
import { mapFileIntoNodes } from './mapFileCommand';
import { ModelCatalog } from './modelCatalog';
import { ModelInstaller } from './modelInstaller';
import { ModelLibrary } from './modelLibrary';
import { IndexStatus } from './indexStatus';
import { RepoIndex } from './repoIndex';
import { IndexGate, WorkspaceCorpus } from './index/corpus';
import { DocsCorpus } from './docsCorpus';
import { searchCodebase } from './searchCommand';
import { ModelRouter } from './providers/modelRouter';
import { OllamaProvider } from './providers/ollamaProvider';
import { STARTING_POINTS } from './pure/catalog';
import { splitModel } from './pure/cloud';
import { ModelGate } from './pure/tasks/scheduler';
import { TasksIndicator } from './tasksIndicator';
import { TasksNotifier } from './tasksNotifier';
import { TasksWindow } from './tasksWindow';
import { Agents } from './agents';
import { Routines } from './routines';
import { GatedProvider } from './tasks/gatedProvider';
import { TaskManager } from './tasks/taskManager';
import { TaskBaseProvider, TaskReview, TASK_BASE_SCHEME } from './tasks/taskReview';
import { WorktreeGit } from './tasks/worktreeGit';
import { GitContext } from './gitContext';
import { GitText } from './gitText';
import { GitWriter } from './gitWriter';

export function activate(context: vscode.ExtensionContext): void {
	// The local backend, and the only one that exists until somebody connects another by hand.
	const local = new OllamaProvider(
		() => vscode.workspace.getConfiguration('nexusAi').get<string>('ollama.baseUrl', 'http://localhost:11434'),
		fetch,
	);
	const connections = new CloudConnections(context);
	// What the rest of the extension talks to. It routes on the model's name and nothing else, so
	// every caller goes on asking one provider about one model exactly as it did before.
	const provider = new ModelRouter(local, connections);
	// One request at a time per local model, and the panel's own request first: measured on this
	// machine, three requests to one Ollama model take three times as long as one and each spends
	// the same time generating, so they take turns in the server's queue whether or not anybody
	// says so. Everything that asks a *different* model by design - the completions, the two prompt
	// bars, the embedder - keeps the raw provider and is never queued behind a task.
	const gate = new ModelGate(model => splitModel(model) === undefined);

	// Installing is downloading, and only the local backend downloads anything.
	const installer = new ModelInstaller(local);
	const catalog = new ModelCatalog(
		context.globalState,
		() => vscode.workspace.getConfiguration('nexusAi').get<boolean>('models.browseOnline', true),
	);
	// The editor's own MCP client, reached over the bridge in contrib/nexus. Built unconditionally:
	// it costs nothing where there is no bridge and no servers, and asking first would mean asking
	// on every window open.
	const mcp = new McpBridge();
	const tools = new ToolRuntime(mcp, context.workspaceState);
	void mcp.refreshState();

	// A copy of every file taken just before the assistant first writes to it, so a whole answer can
	// be reviewed and put back. Read once here; everything after that is answered from memory.
	const checkpoints = new CheckpointStore(context);
	void checkpoints.load().then(() => checkpoints.prune());

	// The whole-workspace search. Constructed idle: nothing is read, nothing is embedded and nothing
	// is written until somebody puts @codebase in a message, the agent calls for it, or it is asked
	// for from the palette.
	// One hold shared by both indexes, since both load the same embedder into the same Ollama.
	const indexGate = new IndexGate();
	const index = new RepoIndex(context.storageUri, provider, new WorkspaceCorpus(), indexGate);
	// The documentation of the installed dependencies, for `@docs`: the same machinery over what
	// `node_modules` holds, in a folder of its own and as idle as the workspace's until asked.
	const docsCorpus = new DocsCorpus();
	const docsIndex = new RepoIndex(context.storageUri && vscode.Uri.joinPath(context.storageUri, 'docs'), provider, docsCorpus, indexGate);
	const docs = {
		search: (query: string, limit: number) => docsIndex.search(query, limit),
		resolve: (path: string) => docsCorpus.resolve(path),
		// Switched off, the index answers every search with nothing, and that is the reason to give.
		why: async () => docsIndex.searchable()
			? docsCorpus.why()
			: vscode.l10n.t('Indexing is turned off (nexusAi.index.enabled), so @docs has nothing to search. Turn it on and ask again.'),
	};

	// What the reader's own terminals have been doing. Built unconditionally and costs nothing
	// until a command runs: it holds two event handlers and an empty array, and with no shell
	// integration active it never fills.
	const terminals = new TerminalWatcher();

	// The browser the agent looks at the app with: provided to the editor here, started by the
	// editor on the agent's first look, and never before. Its one command of its own is the
	// download of a browser where the machine has none, which runs in a terminal the reader can
	// see - the same explicit gesture the model library uses.
	const browser = new BrowserServer(context, mcp, new CommandRunner(() => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath));

	// Where the next change goes. Built before the panel because the panel owns the two services
	// that write, and this has to be handed to them: a patch the agent applies is a content change
	// like any other, and read as somebody's editing it would answer an agent's own work with a
	// storm of jumps.
	const nextEdit = new NextEditWatch();

	// Git, spawned: for the background tasks' worktrees, and for reading the reader's own changes.
	// Built here and idle - nothing is spawned until somebody starts a task or asks about their
	// changes; only the empty hooks folder every call points git at is made now. Before the panel,
	// which reads the changes for `@git`.
	const hooksDir = path.join(context.globalStorageUri.fsPath, 'git-hooks');
	void fs.promises.mkdir(hooksDir, { recursive: true }).catch(() => { /* the first task will say so */ });
	const git = new WorktreeGit({ gitPath: gitBinary(), hooksDir });
	// Which repositories the git extension has open, and what has changed in them.
	const repositories = new GitContext(new GitText(git));

	const chatView = new ChatViewProvider(
		context,
		new GatedProvider(provider, gate, { id: 'panel', title: 'the panel', first: true }),
		installer, () => catalog.popular(STARTING_POINTS), checkpoints, tools, index, terminals, browser, nextEdit, docs, repositories,
		// Only what was connected by hand in the Cloud tab: with nothing there, `@web` and `web_search` send nothing.
		() => connections.searcher());

	// Tasks in the background, each in a git worktree of its own.
	// The two know about each other: the review reads the worktrees the manager owns, and the
	// manager opens the review. Annotated so the cycle is a cycle in the types as well as in the code.
	const taskReview: TaskReview = new TaskReview(git, chatView.review, () => tasks.records().map((one: { worktreePath: string }) => one.worktreePath));
	const agents = new Agents();
	const tasks: TaskManager = new TaskManager({
		context,
		provider,
		gate,
		git,
		conversations: chatView.conversationStore,
		checkpoints,
		rules: new ProjectRules(),
		review: taskReview,
		index,
		panelModel: () => chatView.chosenModel,
		ollamaAddress: () => vscode.workspace.getConfiguration('nexusAi').get<string>('ollama.baseUrl', 'http://localhost:11434'),
		approvals: chatView.approvalServer,
		agents,
	});
	const routines = new Routines(context, tasks, agents);
	const tasksWindow = new TasksWindow(tasks, {
		shownConversation: () => chatView.shownConversation(),
		openConversation: id => chatView.openConversation(id),
		chosenModel: () => chatView.chosenModel,
		conversationTurns: id => chatView.conversationStore.find(id)?.turns ?? [],
		models: () => chatView.modelFaces(),
	}, agents, routines);
	const tasksIndicator = new TasksIndicator(
		tasks, tasksWindow,
		badge => chatView.setBadge(badge),
		text => chatView.ask(text),
		() => chatView.chosenModel);
	const tasksNotifier = new TasksNotifier(tasks, tasksWindow, id => chatView.isShowing(id));
	const tasksInPanel = chatView.attachTasks(tasks);
	// The ledger is put in order before anything is said about it, so the one sentence about tasks
	// the window came back to is said once and with the right number in it.
	void tasks.reconcile().then(() => {
		tasksIndicator.draw();
		tasksNotifier.sayAboutInterrupted();
		// After the ledger is in order, so a routine due while the editor was closed sees which of its
		// tasks are really still going.
		void routines.start();
	});
	const mcpWindow = new McpWindow(mcp, tools, context.workspaceState, () => chatView.currentMode, browser);
	const library = new ModelLibrary(catalog, installer, local, connections, {
		get chosen() { return chatView.chosenModel; },
		onChosen: chatView.onDidChooseModel,
		choose: model => chatView.chooseModel(model),
		refresh: () => chatView.refreshModels(),
	});
	const inline = chatView.inlineReview;

	// The prompt bar in the editor. The bar itself is drawn in core - a band in the middle of a file
	// is a view zone, and there are no view zones out here - and this is the half that knows what a
	// model is. Its own `ProjectRules` rather than the panel's: the two caches answer the same
	// question from the same files, and sharing one would tie a keystroke in the editor to whatever
	// the panel happens to be doing.
	const inlinePrompt = new InlinePromptService(provider, () => chatView.chosenModel, new ProjectRules());

	// The box over a terminal, which is the same split again: the box is drawn in core because a
	// widget over the terminal is core's to draw or nobody's, and this is the half that asks a
	// model. Its own `ProjectRules` for the same reason the bar in a file has its own - a keystroke
	// in a terminal should not queue behind whatever the panel is doing.
	const terminalPrompt = new TerminalPromptService(provider, () => chatView.chosenModel, new ProjectRules(), terminals);

	// The commit message in the Source Control box and the description of a branch: one question and
	// one answer each, whose place is the box or a document rather than the transcript. The raw
	// provider, like the two prompt bars - the reader is waiting on it, not on the panel.
	const gitWriter = new GitWriter(provider, () => chatView.chosenModel, new ProjectRules(), repositories);

	// Tab completions. A separate model from the panel's, chosen for being able to fill a hole at
	// all - see `inlineModel.ts` - and asked on every keystroke, which is why nothing below reaches
	// for anything that has to be built first.
	const completionContext = new CompletionContext();
	const inlineModels = new InlineModelChooser(provider);
	const completions = new NexusInlineCompletionProvider(provider, inlineModels, completionContext, nextEdit);
	const inlineStatus = new InlineStatus(completions, provider, installer, nextEdit);
	// The half of next-edit prediction that costs something. It shares the completion model, and
	// pays for that by reading the completion prompt again the moment it is done: the server keeps
	// only the last prompt it evaluated, and a next-edit question is a different one.
	const nextEditModel = new NextEditModel(provider, inlineModels, () => {
		const editor = vscode.window.activeTextEditor;
		if (editor) {
			void completions.warm(editor.document, editor.selection.active);
		}
	});
	// Installing the model that makes the half above worth having, from the library, the Setup
	// walkthrough, or one offer the first time a change could have been carried on and was not.
	const nextEditSetup = new NextEditSetup(context.globalState, nextEditModel, installer, () => library.browse('local'));
	nextEdit.asks(nextEditModel, () => nextEditSetup.missed());
	library.attachNextEdit(nextEditModel);
	inlineStatus.attachNextEdit(nextEditModel);
	const indexStatus = new IndexStatus(index, installer);

	// What was connected last time, put back. Not awaited: activation must not wait on a keychain,
	// and `onChanged` redraws whatever is on screen once it has.
	void connections.restore();

	if (vscode.window.activeTextEditor) {
		completionContext.seed(vscode.window.activeTextEditor.document.uri);
	}
	nextEdit.seed();

	context.subscriptions.push(
		index,
		docsIndex,
		...indexStatus.register(),
		vscode.commands.registerCommand('nexusAi.searchCodebase', () => searchCodebase(index)),
		vscode.commands.registerCommand('nexusAi.index.rebuild', () => index.rebuild()),
		mcp,
		mcpWindow,
		// The tools row under the composer's plus says how many there are, so it follows the servers.
		mcp.onDidChange(() => chatView.refreshTools()),
		installer,
		connections,
		{ dispose: () => chatView.disposeAgent() },
		completions,
		nextEdit,
		nextEditModel,
		...nextEditSetup.register(),
		...nextEdit.register(),
		...completionContext.register(),
		...inlineStatus.register(),
		registerCompletions(completions),
		...warmWhileIdle(completions),
		// A model finishing its download may be the first one on this machine that can fill a hole,
		// and a change of setting may name a different one. Either way what was worked out is stale.
		installer.onSettled(() => completions.reset()),
		vscode.workspace.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration('nexusAi.inline.model') || event.affectsConfiguration('nexusAi.ollama.baseUrl')) {
				completions.reset();
				nextEditModel.forget();
			}
			if (event.affectsConfiguration('nexusAi.nextEdit')) {
				nextEditModel.forget();
			}
		}),
		...library.register(),
		...inlinePrompt.register(),
		...terminals.register(),
		...terminalPrompt.register(),
		// Asked about the terminal from the palette and from the terminal's own context menu. Both
		// go through the panel rather than answering on their own: an answer that cannot be
		// followed up, retried or undone is a worse answer than one in the transcript.
		vscode.commands.registerCommand('nexusAi.explainTerminal', () => chatView.askAboutTerminal('explain')),
		vscode.commands.registerCommand('nexusAi.fixTerminal', () => chatView.askAboutTerminal('fix')),
		// Pointing at something and saying "this": the selection, the file, the folder. All but
		// "Explain This" end in the composer with nothing sent, so the reader writes the question.
		...registerAddToChat(chatView),
		// The lightbulb on a problem: fixed through the prompt bar, over the function it is in, or
		// explained in the panel - one click from a squiggle, with nothing to type.
		...registerProblemActions(inlinePrompt, chatView),
		// The reader's own changes: a message written into the commit box, a branch described for its
		// pull request, and a review asked in the panel with the changes attached as `@git` would.
		...gitWriter.register(),
		vscode.commands.registerCommand('nexusAi.reviewChanges', () => chatView.reviewChanges()),
		// The two things the reader may do about the app by hand: fetch a browser for the agent
		// where the machine has none, and open the app beside the code in a view of their own.
		vscode.commands.registerCommand('nexusAi.browser.installChromium', () => browser.installChromium()),
		vscode.commands.registerCommand('nexusAi.browser.openApp', () => chatView.openApp()),
		// The Always answers the browser remembers are kept out of settings, so this is how they
		// are taken back: an agreement nobody can see or revoke is one that was never really given.
		vscode.commands.registerCommand('nexusAi.browser.forget', () => chatView.forgetBrowserPermissions()),
		// The way out of a wrong answer about the tests, and the way to give one without editing
		// AGENTS.md: the loop asks once and remembers, and remembering needs a way back.
		vscode.commands.registerCommand('nexusAi.tests.setCommand', () => chatView.setTestCommand()),
		browser,
		// How the editor says a change was accepted or rejected in the file, so the card in the
		// panel stops offering something that has already been decided. Both of the things that put
		// a proposal in a file are told, by the proposal's own id: neither knows the other's ids, so
		// the one that did not make this change returns without doing anything.
		vscode.commands.registerCommand('nexusAi.inlineEditSettled', async (id: string, applied: boolean) => {
			await inline.settledInEditor(id, applied);
			await inlinePrompt.settled(id, applied);
		}),
		checkpoints,
		// The copy of a file as it was, served read-only so the diff editor offers Revert Block on
		// the side that is the real file.
		vscode.workspace.registerTextDocumentContentProvider(SNAPSHOT_SCHEME, chatView.review),
		// A file that has moved is still the file the checkpoint is about. Without this, every
		// rename turns into a file held back on the next undo, for a reason that is not true.
		vscode.workspace.onDidRenameFiles(event => {
			for (const one of event.files) {
				const was = relativeTo(one.oldUri);
				const now = relativeTo(one.newUri);
				if (was && now) {
					checkpoints.renamed(was, now);
				}
			}
		}),
		...chatView.session.register(),
		vscode.commands.registerCommand('nexusAi.changes.review', () => chatView.reviewEverything()),
		vscode.commands.registerCommand('nexusAi.changes.acceptAll', () => chatView.acceptEverything()),
		vscode.commands.registerCommand('nexusAi.changes.rejectAll', () => chatView.rejectEverything()),
		vscode.commands.registerCommand('nexusAi.changes.undoAll', () => chatView.undoEverything()),
		vscode.commands.registerCommand('nexusAi.changes.session', () => chatView.openSessionWindow()),
		tasks,
		taskReview,
		vscode.workspace.registerTextDocumentContentProvider(TASK_BASE_SCHEME, new TaskBaseProvider(git, id => tasks.find(id)?.worktreePath)),
		tasksWindow,
		routines,
		tasksNotifier,
		tasksInPanel,
		...tasksWindow.register(),
		...tasksIndicator.register(),
		vscode.commands.registerCommand('nexusAi.tasks.new', () => tasksIndicator.start()),
		// Deliberately not retainContextWhenHidden: the panel is rebuilt from the extension's own
		// transcript when it comes back, which costs no memory while it is away and, unlike a
		// retained view, does not lose an answer that arrived while it was hidden.
		vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, chatView),
		vscode.commands.registerCommand('nexusAi.refreshModels', () => chatView.refreshModels()),
		vscode.commands.registerCommand('nexusAi.newChat', () => chatView.newChat()),
		vscode.commands.registerCommand('nexusAi.newCommand', () => chatView.newCommand()),
		vscode.commands.registerCommand('nexusAi.mcpServers', () => showMcpServers(mcp, mcpWindow)),
		vscode.commands.registerCommand('nexusAi.showHistory', () => chatView.toggleHistory()),
		vscode.commands.registerCommand('nexusAi.filterGraph', () => filterGraphFromDescription(provider)),
		vscode.commands.registerCommand('nexusAi.mapFileIntoNodes', () => mapFileIntoNodes(provider, () => resolveModel(provider))),
		// The panel is where it is asked: the function is aimed at there and the reader says what to change.
		vscode.commands.registerCommand('nexusAi.changeFunction', (target?: ChangeTarget) => chatView.aimAtBlueprint(target)),
	);
}

/**
 * A file as the checkpoints name it: workspace-relative, forward slashes, or nothing outside one.
 *
 * Compared without case, because on Windows the same file arrives written both ways - the workspace
 * folder normalises its drive letter to lower case and a URI handed over elsewhere need not.
 */
function relativeTo(uri: vscode.Uri): string | undefined {
	const root = vscode.workspace.workspaceFolders?.[0]?.uri;
	if (!root || uri.scheme !== root.scheme) {
		return undefined;
	}
	const base = (root.path.endsWith('/') ? root.path : `${root.path}/`);
	return uri.path.toLowerCase().startsWith(base.toLowerCase()) ? uri.path.slice(base.length) : undefined;
}

/**
 * Reads the prompt ahead of time, whenever the cursor has been still for a moment.
 *
 * This is the difference between the first completion in a file taking three seconds and taking
 * three hundred milliseconds. The server keeps the prompt it last evaluated and evaluating one is
 * where nearly all of the time goes, so the work is the same either way - the only question is
 * whether it happens while somebody is reading the file or while they are waiting for grey text.
 *
 * The delay is long enough that it never fires mid-word: a warm-up started on every keystroke would
 * be thrown away by the next one and would be competing with the request that matters.
 */
function warmWhileIdle(completions: NexusInlineCompletionProvider): vscode.Disposable[] {
	let timer: NodeJS.Timeout | undefined;
	const soon = (editor: vscode.TextEditor | undefined) => {
		clearTimeout(timer);
		if (!editor || editor.document.uri.scheme === 'output') {
			return;
		}
		const { document, selection } = editor;
		timer = setTimeout(() => void completions.warm(document, selection.active), WARM_AFTER_MS);
	};
	soon(vscode.window.activeTextEditor);
	return [
		vscode.window.onDidChangeActiveTextEditor(soon),
		vscode.window.onDidChangeTextEditorSelection(event => soon(event.textEditor)),
		{ dispose: () => clearTimeout(timer) },
	];
}

/** How long the cursor has to be still before the prompt is read ahead of being needed. */
const WARM_AFTER_MS = 700;

/**
 * Registers the completion provider, and re-registers it when the one piece of its configuration
 * that cannot be read later changes.
 *
 * Everything else here is read at the moment it is used, which is the rule in this extension. The
 * debounce is the exception and has to be: it is metadata handed over once, at registration, and
 * the editor has no way to be told it has changed. Left alone it would keep the value from startup,
 * which for a setting whose whole purpose is to stop a local model being asked every 50ms is the
 * kind of quietly-ignored setting that wastes an afternoon.
 */
function registerCompletions(completions: NexusInlineCompletionProvider): vscode.Disposable {
	let registration: vscode.Disposable | undefined;
	const attach = () => {
		registration?.dispose();
		registration = vscode.languages.registerInlineCompletionItemProvider(
			[{ scheme: 'file' }, { scheme: 'untitled' }],
			completions,
			{
				displayName: 'Nexus AI',
				groupId: 'nexus-ai',
				debounceDelayMs: vscode.workspace.getConfiguration('nexusAi').get<number>('inline.debounceMs', 250),
				// Emmet's own inline provider is off by default; where somebody has turned it on, its
				// suggestion is short and exactly right and ours should stand aside for it.
				yieldTo: ['vscode.emmet'],
			},
		);
	};
	attach();
	const watch = vscode.workspace.onDidChangeConfiguration(event => {
		if (event.affectsConfiguration('nexusAi.inline.debounceMs')) {
			attach();
		}
	});
	return { dispose: () => { watch.dispose(); registration?.dispose(); } };
}

/**
 * Where git is.
 *
 * The built-in git extension has already found it and says so; failing that the reader's own
 * setting, which may name a list of candidates; failing that the name, and the PATH decides. Asked
 * once, at activation, because a background task spawns git dozens of times and none of those is
 * the moment to go looking.
 */
function gitBinary(): string {
	try {
		const api = vscode.extensions.getExtension<{ getAPI(version: 1): { git: { path: string } } }>('vscode.git')?.exports;
		const found = api?.getAPI(1).git.path;
		if (found) {
			return found;
		}
	} catch {
		// The git extension is disabled, or its API is not this one. Git itself is still there.
	}
	const setting = vscode.workspace.getConfiguration('git').get<string | string[]>('path');
	if (typeof setting === 'string' && setting) {
		return setting;
	}
	if (Array.isArray(setting) && setting.length > 0) {
		return setting[0];
	}
	return 'git';
}

export function deactivate(): void { }


