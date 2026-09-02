/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Nexus Code - Nexus AI extension entry point.

import * as vscode from 'vscode';
import { ChangedFiles } from './changedFiles';
import { ChangesStatus } from './changesStatus';
import { ChangesReview, SNAPSHOT_SCHEME } from './changesReview';
import { CheckpointStore } from './checkpointStore';
import { ChatViewProvider } from './chatViewProvider';
import { CompletionContext } from './completionContext';
import { NexusInlineCompletionProvider } from './inlineCompletionProvider';
import { InlineModelChooser } from './inlineModel';
import { InlineStatus } from './inlineStatus';
import { CloudConnections } from './cloudConnections';
import { filterGraphFromDescription, resolveModel } from './filterCommand';
import { ChangeTarget, changeFunction } from './changeFunctionCommand';
import { mapFileIntoNodes } from './mapFileCommand';
import { ModelCatalog } from './modelCatalog';
import { ModelInstaller } from './modelInstaller';
import { ModelLibrary } from './modelLibrary';
import { ModelRouter } from './providers/modelRouter';
import { OllamaProvider } from './providers/ollamaProvider';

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
	// Installing is downloading, and only the local backend downloads anything.
	const installer = new ModelInstaller(local);
	const catalog = new ModelCatalog(
		context.globalState,
		() => vscode.workspace.getConfiguration('nexusAi').get<boolean>('models.browseOnline', true),
	);
	// A copy of every file taken just before the assistant first writes to it, so a whole answer can
	// be reviewed and put back. Read once here; everything after that is answered from memory.
	const checkpoints = new CheckpointStore(context);
	void checkpoints.load().then(() => checkpoints.prune());
	const chatView = new ChatViewProvider(context, provider, installer, () => catalog.popular(4), checkpoints);
	const changesStatus = new ChangesStatus(() => chatView.statusChanges());
	const changed = new ChangedFiles();
	const library = new ModelLibrary(catalog, installer, local, connections, {
		get chosen() { return chatView.chosenModel; },
		choose: model => chatView.chooseModel(model),
		refresh: () => chatView.refreshModels(),
	});
	const inline = chatView.inlineReview;

	// Tab completions. A separate model from the panel's, chosen for being able to fill a hole at
	// all - see `inlineModel.ts` - and asked on every keystroke, which is why nothing below reaches
	// for anything that has to be built first.
	const completionContext = new CompletionContext();
	const inlineModels = new InlineModelChooser(provider);
	const completions = new NexusInlineCompletionProvider(provider, inlineModels, completionContext);
	const inlineStatus = new InlineStatus(completions, provider, installer);

	// What was connected last time, put back. Not awaited: activation must not wait on a keychain,
	// and `onChanged` redraws whatever is on screen once it has.
	void connections.restore();

	if (vscode.window.activeTextEditor) {
		completionContext.seed(vscode.window.activeTextEditor.document.uri);
	}

	context.subscriptions.push(
		installer,
		connections,
		{ dispose: () => chatView.disposeAgent() },
		completions,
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
			}
		}),
		...library.register(),
		// How the editor says a change was accepted or rejected in the file, so the card in the
		// panel stops offering something that has already been decided.
		vscode.commands.registerCommand('nexusAi.inlineEditSettled', (id: string, applied: boolean) => inline.settledInEditor(id, applied)),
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
		...changesStatus.register(),
		...changed.register(),
		chatView.onDidChangeChanges(() => {
			changesStatus.draw();
			changed.set(chatView.changedUris());
		}),
		...chatView.session.register(),
		vscode.commands.registerCommand('nexusAi.changes.review', () => chatView.reviewEverything()),
		vscode.commands.registerCommand('nexusAi.changes.reviewTurn', () => chatView.reviewLatestTurn()),
		vscode.commands.registerCommand('nexusAi.changes.undoTurn', () => chatView.undoLatestTurn()),
		vscode.commands.registerCommand('nexusAi.changes.undoAll', () => chatView.undoEverything()),
		vscode.commands.registerCommand('nexusAi.changes.session', () => chatView.openSessionWindow()),
		// Handed a resource by the multi-diff editor's own per-file toolbar, which is why these two
		// are hidden from the palette: without one they mean nothing.
		vscode.commands.registerCommand('nexusAi.changes.undoFile', (resource?: vscode.Uri) => {
			const path = resource && relativeTo(resource);
			return path ? chatView.undoOneFile(path) : undefined;
		}),
		vscode.commands.registerCommand('nexusAi.changes.keepFile', (resource?: vscode.Uri) => {
			const path = resource && relativeTo(resource);
			return path ? chatView.keepOneFile(path) : undefined;
		}),
		// Whether the tab on screen is the review, for the buttons that only belong on it. The
		// multi-diff editor carries no per-resource context of its own that an extension can set.
		...watchReviewTab(chatView.review),
		// Deliberately not retainContextWhenHidden: the panel is rebuilt from the extension's own
		// transcript when it comes back, which costs no memory while it is away and, unlike a
		// retained view, does not lose an answer that arrived while it was hidden.
		vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, chatView),
		vscode.commands.registerCommand('nexusAi.refreshModels', () => chatView.refreshModels()),
		vscode.commands.registerCommand('nexusAi.newChat', () => chatView.newChat()),
		vscode.commands.registerCommand('nexusAi.showHistory', () => chatView.toggleHistory()),
		vscode.commands.registerCommand('nexusAi.filterGraph', () => filterGraphFromDescription(provider)),
		vscode.commands.registerCommand('nexusAi.mapFileIntoNodes', () => mapFileIntoNodes(provider, () => resolveModel(provider))),
		vscode.commands.registerCommand('nexusAi.changeFunction', (target?: ChangeTarget) => changeFunction(provider, () => resolveModel(provider), target)),
	);
}

/** A file as the checkpoints name it: workspace-relative, forward slashes, or nothing outside one. */
function relativeTo(uri: vscode.Uri): string | undefined {
	const root = vscode.workspace.workspaceFolders?.[0]?.uri;
	if (!root || uri.scheme !== root.scheme) {
		return undefined;
	}
	const base = root.path.endsWith('/') ? root.path : `${root.path}/`;
	return uri.path.startsWith(base) ? uri.path.slice(base.length) : undefined;
}

/**
 * Whether the tab on screen is the review, kept in a context key.
 *
 * The multi-diff editor has no per-resource context an extension can set, so the buttons in its
 * toolbar are gated on one window-wide key instead. There is only ever one review tab, so the two
 * are the same thing in practice.
 */
function watchReviewTab(review: ChangesReview): vscode.Disposable[] {
	const draw = () => void vscode.commands.executeCommand(
		'setContext',
		'nexusAi.changesTabActive',
		review.isReviewTab(vscode.window.tabGroups.activeTabGroup?.activeTab));
	draw();
	return [
		vscode.window.tabGroups.onDidChangeTabs(draw),
		vscode.window.tabGroups.onDidChangeTabGroups(draw),
	];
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

export function deactivate(): void { }


