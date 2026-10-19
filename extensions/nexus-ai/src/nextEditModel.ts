/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The half of next-edit prediction that costs something.
//
// Finding the place is free and is done by reading the code. This is only asked where the change
// cannot be repeated by substitution - a parameter added to a signature does not turn the other
// call sites into the same text - and it is asked about exactly one place, once per burst.
//
// **It shares the completion model on purpose, and that sharing has a price this file pays.**
// Ollama serves one request at a time per model, and, worse, keeps only the *last* prompt it
// evaluated: measured against a 4000-character window, that prompt costs ~3.0s cold and 12ms warm.
// A next-edit question is a different prompt by construction, so asking one throws away the warmth
// the next keystroke was going to spend. So the moment an answer is in, the completion prompt is
// read again - while somebody is reading the suggestion rather than while they are waiting for
// grey text. A second model would avoid this and cost several gigabytes of VRAM and a second cold
// load; `nexusAi.nextEdit.model` is there for whoever would rather pay that instead.
//
// **Nothing here ever stands between a keystroke and grey text.** The question is only asked after
// typing has stopped, and any change at all aborts it - which closes the connection, so the queue
// on the server frees too rather than the request merely being ignored.

import * as vscode from 'vscode';
import { InlineModelChooser } from './inlineModel';
import { cacheKeyOf, ChangePattern, NextEditCache } from './pure/nextEdit';
import { asksAModel, contextLinesFor, EditEvent, installedNextEditModel, isNextEditModel, nextEditModelFor, frameNextEdit, frameSweep, narrowTo, nextEditFormatOf, NextEditReply, parseNextEdit, parseSweep, Site, SWEEP_STOPS, sweepMaxTokens } from './pure/nextEditPrompt';
import { fimFamilyOf, stopTokensFor } from './pure/fimFamilies';
import { tokensFor } from './pure/fim';
import { ModelRouter } from './providers/modelRouter';

/** Room beyond the prompt and the answer, for the template's own tokens. */
const CONTEXT_MARGIN_TOKENS = 256;

/**
 * The window a model of its own is loaded with: the size Sweep was trained at. Fixed rather than
 * worked out from the prompt, for the same reason the shared window is - a different `num_ctx` is a
 * different loaded instance, and a reload per question is a feature that never answers.
 */
const OWN_MODEL_CONTEXT_TOKENS = 8192;

/** What a next-edit answer is worth showing as: the part of the line that changed. */
export interface Narrowed {
	readonly column: number;
	readonly length: number;
	readonly text: string;
}

export class NextEditModel {

	private readonly cache = new NextEditCache();
	private inFlight: AbortController | undefined;
	/** The next-edit model installed on this machine, as last listed; undefined until listed or where none is. */
	private installed: string | undefined;
	private listed = false;
	private looking: Promise<void> | undefined;
	private readonly changed = new vscode.EventEmitter<void>();

	/** Fires when what is installed, or what answers, may have changed. */
	readonly onDidChange = this.changed.event;

	constructor(
		private readonly provider: ModelRouter,
		private readonly models: InlineModelChooser,
		/**
		 * Reads the completion prompt again, because asking this question threw it away. Passed in
		 * rather than reached for: the thing that knows how to warm a completion is the thing that
		 * makes them, and it already does this on an idle cursor.
		 */
		private readonly rewarm: () => void,
	) { }

	/**
	 * Lists what is installed, once at a time, and says so when the answer changed anything. Never
	 * on the path a keystroke takes: `enabled()` reads what this last found, and this runs at start,
	 * after an install and on a settings change.
	 */
	refresh(): Promise<void> {
		this.looking ??= (async () => {
			try {
				const local = (await this.provider.listModels()).filter(one => !one.remote).map(one => one.name);
				const found = installedNextEditModel(local);
				const before = [this.listed, this.installed];
				this.installed = found;
				this.listed = true;
				if (before[0] !== this.listed || before[1] !== this.installed) {
					this.changed.fire();
				}
			} catch {
				// Ollama is not running. Nothing is known, and nothing is offered on a guess.
			} finally {
				this.looking = undefined;
			}
		})();
		return this.looking;
	}

