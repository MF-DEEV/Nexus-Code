/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Which model turns a passage into a vector, if any does.
//
// The same shape as the chooser Tab uses, for the same reasons: the capability is asked of the
// server rather than read off the name, the answer is remembered because asking costs two round
// trips per installed model, and forgetting is explicit after an install or a change of setting.
//
// The important difference from Tab is what happens when the answer is "nothing". A completion
// feature with no model can only sit there; a search with no model still works, because the lexical
// half of the index needs no model at all. So `none` is a rung, not a failure, and nothing here
// downloads anything to get off it - the reader is offered a model and decides.

import * as vscode from 'vscode';
import { SUGGESTED_EMBED_MODEL } from '../pure/index/embedProfiles';
import { ModelRouter } from '../providers/modelRouter';

export type NoEmbedModel = 'offline' | 'none-capable';

export class EmbedModelChooser {

	private settled: Promise<string | NoEmbedModel> | undefined;

	constructor(private readonly provider: ModelRouter) { }

	/** The model to embed with, worked out once and remembered. */
	async chosen(): Promise<string | NoEmbedModel> {
		this.settled ??= this.decide();
		return this.settled;
	}

	/** Drops the remembered choice, after an install or a change of setting. */
	forget(): void {
		this.settled = undefined;
	}

	private async decide(): Promise<string | NoEmbedModel> {
		const configured = vscode.workspace.getConfiguration('nexusAi').get<string>('index.model', '').trim();
		if (configured) {
			// Named by hand, so it is used as named. Asking the server whether it agrees would only
			// let a momentary outage override a deliberate choice.
			return configured;
		}

		let installed;
		try {
			installed = await this.provider.listModels();
		} catch {
			return 'offline';
		}

		// Only local models: an embedding is asked for once per chunk, tens of thousands of times,
		// and that is not a thing to send to a service billed per request by accident. The router
		// would refuse anyway - no remote backend implements `embed` - but the list is filtered here
		// so the reason is stated once rather than discovered as an error.
		const local = installed.filter(one => !one.remote).map(one => one.name);
		const preferred = [...local].sort(byPreference);
		for (const name of preferred) {
			if (await this.provider.canEmbed(name)) {
				return name;
			}
		}
		return 'none-capable';
	}
}

/** What to offer installing when nothing on the machine can embed. */
export const SUGGESTED = SUGGESTED_EMBED_MODEL;

/**
 * A model this file knows the prompting rules for comes ahead of one it does not.
 *
 * Not a quality ranking. A model whose query and document instructions are in the profile table
 * will be asked the way it was trained to be asked; one that is not will be sent bare text, which
 * works and is measurably worse. Ties fall back to the shorter name, which in practice is the
 * smaller model, which is the one somebody wants running in the background.
 */
const KNOWN = ['embeddinggemma', 'nomic-embed-text', 'qwen3-embedding', 'bge-m3', 'mxbai-embed-large', 'all-minilm'];

function byPreference(left: string, right: string): number {
	const rank = (name: string) => {
		const at = KNOWN.findIndex(one => name.toLowerCase().includes(one));
		return at === -1 ? KNOWN.length : at;
	};
	return rank(left) - rank(right) || left.length - right.length || left.localeCompare(right);
}

/** Why there is no model, in words, for the status bar and the panel. */
export function describeNoEmbedModel(reason: NoEmbedModel): string {
	return reason === 'offline'
		? 'Ollama is not reachable, so only the words in your workspace are searched.'
		: 'No embedding model is installed, so only the words in your workspace are searched.';
}
