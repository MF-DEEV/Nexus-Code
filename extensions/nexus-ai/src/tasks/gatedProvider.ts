/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// A provider that takes its turn.
//
// Ollama answers one request per model at a time. Measured on this machine (0.32.15,
// `qwen2.5-coder:7b`, 96 tokens): one request 2.4 s, two 4.65 s, three 7.0 s, with the evaluation
// time of each the same 2.15 s every time - the second and third stood in a queue on the server.
// So a background task on the panel's model does not run beside the panel but behind it, and the
// server keeps that queue where nobody can see it. `ModelGate` keeps it here instead, and this
// class is how a provider passes through it: the task loop, the panel and anything else that asks
// a model go on talking to one `ModelProvider` and never learn that a gate exists. The panel is
// wrapped with a `first` holder, so "the person waiting on an answer goes before the task in the
// background" is a property of the gate rather than a special case in the panel.
//
// Only `chat` and `complete` are gated, because only they ask the model the gate is about. `infill`
// (and `generate`, its raw cousin for the next-edit model) serves the completion model and `embed` the embedder, both chosen apart from the chat model by
// design (`nexusAi.inline.model`, `nexusAi.index.model`), and holding the chat model's line while
// a keystroke is answered would put every completion behind whatever the panel is streaming - the
// exact wait the separate models exist to avoid. They pass straight through. So does everything
// that is not a request at all.
//
// A server that is genuinely overrun answers 503 before it reads a token, and that is a state
// rather than a failure: the request never started and nothing is lost. So a busy answer on a local
// model is retried on the scheduler's backoff, and the lease is given back for the wait - a holder
// asleep on the model would keep everybody else in the queue for a server that is not even serving
// it. After `MOST_BUSY_WAIT_MS` of that the retrying stops and the failure carries the server's own
// words, because "stayed busy for 10 minutes" is a thing the reader can act on and "HTTP 503" is
// not. A cloud model is neither gated nor retried here: the service on the other end runs requests
// side by side, and its wire has rules of its own about a 503.
//
// Nothing here imports `vscode`, so the whole of it is driven by a fake provider and a fake clock
// in the plain node test lane - which could not load it otherwise.

import { splitModel } from '../pure/cloud';
import { busyDelay, Holder, isServerBusy, Lease, ModelGate, MOST_BUSY_WAIT_MS } from '../pure/tasks/scheduler';
import { ChatMessage, CompletionOptions, CompletionStats, ModelInfo, ModelProvider, ProviderStatus, PullProgress } from '../providers/modelProvider';

export type { Holder };

/**
 * What the wrapper says about a wait, for a row to draw. Every member is optional: the panel's
 * wrapper says nothing, a task's writes each into its record.
 */
export interface GateNotes {
	/** About to queue on a local model somebody else has. `heldBy` is who, as the gate knows it. */
	waiting?(model: string, heldBy: Holder | undefined): void;
	/** Given a local model, whether after a wait or at once - and again after every busy retry. */
	acquired?(model: string): void;
	/**
	 * The server said it was full; the request is retried after `nextInMs`. `attempt` counts from
	 * zero and is the number `busyDelay` read, so a label adds one before it says "attempt".
	 */
	busy?(attempt: number, nextInMs: number): void;
}

/** Waits `ms`, or rejects the moment `signal` is aborted. Injected so a test needs no real clock. */
export type Sleep = (ms: number, signal: AbortSignal) => Promise<void>;

/**
 * A timer that Stop can cut short.
 *
 * Rejects rather than resolving early, because the caller is in the middle of a retry and "the
 * wait ended" and "stop retrying" must not look the same. The timer is cleared on abort, or a
 * stopped task would keep the extension host awake for up to thirty seconds after it stopped.
 */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		if (signal.aborted) {
			reject(new Error('stopped'));
			return;
		}
		const stop = () => {
			clearTimeout(timer);
			reject(new Error('stopped'));
		};
		const timer = setTimeout(() => {
			signal.removeEventListener('abort', stop);
			resolve();
		}, ms);
		signal.addEventListener('abort', stop, { once: true });
	});
}

/** How long a busy server is given, in the words the failure uses. */
const BUSY_MINUTES = MOST_BUSY_WAIT_MS / 60000;

/**
 * A `ModelProvider` whose `chat` and `complete` take a turn on the gate and retry a busy server.
 *
 * Everything else delegates verbatim, including which optional members exist: `infill` is only
 * defined where the inner provider has one, so a caller's `provider.infill?.()` reads the same
 * answer through the wrapper as it would from the provider itself.
 */
export class GatedProvider implements ModelProvider {

	// `declare`, so that a member the inner lacks is absent here rather than an own property holding
	// undefined: an ES2022+ class field is defined on construction whether or not it is assigned.
	declare readonly infill?: ModelProvider['infill'];
	declare readonly generate?: ModelProvider['generate'];
	declare readonly canInfill?: ModelProvider['canInfill'];
	declare readonly embed?: ModelProvider['embed'];
	declare readonly canEmbed?: ModelProvider['canEmbed'];
	declare readonly supportsTools?: ModelProvider['supportsTools'];
	declare readonly supportsVision?: ModelProvider['supportsVision'];
	declare readonly contextLimit?: ModelProvider['contextLimit'];