	/** The model answering next-edit questions now, or empty for the Tab model. See `nextEditModelFor`. */
	model(): string {
		const settings = vscode.workspace.getConfiguration('nexusAi');
		return nextEditModelFor(settings.get<string>('nextEdit.model', ''), this.installed, settings.get<boolean>('nextEdit.useInstalledModel', true));
	}

	/** Where the library and the Setup walkthrough read what to show: installed, and answering. */
	state(): { readonly installed: boolean; readonly listed: boolean; readonly on: boolean; readonly named: string } {
		const settings = vscode.workspace.getConfiguration('nexusAi');
		return {
			installed: this.installed !== undefined,
			listed: this.listed,
			// On means a prediction can actually happen: the feature itself switched on, and the model
			// answering it the trained one - not merely that it is on disk.
			on: this.installed !== undefined && isNextEditModel(this.model()) && settings.get<boolean>('nextEdit.enabled', true),
			named: settings.get<string>('nextEdit.model', '').trim(),
		};
	}

	/**
	 * Whether there is a model to ask: switched on by `useModel`, or a model trained for this - named
	 * in `nextEdit.model`, or simply installed. Installing one is a clearer "yes" than any switch;
	 * borrowing the Tab model still waits for the switch, because that is the case measured as an
	 * interruption (`docs/MEASUREMENTS.md`).
	 */
	enabled(): boolean {
		return asksAModel(vscode.workspace.getConfiguration('nexusAi').get<boolean>('nextEdit.useModel', false), this.model());
	}

	/**
	 * Lines either side of the place. `nextEdit.contextLines` where the reader set it; otherwise 8,
	 * and 4 for Sweep - measured, 4 against 8 took it from 29.5% to 42.6% of lines written as the
	 * commit wrote them, and from 1.8 s to 1.0 s at the median, refusing just as often.
	 */
	contextLines(): number {
		const set = vscode.workspace.getConfiguration('nexusAi').inspect<number>('nextEdit.contextLines');
		return contextLinesFor(set?.workspaceFolderValue ?? set?.workspaceValue ?? set?.globalValue, this.model());
	}

	/** Anything in flight is not worth finishing: whatever it was about has changed. */
	abort(): void {
		this.inFlight?.abort();
		this.inFlight = undefined;
	}

	/** Settings or the server changed: answers are stale, and so is what is installed. */
	forget(): void {
		this.cache.clear();
		void this.refresh();
		this.changed.fire();
	}

	dispose(): void {
		this.abort();
		this.changed.dispose();
	}

