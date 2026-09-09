/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Who goes next, and who is using the model.
//
// Two limits, and they are not the same limit. `maxParallel` is how many tasks are *alive* at
// once - it is a setting, and `planNext` hands out its slots oldest first. The other is not a
// setting and cannot be: Ollama answers one request per model at a time. Measured on this machine
// (0.32.15, `qwen2.5-coder:7b`, 96 tokens): one request 2.4 s, two 4.65 s, three 7.0 s, and the
// evaluation time of each was 2.15 s every time - the second and third stood in a queue on the
// server. Two tasks on one local model do not run faster than one; each step of the second waits
// for a step of the first. So a task that is waiting is told so, and told who it is waiting for,
// rather than left with a spinning dot.
//
// `ModelGate` is that queue, kept here where it can be seen instead of on the server where it
// cannot. One holder per local model name; a cloud model is never gated, because the service on
// the other end runs requests side by side and a gate here would only slow it down. The panel's
// own request goes first: a person waiting on an answer outranks a task working in the background,
// and that is a property of the gate (`first`) rather than a special case in the panel.
//
// A server that is genuinely overrun says so with a 503, which is a state and not a failure: the
// request never started, nothing is lost, and the only thing to do is wait and try again. How long
// to wait is here too, so that every retry in the product waits the same way.

/** Who wants the model: a task by id and title, or the panel. */
export interface Holder {
	readonly id: string;
	readonly title: string;
	/** Goes to the head of the queue. The panel, where a person is waiting. */
	readonly first?: boolean;
}

/** A turn on the model, given back when the request is over. Releasing twice is harmless. */
export interface Lease {
	release(): void;
}

/**
 * Which queued tasks may start now: oldest first, as many as there are free slots.
 *
 * FIFO by `enqueuedAt` and nothing cleverer, because a person who started three tasks in a row
 * expects them to begin in that order. A task already running is never planned again, whatever
 * the caller put in `queued`.
 */
export function planNext(input: {
	readonly maxParallel: number;
	readonly running: readonly string[];
	readonly queued: readonly { readonly id: string; readonly enqueuedAt: number }[];
}): string[] {
	const free = Math.max(0, input.maxParallel - input.running.length);
	if (free === 0) {
		return [];
	}
	const running = new Set(input.running);
	return input.queued
		.filter(one => !running.has(one.id))
		.map((one, index) => ({ ...one, index }))
		.sort((a, b) => a.enqueuedAt - b.enqueuedAt || a.index - b.index)
		.slice(0, free)
		.map(one => one.id);
}

interface Waiter {
	readonly holder: Holder;
	readonly grant: (lease: Lease) => void;
	readonly refuse: (reason: Error) => void;
}

interface Line {
	holder: Holder | undefined;
	readonly queue: Waiter[];
}

/**
 * One request in flight per local model, the panel first, cloud models never held.
 *
 * Handing the model on happens inside `release()`, synchronously: the moment a lease is given
 * back, `holderOf` names the next waiter and its promise is resolved. That is what makes a
 * release-then-acquire sequence deterministic in a test, and what keeps the "used by" label on a
 * row true at every instant rather than one tick behind.
 */
export class ModelGate {

	private readonly lines = new Map<string, Line>();

	constructor(private readonly isLocal: (model: string) => boolean) { }

	/**
	 * A turn on the model. Resolved at once for a cloud model or a free local one; otherwise when
	 * the holder before it lets go. A `signal` aborted while waiting leaves the queue and rejects,
	 * so a task stopped while waiting does not take the model later only to give it straight back.
	 */
	acquire(model: string, holder: Holder, signal?: AbortSignal): Promise<Lease> {
		if (!this.isLocal(model)) {
			return Promise.resolve({ release: () => { /* a cloud model was never held */ } });
		}
		const line = this.lineFor(model);
		if (line.holder === undefined) {
			line.holder = holder;
			return Promise.resolve(this.leaseFor(model, holder));
		}
		if (signal?.aborted) {
			return Promise.reject(new Error('The wait for the model was stopped.'));
		}
		return new Promise<Lease>((grant, refuse) => {
			const waiter: Waiter = { holder, grant, refuse };
			if (holder.first) {
				// Behind the other holders that outrank the queue, ahead of everyone else.
				let at = 0;
				while (at < line.queue.length && line.queue[at].holder.first) {
					at++;
				}
				line.queue.splice(at, 0, waiter);
			} else {
				line.queue.push(waiter);
			}
			signal?.addEventListener('abort', () => {
				const index = line.queue.indexOf(waiter);
				if (index >= 0) {
					line.queue.splice(index, 1);
					refuse(new Error('The wait for the model was stopped.'));
				}
			}, { once: true });
		});
	}

	/** Who has the model now, or nobody. A cloud model has no holder, ever. */
	holderOf(model: string): Holder | undefined {
		return this.lines.get(model)?.holder;
	}

	/** Who is waiting for the model, in the order they will get it. */
	queueFor(model: string): readonly Holder[] {
		return (this.lines.get(model)?.queue ?? []).map(one => one.holder);
	}

	/**
	 * Every local model anybody is on: its holder first, then the queue in order. Models nobody is
	 * using are absent, so the parallelism sentence has only the models worth a clause.
	 */
	sharing(): Map<string, Holder[]> {
		const out = new Map<string, Holder[]>();
		for (const [model, line] of this.lines) {
			if (line.holder !== undefined) {
				out.set(model, [line.holder, ...line.queue.map(one => one.holder)]);
			}
		}
		return out;
	}

	private lineFor(model: string): Line {
		let line = this.lines.get(model);
		if (!line) {
			line = { holder: undefined, queue: [] };
			this.lines.set(model, line);
		}
		return line;
	}

	private leaseFor(model: string, holder: Holder): Lease {
		let released = false;
		return {
			release: () => {
				if (released) {
					return;
				}
				released = true;
				const line = this.lineFor(model);
				if (line.holder !== holder) {
					// Somebody else's turn already; a stale lease has nothing to give back.
					return;
				}
				const next = line.queue.shift();
				line.holder = next?.holder;
				if (next) {
					next.grant(this.leaseFor(model, next.holder));
				} else {
					this.lines.delete(model);
				}
			},
		};
	}
}

/**
 * Whether a failure is the server being full rather than the request being wrong.
 *
 * Matched against what `OllamaProvider` throws, which is its own sentence around the server's:
 * `Ollama /api/chat failed: HTTP 503 — server busy, please try again.  maximum pending requests
 * exceeded`. Both halves are read, since either alone is enough to know what happened.
 */
export function isServerBusy(message: string): boolean {
	return /\bHTTP 503\b/.test(message) || /server busy/i.test(message);
}

/** How long to wait before each retry of a busy server, in order; the last is repeated. */
export const BUSY_BACKOFF_MS: readonly number[] = [1000, 2000, 4000, 8000, 15000, 30000];

/** The wait before retry number `attempt`, counted from zero; past the table it is the last entry. */
export function busyDelay(attempt: number): number {
	const at = Math.min(Math.max(0, Math.floor(attempt)), BUSY_BACKOFF_MS.length - 1);
	return BUSY_BACKOFF_MS[at];
}

/** After this long spent retrying, a busy server is a failure with the server's words in it. */
export const MOST_BUSY_WAIT_MS = 10 * 60 * 1000;
