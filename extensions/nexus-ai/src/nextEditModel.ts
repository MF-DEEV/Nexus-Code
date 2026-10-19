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
import { EditEvent, frameNextEdit, frameSweep, narrowTo, nextEditFormatOf, NextEditReply, parseNextEdit, parseSweep, Site, SWEEP_STOPS, sweepMaxTokens } from './pure/nextEditPrompt';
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

	/** Anything in flight is not worth finishing: whatever it was about has changed. */
	abort(): void {
		this.inFlight?.abort();
		this.inFlight = undefined;
	}

	forget(): void {
		this.cache.clear();
	}

	dispose(): void {
		this.abort();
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
		if (chosen === 'offline' || chosen === 'none-capable') {
			return undefined;
		}
		const named = vscode.workspace.getConfiguration('nexusAi').get<string>('nextEdit.model', '').trim();
		const model = named.length > 0 ? named : chosen.name;
		// A model of its own holds its own prompt, so asking it costs the completion model nothing
		// and there is nothing to read again afterwards.
		const shared = model === chosen.name;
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
			? Math.min(chosen.contextTokens ?? wanted, Math.max(wanted, 2048))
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
