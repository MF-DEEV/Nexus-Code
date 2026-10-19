/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// One ModelProvider over several backends.
//
// Everything else in the extension - the panel, the edit retry, the graph filter, the Blueprint
// change - talks to a single provider and asks it about a model by name. That stays true now that a
// model might not be on this machine: this class is that single provider, and it decides which
// backend a name belongs to.
//
// The decision is made on the name alone and nowhere else. A remote model is called `service/model`
// and a service is one of a closed set, which is what makes the split safe: Ollama has slashes of
// its own (`hf.co/user/repo:tag`), and a rule like "a slash means remote" would send those to a
// backend that has never heard of them.

import { splitModel } from '../pure/cloud';
import { ChatMessage, CompletionOptions, CompletionStats, EmbedOptions, ModelInfo, ModelProvider, ProviderStatus, PullProgress } from './modelProvider';

/** The longest `setTimeout` will actually wait: 2^31 - 1 ms, a little under 25 days. */
const MOST_TIMER_MS = 2 ** 31 - 1;

/**
 * What the router needs to know about the connected services. Implemented by `cloudConnections.ts`,
 * which owns the keys, the state and the lifetimes; this file owns none of those.
 */
export interface CloudBackends {
	/** The provider for a service id, where that service is connected. */
	providerFor(service: string): ModelProvider | undefined;
	/** Every model that can be reached right now, already named `service/model`. */
	models(): readonly ModelInfo[];
	/**
	 * Settles once what was connected last time has been put back.
	 *
	 * Waited on before the list is answered, and that is not a nicety. The panel takes the first
	 * list it is given as the truth about what exists, and writes down the model it settled on -
	 * so a list answered while the keychain is still being read says the connected account has no
	 * models, and quietly replaces the reader's remembered choice with a local one. Every restart.
	 */
	ready(): Promise<void>;
}

export class ModelRouter implements ModelProvider {

	readonly id = 'nexus';

	constructor(
		private readonly local: ModelProvider,
		private readonly cloud: CloudBackends,
	) { }

	/** Whatever will actually answer, for the panel's benefit: the reader picked a model, not a URL. */
	get displayName(): string {
		return this.local.displayName;
	}

	/** The backend a model belongs to. Anything not named for a connected service is local. */
	providerFor(model: string): ModelProvider {
		const split = splitModel(model);
		return (split && this.cloud.providerFor(split.service)) ?? this.local;
	}

	/** The name that backend knows it by, which for a remote model is without the service prefix. */
	private nameFor(model: string): string {
		const split = splitModel(model);
		return split && this.cloud.providerFor(split.service) ? split.model : model;
	}

	/**
	 * Reachable if anything is. A connected account is a working panel even with Ollama not running,
	 * and saying "offline" over the top of it would be false - the panel goes grey and refuses to
	 * send a question it could perfectly well have answered.
	 */
	async status(): Promise<ProviderStatus> {
		await this.cloud.ready();
		const local = await this.local.status();
		if (local.available || this.cloud.models().length === 0) {
			return local;
		}
		return { ...local, available: true };
	}

	/**
	 * Everything that can answer, local first.
	 *
	 * A backend that cannot be reached contributes nothing rather than emptying the list. Ollama not
	 * running is not news that the connected account has no models, and one failed call must not
	 * take the other backend's models off the picker with it.
	 */
	async listModels(): Promise<ModelInfo[]> {
		await this.cloud.ready();
		const remote = this.cloud.models();
		try {
			return [...await this.local.listModels(), ...remote];
		} catch (error) {
			if (remote.length > 0) {
				return [...remote];
			}
			throw error;
		}
	}

	async pullModel(model: string, onProgress: (progress: PullProgress) => void, signal: AbortSignal): Promise<void> {
		return this.providerFor(model).pullModel(this.nameFor(model), onProgress, signal);
	}

	async chat(model: string, messages: readonly ChatMessage[], onToken: (token: string) => void, signal: AbortSignal, options?: CompletionOptions): Promise<CompletionStats> {
		return inTime(model, signal, options?.timeoutMs, inTimeSignal => this.providerFor(model).chat(this.nameFor(model), messages, onToken, inTimeSignal, options));
	}

	async complete(model: string, messages: readonly ChatMessage[], signal: AbortSignal, options?: CompletionOptions): Promise<string> {
		return inTime(model, signal, options?.timeoutMs, inTimeSignal => this.providerFor(model).complete(this.nameFor(model), messages, inTimeSignal, options));
	}

	/**
	 * Fills a hole, where the backend holding that model can.
	 *
	 * Refused rather than approximated for a backend that cannot. A completion is asked for on
	 * every keystroke, and a service billed per request is not somewhere to send that by accident -
	 * so a model with no `infill` behind it is a model this never reaches. Which backends have one
	 * is a fact about the backend, not a setting, and that is what keeps the local-first promise
	 * true here without a second gate to remember to close.
	 */
	async infill(model: string, prefix: string, suffix: string, onToken: (token: string) => void, signal: AbortSignal, options?: CompletionOptions): Promise<CompletionStats> {
		const provider = this.providerFor(model);
		if (!provider.infill) {
			throw new Error(`${provider.displayName} cannot fill in code.`);
		}
		return inTime(model, signal, options?.timeoutMs, inTimeSignal => provider.infill!(this.nameFor(model), prefix, suffix, onToken, inTimeSignal, options));
	}