	/**
	 * What goes at this place, nothing, or undefined where the question could not be asked.
	 *
	 * A refusal is remembered as carefully as an answer. Most places offered to a model want
	 * nothing done to them, and that nothing is what somebody paid a second of waiting for.
	 */
	async ask(pattern: ChangePattern, event: EditEvent, site: Site, repoName: string): Promise<Narrowed | undefined> {
		const key = cacheKeyOf(pattern, `${site.path}\0${site.region}`);
		const remembered = this.cache.get(key);
		if (remembered === 'no') {
			return undefined;
		}
		if (remembered !== undefined) {
			return narrowTo(site.region, remembered);
		}

		const chosen = await this.models.chosen();
		const named = this.model();
		// Offline is offline for every model on the server. No completion model that can fill a hole
		// is only the end of it where this would have borrowed that model: one named or installed
		// for this answers whatever Tab is using.
		if (chosen === 'offline' || (chosen === 'none-capable' && named.length === 0)) {
			return undefined;
		}
		const tab = chosen === 'none-capable' ? undefined : chosen;
		const model = named.length > 0 ? named : tab!.name;
		// A model of its own holds its own prompt, so asking it costs the completion model nothing
		// and there is nothing to read again afterwards.
		// Compared as Ollama names them: `qwen2.5-coder` and `qwen2.5-coder:latest` are one loaded model,
		// and calling them two would send it a window of its own and reload it on every question.
		const shared = tab !== undefined && sameModel(model, tab.name);
		const format = nextEditFormatOf(model);

		const stops = stopTokensFor(model);
		const settings = vscode.workspace.getConfiguration('nexusAi');
		// **The window is the completion path's window, worked out the same way from the same
		// settings, and deliberately not from the size of this prompt.** Ollama holds one loaded
		// instance per model and `num_ctx` is part of what that instance *is*: ask for a different
		// one and the model is unloaded and loaded again. Measured here the hard way - a next-edit
		// question that sized its own window at 2048 against a resident 8192 never came back at
		// all, and the feature looked simply dead. Two paths sharing a model have to share a window.
		const wanted = tokensFor(settings.get<number>('inline.windowChars', 4000))
			+ settings.get<number>('inline.maxTokens', 128) + CONTEXT_MARGIN_TOKENS;
		const contextWindow = shared
			? Math.min(tab.contextTokens ?? wanted, Math.max(wanted, 2048))
			: OWN_MODEL_CONTEXT_TOKENS;
		const options = {
			contextWindow,
			temperature: 0,
			keepAlive: settings.get<string>('inline.keepAlive', '30m'),
		};

		this.abort();
		const abort = new AbortController();
		this.inFlight = abort;
		const deadline = setTimeout(() => abort.abort(), settings.get<number>('nextEdit.timeoutMs', 3000));

		let written = '';
		const onToken = (chunk: string) => { written += chunk; };
		const framed = format === 'fim' ? frameNextEdit(event, site, fimFamilyOf(model), repoName, stops) : undefined;
		try {
			if (framed) {
				await this.provider.infill(model, framed.prefix, framed.suffix, onToken, abort.signal, {
					...options, maxTokens: settings.get<number>('nextEdit.maxTokens', 96), stop: [...framed.stop],
				});
			} else {
				// Sweep writes the whole window back, so the budget is the window's.
				await this.provider.generate(model, frameSweep(event, site), onToken, abort.signal, {
					...options, maxTokens: sweepMaxTokens(site), stop: [...SWEEP_STOPS],
				});
			}
		} catch {
			// Aborting is the ordinary ending here, and a backend that cannot answer is not worth
			// putting in front of anybody: this is work nobody asked for out loud.
			if (!abort.signal.aborted) {
				return undefined;
			}
		} finally {
			clearTimeout(deadline);
			if (this.inFlight === abort) {
				this.inFlight = undefined;
			}
			// Whatever happened, the server is now holding this prompt instead of the one a
			// keystroke needs. Put that back while somebody is reading rather than waiting.
			if (shared) {
				this.rewarm();
			}
		}
		if (abort.signal.aborted && written.length === 0) {
			return undefined;
		}
		// Sweep writes the whole window back, so an answer cut off by the deadline is half a window -
		// which reads as a rewrite of the rest of it, and would be remembered as a refusal of a place
		// it never reached. Not an answer, and not remembered: the next burst may ask again.
		if (abort.signal.aborted && !framed) {
			return undefined;
		}

		const answer: NextEditReply = framed ? parseNextEdit(written, site.region, stops) : parseSweep(written, site);
		if (answer.kind !== 'edit') {
			// An unusable answer is remembered as a refusal too: asking the same question again
			// would get the same shape back and cost the same second.
			this.cache.set(key, 'no');
			return undefined;
		}
		this.cache.set(key, answer.replacement);
		return narrowTo(site.region, answer.replacement);
	}
}

function sameModel(a: string, b: string): boolean {
	const bare = (name: string) => name.trim().toLowerCase().replace(/:latest$/, '');
	return bare(a) === bare(b);
}
