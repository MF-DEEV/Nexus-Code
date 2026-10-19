/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Which model answers a keystroke.
//
// Deliberately not the model the panel chats with. Two reasons, both measured rather than assumed.
// Ollama serves one request at a time per model by default, so a chat answer streaming in the
// sidebar and a completion asked for on every keystroke would queue behind each other. And a chat
// model is the wrong tool anyway: filling a hole is a mode the model had to be trained for, and a
// model that was not simply answers the question conversationally.
//
// Which models can is asked of the server, never read off the name. `qwen2.5-coder:1.5b` can and
// `qwen3-coder:30b` cannot; `codellama:7b-code` can and `codellama:7b` cannot. No pattern over
// names gets that right, and being wrong means either refusing a model that works or sending a
// keystroke to one that answers with prose.

import * as vscode from 'vscode';
import { isBaseTag } from './pure/fimFamilies';
import { ModelInfo } from './providers/modelProvider';
import { ModelRouter } from './providers/modelRouter';

/** What the picker offers to install when nothing on the machine can fill a hole. */
export const SUGGESTED_MODEL = 'qwen2.5-coder:1.5b-base';

/** Why there is no model, when there is no model. */
export type NoModel = 'offline' | 'none-capable';

export interface ChosenModel {
	readonly name: string;
	/** How many tokens it holds, as the backend reports it. Undefined where it does not say. */
	readonly contextTokens: number | undefined;
	/**
	 * True for an instruction-tuned tag rather than a base one.
	 *
	 * Not drawn anywhere, and deliberately so. The tag matters in principle - a base model's
	 * end-of-sequence token is the one a filled hole actually ends with, where an instruct model's
	 * is the chat token and the hole only ends because the stop list ends it - but measured over
	 * seven holes cut out of this repository the two answered equally well, and the base tag was
	 * the worse of the two on three of them. So it orders the choice below and says nothing to
	 * anybody: telling a reader their setup is worse, on the strength of a difference we looked for
	 * and did not find, would be worth less than silence.
	 */
	readonly instructTag: boolean;
}

/** How long "Ollama is not running" is believed before it is asked again. */
const OFFLINE_RETRY_MS = 5000;

export class InlineModelChooser {

	private settled: Promise<ChosenModel | NoModel> | undefined;
	/** When the backend last could not be reached, so that answer can be asked again. */
	private offlineAt: number | undefined;

	constructor(private readonly provider: ModelRouter) { }

	/**
	 * The model to ask, worked out once and remembered.
	 *
	 * Remembered because this asks the backend two questions per installed model, and the answer
	 * changes only when something is installed or the setting is changed - both of which call
	 * `forget`. On the path a keystroke takes there is no room to ask again.
	 */
	async chosen(): Promise<ChosenModel | NoModel> {
		// Except "offline", which is kept a few seconds and no longer. Ollama not running yet when the
		// window opens is ordinary - both start with the machine - and an answer kept for the session
		// left Tab and next edit silent long after Ollama had come up, with nothing that would ever ask
		// again unless something was installed or a setting changed.
		if (this.offlineAt !== undefined && Date.now() - this.offlineAt > OFFLINE_RETRY_MS) {
			this.forget();
		}
		this.settled ??= this.decide().then(answer => {
			this.offlineAt = answer === 'offline' ? Date.now() : undefined;
			return answer;
		});
		return this.settled;
	}

	/** Drops the remembered choice, after an install or a change of setting. */
	forget(): void {
		this.settled = undefined;
		this.offlineAt = undefined;
	}

	private async decide(): Promise<ChosenModel | NoModel> {
		const configured = vscode.workspace.getConfiguration('nexusAi').get<string>('inline.model', '').trim();
		if (configured) {
			return this.describe(configured);
		}

		let installed: ModelInfo[];
		try {
			installed = await this.provider.listModels();
		} catch {
			return 'offline';
		}

		// A remote model never reaches the ranking: nothing about a keystroke should leave here.
		const local = installed.filter(one => !one.remote);
		const capable: ModelInfo[] = [];
		for (const model of local) {
			if (await this.provider.canInfill(model.name)) {
				capable.push(model);
			}
		}
		if (capable.length === 0) {
			return 'none-capable';
		}
		const best = capable.sort(byFitness)[0];
		return this.describe(best.name, best);
	}

	private async describe(name: string, known?: ModelInfo): Promise<ChosenModel> {
		return {
			name,
			contextTokens: known?.contextTokens ?? await this.provider.contextLimit(name),
			instructTag: !isBaseTag(name),
		};
	}
}

/**
 * Which of two capable models should answer.
 *
 * A base tag first. That is what the people who trained these models advise for filling holes, and
 * a base model ends a filled hole on its own where an instruct one relies on the stop list to end
 * it - but it is worth saying that the difference did not show up when it was looked for here: over
 * seven holes cut out of this repository the two tags answered equally well. The preference stays
 * because it costs nothing and the advice is from the people who would know, not because it was
 * measured to matter.
 *
 * Then the families whose template Ollama gets right: `starcoder2` is last because the template
 * shipped for it appends a token that is not in that model's own vocabulary, which both corrupts
 * the prompt and leaves the configured stop word unable to fire.
 *
 * Then the smaller model, because this is answering a keystroke. A completion that is cleverer but
 * arrives after the reader has typed the line themselves is not a better completion.
 */
function byFitness(a: ModelInfo, b: ModelInfo): number {
	const base = Number(isBaseTag(b.name)) - Number(isBaseTag(a.name));
	if (base !== 0) {
		return base;
	}
	const template = Number(hasBrokenTemplate(a.name)) - Number(hasBrokenTemplate(b.name));
	if (template !== 0) {
		return template;
	}
	return (a.sizeBytes ?? Number.MAX_SAFE_INTEGER) - (b.sizeBytes ?? Number.MAX_SAFE_INTEGER);
}

function hasBrokenTemplate(model: string): boolean {
	return /starcoder/i.test(model);
}