	/**
	 * Writes on from a prompt with no template, where the backend holding that model can.
	 *
	 * Refused rather than approximated, exactly as `infill` is, and for the same reason: only the
	 * local backend has one, so nothing that asks through here leaves this machine.
	 */
	async generate(model: string, prompt: string, onToken: (token: string) => void, signal: AbortSignal, options?: CompletionOptions): Promise<CompletionStats> {
		const provider = this.providerFor(model);
		if (!provider.generate) {
			throw new Error(`${provider.displayName} cannot continue a raw prompt.`);
		}
		return inTime(model, signal, options?.timeoutMs, inTimeSignal => provider.generate!(this.nameFor(model), prompt, onToken, inTimeSignal, options));
	}

	/**
	 * Vectors, from a backend that makes them.
	 *
	 * Refused rather than approximated, exactly as `infill` is. Only the local backend implements
	 * this today, so the index is built on this machine or not at all - and that is a fact about
	 * which backends have an `embed`, not a setting somebody could leave in the wrong position.
	 */
	async embed(model: string, texts: readonly string[], signal: AbortSignal, options?: EmbedOptions): Promise<Float32Array[]> {
		const provider = this.providerFor(model);
		if (!provider.embed) {
			throw new Error(`${provider.displayName} cannot make embeddings.`);
		}
		return provider.embed(this.nameFor(model), texts, signal, options);
	}

	/** False for a backend that has no embeddings at all, rather than a guess about its models. */
	async canEmbed(model: string): Promise<boolean> {
		const provider = this.providerFor(model);
		return provider.canEmbed ? provider.canEmbed(this.nameFor(model)) : false;
	}

	/** False for a backend that cannot fill holes at all, rather than a guess about its models. */
	async canInfill(model: string): Promise<boolean> {
		const provider = this.providerFor(model);
		return provider.canInfill ? provider.canInfill(this.nameFor(model)) : false;
	}

	/**
	 * Whether that model can look at a picture, asked of the backend holding it.
	 *
	 * False for a backend that does not answer the question, exactly as `supportsTools` is - and the
	 * panel refuses the question rather than sending it with the pictures quietly left off.
	 */
	async supportsVision(model: string): Promise<boolean> {
		const provider = this.providerFor(model);
		return provider.supportsVision ? provider.supportsVision(this.nameFor(model)) : false;
	}

	async contextLimit(model: string): Promise<number | undefined> {
		const provider = this.providerFor(model);
		return provider.contextLimit ? provider.contextLimit(this.nameFor(model)) : undefined;
	}

	/**
	 * Whether that model can be handed tools, asked of the backend holding it.
	 *
	 * False for a backend that does not answer the question at all, for the same reason `canInfill`
	 * is: a signed-in CLI runs its own tool loop and its own approvals, and offering it ours would
	 * be a second set of rules over the same files. The panel asks this before it offers anything,
	 * and says so where the answer is no.
	 */
	async supportsTools(model: string): Promise<boolean> {
		const provider = this.providerFor(model);
		return provider.supportsTools ? provider.supportsTools(this.nameFor(model)) : false;
	}
}

/**
 * A request that gives up when `timeoutMs` says it should.
 *
 * Kept here rather than in each backend because every request passes through this class and
 * `timeoutMs` means the same thing on every wire: the most time the whole answer may take, from
 * asking to its last token. Written once per backend it was written by none of them - five callers
 * passed it while nothing read it, and a schema reply that never ended left a spinner on screen for
 * as long as somebody was willing to watch it.
 *
 * The caller's own signal still stops the request as it always did, and its own failure is what the
 * caller hears then: the deadline only speaks for itself. And it speaks whether the backend threw or
 * not, because not every backend does - a signed-in CLI that is stopped hands back what it had
 * written so far, and a half-written answer returned as though it were whole is the one outcome
 * worse than the spinner.
 */
async function inTime<T>(model: string, signal: AbortSignal, timeoutMs: number | undefined, ask: (signal: AbortSignal) => Promise<T>): Promise<T> {
	// Past the longest a timer can wait, Node does not wait longer - it waits one millisecond. A
	// reader who writes a huge number means "never", and would get every answer refused at once.
	if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MOST_TIMER_MS) {
		return ask(signal);
	}
	const deadline = new AbortController();
	const late = new Error(`${model} did not finish answering within ${timeoutMs >= 1000 ? `${Number((timeoutMs / 1000).toFixed(1))} s` : `${Math.round(timeoutMs)} ms`}.`);
	// Not once the caller has stopped: a backend still winding down after Stop would otherwise have
	// the reader's own Stop reported to them as the model being slow.
	const timer = setTimeout(() => {
		if (!signal.aborted) {
			deadline.abort(late);
		}
	}, timeoutMs);
	try {
		const answer = await ask(AbortSignal.any([signal, deadline.signal]));
		if (deadline.signal.aborted) {
			throw late;
		}
		return answer;
	} catch (error) {
		throw deadline.signal.aborted ? late : error;
	} finally {
		clearTimeout(timer);
	}
}
