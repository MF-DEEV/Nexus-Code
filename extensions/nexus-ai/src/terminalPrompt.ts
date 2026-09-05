/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The half of the box over a terminal that knows what a model is.
//
// The workbench collects a sentence and says which shell and which directory; this decides what to
// ask, asks it, and hands back one line. Nothing about the box is drawn here and nothing is ever
// put on a command line from here - that is the workbench's, under a key somebody pressed.
//
// Two things are different from the bar in a file and both come from the same fact: **a command
// line has no undo.**
//
// The first is `runnable`, which is this file's only real decision. It comes from the same
// `judgeCommand` the agent's own loop spends before it runs anything, so the list that decides
// what an agent may run by itself is the list that decides what gets a one-key Run here. What it
// refuses gets no Run button at all, and the reason is said in the box - refusing after the click
// is a dialog people learn to dismiss.
//
// The second is that prose is refused outright rather than offered. `isProse` in the inline prompt
// refuses a paragraph because it would land in a file looking like a change; here a paragraph would
// land on a command line under a button, which is worse, so the same shape of rule is applied
// harder: what cannot be read as a command is not a command.

import * as vscode from 'vscode';
import { ProjectRules } from './projectRules';
import { ModelProvider } from './providers/modelProvider';
import { judgeCommand } from './pure/commandSafety';
import { defaultModel, facesOf } from './pure/models';
import { splitReasoning } from './pure/reasoning';
import { commandFrom, looksLikeProse, promptForCommand } from './pure/terminal';
import { TerminalWatcher } from './terminalContext';

/** What the workbench asks for. The other side of this is `INexusTerminalPromptRequest`. */
export interface TerminalPromptRequest {
	readonly id: string;
	readonly shell: string;
	readonly cwd?: string;
	readonly instruction: string;
	readonly previous?: string;
}

export interface TerminalPromptOutcome {
	readonly ok: boolean;
	readonly command?: string;
	readonly runnable?: boolean;
	/** Something to say about a command that worked, such as why Run is not on offer. */
	readonly note?: string;
	readonly error?: string;
}

export interface TerminalPromptModel {
	readonly model: string;
	readonly ready: boolean;
	readonly because?: string;
}

/**
 * How often what has arrived so far is drawn.
 *
 * The same 60ms the inline prompt uses, and for less reason: a command is one line, so most runs
 * draw two or three times. It is here so that the box shows something within a frame of the first
 * token rather than staying blank for the whole second a local model takes.
 */
const DRAW_EVERY_MS = 60;

/**
 * Short on purpose. This is one line of shell, and a model given room for two thousand tokens
 * writes a tutorial - which `commandFrom` then has to cut back to the first line anyway.
 */
const MOST_TOKENS = 200;

export class TerminalPromptService {

	private readonly running = new Map<string, AbortController>();

	constructor(
		private readonly provider: ModelProvider,
		/** The model the panel is set to, which is the one the box uses unless told otherwise. */
		private readonly chosen: () => string,
		private readonly rules: ProjectRules,
		private readonly terminals: TerminalWatcher,
	) { }

	register(): vscode.Disposable[] {
		return [
			vscode.commands.registerCommand('nexusAi.terminalPrompt.describe', () => this.describe()),
			vscode.commands.registerCommand('nexusAi.terminalPrompt.run', (request: TerminalPromptRequest) => this.run(request)),
			vscode.commands.registerCommand('nexusAi.terminalPrompt.cancel', (id: string) => this.cancel(id)),
			{ dispose: () => this.stopEverything() },
		];
	}

