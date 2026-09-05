/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { saveIfWanted } from './editService';
import { ProjectRules } from './projectRules';
import { ModelProvider } from './providers/modelProvider';
import { codeFrom, isProse, isUsable, nearest, promptFor, reindent } from './pure/inlinePrompt';
import { defaultModel, facesOf } from './pure/models';
import { splitReasoning } from './pure/reasoning';

// The other half of the prompt bar: the half that knows what a model is.
//
// The editor works out which lines the reader meant and hands them over; this decides what to ask,
// asks it, and hands back code. Nothing about the bar is drawn here and nothing about the file is
// written here - the change goes into the document through the editor's own inline edit, so it is
// syntax-coloured, one Ctrl+Z takes it back, and Accept and Reject are the same pair as everywhere
// else in this product.
//
// Streaming is the whole point. On this machine a rewrite of a dozen lines takes `qwen2.5-coder:7b`
// several seconds end to end, and the first line of it arrives in a fraction of that. What is sent
// over is always the whole of the code so far rather than what was added to it: the reply can
// *shrink* - a fence closing, a tail that looked like it was about to become one - and a protocol
// that can only append cannot say so.

/** What the editor asks for. The other side of this is `INexusPromptRequest` in contrib/nexus. */
export interface PromptRequest {
	readonly id: string;
	readonly resource: string;
	readonly language: string;
	readonly code: string;
	readonly indent: string;
	readonly before: string;
	readonly after: string;
	readonly instruction: string;
	readonly previous?: string;
}

export interface PromptOutcome {
	readonly ok: boolean;
	readonly error?: string;
}

export interface PromptModel {
	readonly model: string;
	readonly ready: boolean;
	readonly because?: string;
}

/**
 * How often what has arrived so far is put in the file.
 *
 * Every one of these is an edit on the document and a render of the editor, and a local model
 * emits tokens faster than either is worth doing. Sixty milliseconds is under what anybody reads
 * as a pause and an order of magnitude fewer edits than one per token.
 */
const DRAW_EVERY_MS = 60;

/** How many finished runs are remembered, so accepting one can still save the file it was in. */
const REMEMBERED = 20;

export class InlinePromptService {

	private readonly running = new Map<string, AbortController>();
	/** Which file each run wrote in, kept until somebody accepts or rejects it. */
	private readonly wrote = new Map<string, vscode.Uri>();

	constructor(
		private readonly provider: ModelProvider,
		/** The model the panel is set to, which is the one the bar uses unless told otherwise. */
		private readonly chosen: () => string,
		private readonly rules: ProjectRules,
	) { }

	register(): vscode.Disposable[] {
		return [
			vscode.commands.registerCommand('nexusAi.inlinePrompt.describe', () => this.describe()),
			vscode.commands.registerCommand('nexusAi.inlinePrompt.run', (request: PromptRequest) => this.run(request)),
			vscode.commands.registerCommand('nexusAi.inlinePrompt.cancel', (id: string) => this.cancel(id)),
			{ dispose: () => this.stopEverything() },
		];
	}

	/** Which model would answer, and if none would, why not - said in the bar before anybody types. */
	async describe(): Promise<PromptModel> {
		const model = await this.model();
		if (model) {
			return { model, ready: true };
		}
		let because = vscode.l10n.t('No model is installed yet. Open the Nexus AI panel to get one.');
		try {
			const status = await this.provider.status();
			if (!status.available) {
				because = status.error
					?? vscode.l10n.t('Nothing is answering at {0}. Start Ollama, or connect a service in the Nexus AI panel.', status.baseUrl);
			}
		} catch {
			// Whatever went wrong asking, the sentence above is still true and is the useful one.
		}
		return { model: '', ready: false, because };
	}