	constructor(
		private readonly inner: ModelProvider,
		private readonly gate: ModelGate,
		private readonly holder: Holder,
		private readonly notes: GateNotes = {},
		private readonly isLocal: (model: string) => boolean = model => splitModel(model) === undefined,
		private readonly sleep: Sleep = abortableSleep,
		// Monotonic, because it is only ever subtracted from itself: a wall clock stepped back by
		// the machine waking or by NTP would give a busy server more than its ten minutes.
		private readonly now: () => number = () => performance.now(),
	) {
		// Ungated, and defined only where the inner has them. Called through `inner` rather than
		// as captured functions because a provider's methods read `this`.
		if (inner.infill) {
			this.infill = (model, prefix, suffix, onToken, signal, options) => inner.infill!(model, prefix, suffix, onToken, signal, options);
		}
		if (inner.generate) {
			this.generate = (model, prompt, onToken, signal, options) => inner.generate!(model, prompt, onToken, signal, options);
		}
		if (inner.canInfill) {
			this.canInfill = model => inner.canInfill!(model);
		}
		if (inner.embed) {
			this.embed = (model, texts, signal, options) => inner.embed!(model, texts, signal, options);
		}
		if (inner.canEmbed) {
			this.canEmbed = model => inner.canEmbed!(model);
		}
		if (inner.supportsTools) {
			this.supportsTools = model => inner.supportsTools!(model);
		}
		if (inner.supportsVision) {
			this.supportsVision = model => inner.supportsVision!(model);
		}
		if (inner.contextLimit) {
			this.contextLimit = model => inner.contextLimit!(model);
		}
	}

	get id(): string {
		return this.inner.id;
	}

	get displayName(): string {
		return this.inner.displayName;
	}

	status(): Promise<ProviderStatus> {
		return this.inner.status();
	}

	listModels(): Promise<ModelInfo[]> {
		return this.inner.listModels();
	}

	pullModel(model: string, onProgress: (progress: PullProgress) => void, signal: AbortSignal): Promise<void> {
		return this.inner.pullModel(model, onProgress, signal);
	}

	chat(model: string, messages: readonly ChatMessage[], onToken: (token: string) => void, signal: AbortSignal, options?: CompletionOptions): Promise<CompletionStats> {
		return this.gated(model, signal, arrived => this.inner.chat(model, messages, token => {
			arrived();
			onToken(token);
		}, signal, {
			...options,
			// Thinking is drawn and a tool call is acted on, so either arriving is as much a part of
			// the answer as a token; the wrapping costs nothing where the caller passed neither.
			onThought: options?.onThought && (text => {
				arrived();
				options.onThought?.(text);
			}),
			onToolCall: options?.onToolCall && (call => {
				arrived();
				options.onToolCall?.(call);
			}),
		}));
	}

	complete(model: string, messages: readonly ChatMessage[], signal: AbortSignal, options?: CompletionOptions): Promise<string> {
		return this.gated(model, signal, () => this.inner.complete(model, messages, signal, options));
	}

	/**
	 * One request, taken through the gate and retried while the server is busy.
	 *
	 * `ask` is handed a function to call when anything of the answer arrives, because a retry starts
	 * the answer again from its first word: a busy sentence that came after part of an answer had
	 * been drawn - which Ollama does not do, but which nothing here should have to trust - is
	 * thrown rather than retried into a reply that reads twice.
	 */
	private async gated<T>(model: string, signal: AbortSignal, ask: (arrived: () => void) => Promise<T>): Promise<T> {
		const local = this.isLocal(model);
		let firstBusyAt: number | undefined;
		for (let attempt = 0; ; attempt++) {
			let streamed = false;
			try {
				return await this.once(model, local, signal, () => ask(() => { streamed = true; }));
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (!local || streamed || signal.aborted || !isServerBusy(message)) {
					throw error;
				}
				// The clock starts at the first busy answer, not at the request: a request that stood
				// in the gate's queue for a while before the server said it was full has not been
				// retrying for that while, and the failure below says "stayed busy".
				firstBusyAt ??= this.now();
				if (this.now() - firstBusyAt >= MOST_BUSY_WAIT_MS) {
					throw new Error(`Ollama stayed busy for ${BUSY_MINUTES} minutes: ${message}`);
				}
				const delay = busyDelay(attempt);
				this.notes.busy?.(attempt, delay);
				// The lease was given back in `once` before this line runs, so the wait is spent
				// off the model and whoever is queued gets their turn in the meantime.
				await this.sleep(delay, signal);
			}
		}
	}

	/**
	 * One attempt: a turn on the gate, the request, and the turn given back whatever happened.
	 *
	 * The `acquired` note is said inside the `try`, not beside the acquire: a note is a caller's
	 * code writing into a record, and one that threw between the grant and the `try` left the
	 * model held for the rest of the session with everybody else queued behind it - the hidden
	 * queue this file exists to end. And a request that was stopped by the time it was granted is
	 * not sent: the gate hands a free model to a stopped signal, and the request would only die on
	 * the wire after the record had been told the model was acquired.
	 */
	private async once<T>(model: string, local: boolean, signal: AbortSignal, ask: () => Promise<T>): Promise<T> {
		const lease = await this.take(model, local, signal);
		try {
			if (signal.aborted) {
				throw new Error('The request was stopped before it was sent.');
			}
			if (local) {
				this.notes.acquired?.(model);
			}
			return await ask();
		} finally {
			lease.release();
		}
	}

	/** A turn on the model, said out loud where it means standing in a queue. */
	private take(model: string, local: boolean, signal: AbortSignal): Promise<Lease> {
		if (local && !signal.aborted) {
			const heldBy = this.gate.holderOf(model);
			if (heldBy !== undefined) {
				this.notes.waiting?.(model, heldBy);
			}
		}
		return this.gate.acquire(model, this.holder, signal);
	}
}