	/** Which model would answer, and if none would, why not - said before anybody types. */
	async describe(): Promise<TerminalPromptModel> {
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

	async run(request: TerminalPromptRequest): Promise<TerminalPromptOutcome> {
		// Registered before anything is awaited, and that ordering is the whole of Stop working.
		// Below this line are two awaits that can take seconds - asking the backend which models
		// exist, and reading up to twenty-six candidate instruction files, each a round trip on a
		// remote workspace - and a cancel arriving during either of them used to find nothing to
		// abort. The run then went on to ask the model anyway, and since Ollama serves one request
		// at a time per model, the reader's *next* question queued behind a run they had cancelled.
		const abort = new AbortController();
		this.running.set(request.id, abort);
		try {
			return await this.answer(request, abort);
		} finally {
			this.running.delete(request.id);
		}
	}

	private async answer(request: TerminalPromptRequest, abort: AbortController): Promise<TerminalPromptOutcome> {
		const model = await this.model();
		if (!model) {
			return { ok: false, error: (await this.describe()).because };
		}

		const settings = vscode.workspace.getConfiguration('nexusAi');
		const prompt = promptForCommand({
			shell: request.shell,
			os: osName(),
			cwd: request.cwd,
			instruction: request.instruction,
			// Read here rather than sent from the workbench: what has run in a terminal is this
			// extension's own record of it, and the workbench has no business holding a second copy.
			recent: this.terminals.forTerminal(),
			selection: this.terminals.selectionIn(),
			rules: await this.projectRules(request.cwd, settings),
			previous: request.previous,
		});

		if (abort.signal.aborted) {
			return { ok: false };
		}

		let raw = '';
		let drawn = '';
		let last = 0;
		const draw = (final: boolean) => {
			const command = commandFrom(splitReasoning(raw, final).answer);
			if (command === drawn) {
				return;
			}
			drawn = command;
			// Never `runnable` while it is still arriving. A half-written `rm -rf ./build` is
			// `rm -rf ./` for one frame, and a Run button that appears and disappears as the text
			// grows is one somebody clicks in the wrong frame.
			void vscode.commands.executeCommand('nexus.terminalPrompt.progress', request.id, command, false);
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
					contextWindow: await this.windowFor(model, settings),
					maxTokens: settings.get<number>('terminalPrompt.maxTokens', MOST_TOKENS),
					timeoutMs: settings.get<number>('terminalPrompt.timeoutMs', 60000),
					temperature: settings.get<number>('terminalPrompt.temperature', 0.1),
				});
		} catch (error) {
			if (abort.signal.aborted) {
				return { ok: false };
			}
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}

		const command = commandFrom(splitReasoning(raw, true).answer);
		if (!command) {
			return { ok: false, error: vscode.l10n.t('The model replied with nothing that could go on a command line.') };
		}
		if (looksLikeProse(command)) {
			return { ok: false, error: vscode.l10n.t('The model answered in prose rather than with a command. Try saying what the command should do more directly.') };
		}

		// The reader's allow list is deliberately *not* passed. It only ever separates `run` from
		// `ask`, and the single question asked here is whether the verdict is `refuse` - which is
		// decided by the forbidden list before an allow list is consulted at all. Passing it read as
		// though the setting changed something here, and it cannot.
		const judged = judgeCommand(command);
		return {
			ok: true,
			command,
			// `ask` is runnable here and is not a contradiction: in the agent loop `ask` means a
			// person is shown a modal, and here the click on Run *is* that person. `refuse` is the
			// short list that is refused whatever anybody puts on an allow list, and it stays
			// refused - there is no button for it and the box says why.
			runnable: judged.verdict !== 'refuse',
			note: judged.verdict === 'refuse'
				? vscode.l10n.t('Insert only - Nexus will not offer to run this: {0}.', judged.because)
				: undefined,
		};
	}

	cancel(id: string): void {
		this.running.get(id)?.abort();
		this.running.delete(id);
	}

	private stopEverything(): void {
		for (const abort of this.running.values()) {
			abort.abort();
		}
		this.running.clear();
	}

	/** The model that answers: the one set for the box, else the panel's, else whatever is installed. */
	private async model(): Promise<string> {
		const configured = vscode.workspace.getConfiguration('nexusAi').get<string>('terminalPrompt.model', '').trim();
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
	 * What the project says about itself, on the same terms everything else gives it: never in a
	 * workspace nobody has trusted, and never at all where the reader has turned it off.
	 *
	 * It matters more here than anywhere. A project whose `AGENTS.md` says the tests are
	 * `pnpm vitest run` is a project where "run the tests" must not come back `npm test`, and that
	 * is the measurement `projectRules.ts` already records: 0/5 without the file, 5/5 with it.
	 */
	private async projectRules(cwd: string | undefined, settings: vscode.WorkspaceConfiguration): Promise<string | undefined> {
		if (!settings.get<boolean>('projectRules.enabled', true)) {
			return undefined;
		}
		try {
			// A path *inside* the directory rather than the directory itself. `folderChain` reads
			// what it is given as a file and drops the last segment, so handing it `/w/apps/web`
			// walks `/w` and `/w/apps` and skips `/w/apps/web` - the one folder whose instructions
			// are about the package the terminal is standing in. The file need not exist; only its
			// parent is ever used.
			const here = cwd ? vscode.Uri.joinPath(vscode.Uri.file(cwd), 'AGENTS.md') : undefined;
			const read = await this.rules.read(here, settings.get<number>('projectRules.maxChars', 8000), vscode.workspace.isTrusted);
			return read.prompt.length > 0 ? read.prompt : undefined;
		} catch {
			return undefined;
		}
	}
}

/** What the model is told the machine is, in the words it was trained on. */
function osName(): string {
	switch (process.platform) {
		case 'win32': return 'Windows';
		case 'darwin': return 'macOS';
		default: return 'Linux';
	}
}