	/**
	 * Asks, and puts what comes back where the region was.
	 *
	 * Resolves only when the answer has stopped arriving. Everything before that has already gone
	 * into the file through `nexus.inlinePrompt.progress`, so what this returns is whether it worked
	 * rather than what it produced.
	 */
	async run(request: PromptRequest): Promise<PromptOutcome> {
		const model = await this.model();
		if (!model) {
			return { ok: false, error: (await this.describe()).because };
		}

		const settings = vscode.workspace.getConfiguration('nexusAi');
		const uri = safeUri(request.resource);
		const prompt = promptFor({
			region: {
				path: pathOf(uri, request.resource),
				language: request.language,
				code: request.code,
				before: nearest(request.before, settings.get<number>('inlinePrompt.contextChars', 3000), 'end'),
				after: nearest(request.after, settings.get<number>('inlinePrompt.contextChars', 3000), 'start'),
				indent: request.indent,
			},
			instruction: request.instruction,
			previous: request.previous,
			rules: await this.projectRules(uri, settings),
		});

		const abort = new AbortController();
		this.running.set(request.id, abort);
		if (uri) {
			this.remember(request.id, uri);
		}

		let raw = '';
		let drawn = '';
		let last = 0;
		const draw = (final: boolean) => {
			const code = reindent(codeFrom(splitReasoning(raw, final).answer, final), request.indent);
			if (code === drawn) {
				return;
			}
			drawn = code;
			void vscode.commands.executeCommand('nexus.inlinePrompt.progress', request.id, code);
		};

		try {
			await this.provider.chat(
				model,
				[{ role: 'system', content: prompt.system }, { role: 'user', content: prompt.user }],
				token => {
					raw += token;
					const now = Date.now();
					if (now - last >= DRAW_EVERY_MS) {
						last = now;
						draw(false);
					}
				},
				abort.signal,
				{
					// The window is a correctness setting here for the same reason it is in the
					// panel: the region, the code around it and the project's own file are easily
					// more than a default window, and what is dropped is dropped without a word.
					contextWindow: await this.windowFor(model, settings),
					maxTokens: settings.get<number>('inlinePrompt.maxTokens', 2048),
					timeoutMs: settings.get<number>('inlinePrompt.timeoutMs', 90000),
					temperature: settings.get<number>('inlinePrompt.temperature', 0.1),
				});
		} catch (error) {
			if (abort.signal.aborted) {
				return { ok: false };
			}
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		} finally {
			this.running.delete(request.id);
		}

		const answer = reindent(codeFrom(splitReasoning(raw, true).answer, true), request.indent);
		if (!isUsable(answer)) {
			return { ok: false, error: vscode.l10n.t('The model replied with nothing to put in the file.') };
		}
		// Refused rather than proposed. A paragraph offered as a change, coloured as an insertion with
		// the reader's own lines in the deletion zone above it, is the one failure here that looks
		// exactly like a success.
		if (isProse(answer, request.language)) {
			return { ok: false, error: vscode.l10n.t('The model answered in prose rather than with code. Try asking for the change more directly.') };
		}
		// Sent whether or not it differs from the last frame drawn: the last frame was read out of a
		// half-finished reply, and this one is read out of the whole of it.
		drawn = answer;
		await vscode.commands.executeCommand('nexus.inlinePrompt.progress', request.id, answer);
		return { ok: true };
	}

	cancel(id: string): void {
		this.running.get(id)?.abort();
		this.running.delete(id);
	}

	/**
	 * What became of a change the bar made. Reached through `nexusAi.inlineEditSettled`, which is
	 * the one report the editor makes about a proposal however it was answered - the bar's own
	 * buttons and Alt+Enter in the file both arrive here.
	 */
	async settled(id: string, accepted: boolean): Promise<void> {
		const uri = this.wrote.get(id);
		if (!uri) {
			return;
		}
		this.wrote.delete(id);
		if (accepted) {
			// The same rule the panel's edits follow: a change that exists only in a buffer is one
			// the rest of the machine - a test runner, a build, a terminal - disagrees about.
			await saveIfWanted(uri);
		}
	}

	private stopEverything(): void {
		for (const abort of this.running.values()) {
			abort.abort();
		}
		this.running.clear();
	}

	/** The model that answers: the one set for the bar, else the panel's, else whatever is installed. */
	private async model(): Promise<string> {
		const configured = vscode.workspace.getConfiguration('nexusAi').get<string>('inlinePrompt.model', '').trim();
		if (configured) {
			return configured;
		}
		const panel = this.chosen().trim();
		if (panel) {
			return panel;
		}
		// Whatever is installed, but not literally the first thing installed: `listModels()` comes
		// back in the backend's own order and the first entry on this machine was
		// `embeddinggemma:latest`, which cannot answer a question at all. `defaultModel` is the same
		// answer the panel's own chooser gives, so a reader who has never picked one gets the same
		// model in both places rather than two different ones.
		try {
			return defaultModel(facesOf(await this.provider.listModels()), undefined) ?? '';
		} catch {
			return '';
		}
	}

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
	 * What the project says about itself, on the same terms the panel gives it: never in a
	 * workspace nobody has trusted, and never at all where the reader has turned it off.
	 */
	private async projectRules(uri: vscode.Uri | undefined, settings: vscode.WorkspaceConfiguration): Promise<string | undefined> {
		if (!settings.get<boolean>('projectRules.enabled', true)) {
			return undefined;
		}
		try {
			const read = await this.rules.read(uri, settings.get<number>('projectRules.maxChars', 8000), vscode.workspace.isTrusted);
			return read.prompt.length > 0 ? read.prompt : undefined;
		} catch {
			return undefined;
		}
	}

	private remember(id: string, uri: vscode.Uri): void {
		this.wrote.set(id, uri);
		while (this.wrote.size > REMEMBERED) {
			const oldest = this.wrote.keys().next();
			if (oldest.done) {
				return;
			}
			this.wrote.delete(oldest.value);
		}
	}
}

function safeUri(resource: string): vscode.Uri | undefined {
	try {
		return vscode.Uri.parse(resource, true);
	} catch {
		return undefined;
	}
}

/** The file as the reader knows it: workspace-relative where it is in one, else its own name. */
function pathOf(uri: vscode.Uri | undefined, fallback: string): string {
	if (!uri) {
		return fallback;
	}
	const relative = vscode.workspace.asRelativePath(uri, false);
	return relative.replace(/\\/g, '/');
}

