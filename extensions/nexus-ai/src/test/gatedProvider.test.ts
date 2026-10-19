/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { splitModel } from '../pure/cloud';
import { BUSY_BACKOFF_MS, Holder, ModelGate, MOST_BUSY_WAIT_MS } from '../pure/tasks/scheduler';
import { ChatMessage, CompletionOptions, CompletionStats, ModelInfo, ModelProvider, ProviderStatus } from '../providers/modelProvider';
import { abortableSleep, GatedProvider, GateNotes, Sleep } from '../tasks/gatedProvider';

/** The sentence `OllamaProvider` throws for a full server, as the scheduler's own test pins it. */
const BUSY = 'Ollama /api/chat failed: HTTP 503 — server busy, please try again.  maximum pending requests exceeded';

function busy(): Error {
	return new Error(BUSY);
}

/** Local unless it names a service, which is the rule `splitModel` gives the real gate. */
const isLocal = (model: string): boolean => !model.includes('/');

function gate(): ModelGate {
	return new ModelGate(isLocal);
}

const PANEL: Holder = { id: 'panel', title: 'the panel', first: true };
const A: Holder = { id: 'a', title: '"Fix the tests"' };
const B: Holder = { id: 'b', title: '"Add retries"' };
const C: Holder = { id: 'c', title: '"Rename helpers"' };

/** A signal nobody will abort. */
function live(): AbortSignal {
	return new AbortController().signal;
}

/** A wait the test did not expect; reaching it fails the request with a sentence saying so. */
const never: Sleep = async () => {
	throw new Error('the test expected no wait');
};

/** A question carrying a label, so the fake below can say which call is which. */
function question(label: string): ChatMessage[] {
	return [{ role: 'user', content: label }];
}

function labelOf(messages: readonly ChatMessage[]): string {
	return messages[messages.length - 1]?.content ?? '?';
}

/** Lets every microtask and settled promise run, so the next line sees what they did. */
async function drain(): Promise<void> {
	await new Promise<void>(resolve => setImmediate(resolve));
}

/** Whether a promise has settled by the time the queue drains, without waiting on it. */
async function settled<T>(promise: Promise<T>): Promise<'resolved' | 'rejected' | 'pending'> {
	let state: 'resolved' | 'rejected' | 'pending' = 'pending';
	promise.then(() => { state = 'resolved'; }, () => { state = 'rejected'; });
	await drain();
	return state;
}

/** The gate's view of one model, in one line: who has it, then who is waiting. */
function line(held: ModelGate, model: string): string {
	return `${held.holderOf(model)?.id ?? '-'} < ${held.queueFor(model).map(one => one.id).join(',')}`;
}

/** Notes written down as sentences, so a whole conversation with the gate is one array. */
function recorder(): { readonly notes: GateNotes; readonly said: string[] } {
	const said: string[] = [];
	return {
		said,
		notes: {
			waiting: (model, heldBy) => { said.push(`waiting ${model} (${heldBy?.id ?? 'nobody'})`); },
			acquired: model => { said.push(`acquired ${model}`); },
			busy: (attempt, nextInMs) => { said.push(`busy ${attempt} ${nextInMs}`); },
		},
	};
}

/** What a scripted call ends in: a reply, or an error thrown before a word of one. */
type Outcome = string | Error;

/**
 * A model whose calls answer from a script, and hold until told once the script runs out.
 *
 * Holding is what the ordering tests need: a call that answered at once would never show whether
 * the second holder waited for the first, because there would be nothing to wait for. The log has
 * the start and the end of every call under the label its question carried, so an order is one
 * array to compare. Only the two gated members do anything; the rest are here for the interface.
 */
class Staged implements ModelProvider {

	readonly id = 'staged';
	readonly displayName = 'Staged';
	readonly log: string[] = [];
	private readonly holding = new Map<string, (outcome: Outcome) => void>();
	private calls = 0;

	constructor(private readonly script: readonly Outcome[] = []) { }

	async status(): Promise<ProviderStatus> {
		return { available: true, baseUrl: 'test' };
	}

	async listModels(): Promise<ModelInfo[]> {
		return [];
	}

	async pullModel(): Promise<void> {
		throw new Error('not used');
	}

	async chat(_model: string, messages: readonly ChatMessage[], onToken: (token: string) => void, _signal: AbortSignal): Promise<CompletionStats> {
		const reply = await this.answer(labelOf(messages));
		onToken(reply);
		return { replyTokens: reply.length };
	}

	async complete(_model: string, messages: readonly ChatMessage[], _signal: AbortSignal): Promise<string> {
		return this.answer(labelOf(messages));
	}

	/** Lets the held call labelled `label` end: a string is its reply, an Error is thrown from it. */
	finish(label: string, outcome: Outcome = 'done'): void {
		const settle = this.holding.get(label);
		if (!settle) {
			throw new Error(`No call labelled ${label} is waiting.`);
		}
		this.holding.delete(label);
		settle(outcome);
	}

	private async answer(label: string): Promise<string> {
		const scripted = this.script[this.calls++];
		this.log.push(`start ${label}`);
		try {
			const outcome = scripted ?? await new Promise<Outcome>(settle => this.holding.set(label, settle));
			if (outcome instanceof Error) {
				throw outcome;
			}
			return outcome;
		} finally {
			this.log.push(`end ${label}`);
		}
	}
}

/** A provider made of the members given and nothing else; a required one it lacks throws if reached. */
function provider(members: Partial<ModelProvider>): ModelProvider {
	const unused = (): never => {
		throw new Error('not used');
	};
	return { id: 'bare', displayName: 'Bare', status: unused, listModels: unused, pullModel: unused, chat: unused, complete: unused, ...members };
}

suite('Nexus AI - a provider that takes its turn', () => {

	test('two holders on one local model take turns, and the second is told who it waits for', async () => {
		const held = gate();
		const inner = new Staged();
		const first = recorder();
		const second = recorder();
		const a = new GatedProvider(inner, held, A, first.notes, isLocal, never);
		const b = new GatedProvider(inner, held, B, second.notes, isLocal, never);
		const one = a.chat('m', question('a'), () => { }, live());
		const two = b.chat('m', question('b'), () => { }, live());
		const whileHeld = [await settled(two), [...inner.log], line(held, 'm')];
		inner.finish('a');
		await drain();
		const afterFirst = [[...inner.log], line(held, 'm')];
		inner.finish('b');
		await Promise.all([one, two]);
		assert.deepStrictEqual([whileHeld, afterFirst, inner.log, first.said, second.said, line(held, 'm')], [
			['pending', ['start a'], 'a < b'],
			[['start a', 'end a', 'start b'], 'b < '],
			['start a', 'end a', 'start b', 'end b'],
			['acquired m'],
			['waiting m (a)', 'acquired m'],
			'- < ',
		]);
	});

	test('the panel arriving behind two waiting tasks is answered before them', async () => {
		const held = gate();
		const inner = new Staged();
		const notes = { b: recorder(), c: recorder(), panel: recorder() };
		const a = new GatedProvider(inner, held, A, {}, isLocal, never);
		const b = new GatedProvider(inner, held, B, notes.b.notes, isLocal, never);
		const c = new GatedProvider(inner, held, C, notes.c.notes, isLocal, never);
		const panel = new GatedProvider(inner, held, PANEL, notes.panel.notes, isLocal, never);
		const all = [
			a.chat('m', question('a'), () => { }, live()),
			b.chat('m', question('b'), () => { }, live()),
			c.chat('m', question('c'), () => { }, live()),
			panel.chat('m', question('panel'), () => { }, live()),
		];
		await drain();
		const queued = line(held, 'm');
		for (const label of ['a', 'panel', 'b', 'c']) {
			inner.finish(label);
			await drain();
		}
		await Promise.all(all);
		assert.deepStrictEqual([queued, inner.log, notes.b.said, notes.c.said, notes.panel.said], [
			'a < panel,b,c',
			['start a', 'end a', 'start panel', 'end panel', 'start b', 'end b', 'start c', 'end c'],
			['waiting m (a)', 'acquired m'],
			['waiting m (a)', 'acquired m'],
			['waiting m (a)', 'acquired m'],
		]);
	});

	test('a cloud model is never queued, and nothing is said about it', async () => {
		const held = gate();
		const inner = new Staged();
		const first = recorder();
		const second = recorder();
		const a = new GatedProvider(inner, held, A, first.notes, isLocal, never);
		const b = new GatedProvider(inner, held, B, second.notes, isLocal, never);
		const one = a.chat('anthropic/claude-x', question('a'), () => { }, live());
		const two = b.chat('anthropic/claude-x', question('b'), () => { }, live());
		await drain();
		const both = [...inner.log];
		inner.finish('b');
		inner.finish('a');
		await Promise.all([one, two]);
		assert.deepStrictEqual([both, inner.log, first.said, second.said, held.sharing().size], [
			['start a', 'start b'],
			['start a', 'start b', 'end b', 'end a'],
			[],
			[],
			0,
		]);
	});

	test('a cloud model that answers busy is not retried here; its wire has its own rules', async () => {
		const held = gate();
		const gated = new GatedProvider(new Staged([busy()]), held, A, {}, isLocal, never);
		const outcome = await gated.chat('anthropic/claude-x', question('a'), () => { }, live()).then(() => 'answered', (error: Error) => error.message);
		assert.deepStrictEqual(outcome, BUSY);
	});

	test('by default, a service prefix is remote and any other slash is local', async () => {
		// `hf.co/user/repo:tag` is an Ollama name; a rule reading "slash means remote" would send it
		// past the gate to a server that answers one request at a time. The gate is built on the
		// same rule the wrapper defaults to, which is the rule the wiring has to build it on: two
		// rules that disagreed would have one side holding a model the other says nothing about.
		const held = new ModelGate(model => splitModel(model) === undefined);
		const inner = new Staged();
		const gated = new GatedProvider(inner, held, A);
		const one = gated.chat('hf.co/user/repo:tag', question('local'), () => { }, live());
		const two = gated.chat('anthropic/claude-x', question('remote'), () => { }, live());
		await drain();
		const holders = [held.holderOf('hf.co/user/repo:tag')?.id, held.holderOf('anthropic/claude-x')?.id];
		inner.finish('local');
		inner.finish('remote');
		await Promise.all([one, two]);
		assert.deepStrictEqual(holders, ['a', undefined]);
	});

	test('a busy server is retried on the backoff, and the model is given back for the wait', async () => {
		const held = gate();
		const inner = new Staged([busy(), busy(), 'answer']);
		const notes = recorder();
		const delays: number[] = [];
		const meanwhile: string[] = [];
		const sleep: Sleep = async ms => {
			delays.push(ms);
			// The point of giving the model back: somebody else can have it while this one waits.
			const other = await held.acquire('m', B);
			meanwhile.push(line(held, 'm'));
			other.release();
		};
		const tokens: string[] = [];
		const stats = await new GatedProvider(inner, held, A, notes.notes, isLocal, sleep).chat('m', question('a'), token => tokens.push(token), live());
		assert.deepStrictEqual([stats, tokens, delays, meanwhile, notes.said, inner.log, line(held, 'm')], [
			{ replyTokens: 6 },
			['answer'],
			BUSY_BACKOFF_MS.slice(0, 2),
			['b < ', 'b < '],
			['acquired m', 'busy 0 1000', 'acquired m', 'busy 1 2000', 'acquired m'],
			['start a', 'end a', 'start a', 'end a', 'start a', 'end a'],
			'- < ',
		]);
	});

	test('Stop during the wait ends it at once, with the model already given back', async () => {
		const held = gate();
		const inner = new Staged([busy()]);
		const stopper = new AbortController();
		const said: string[] = [];
		const notes: GateNotes = {
			// After the note comes the sleep; the abort lands while it is under way.
			busy: (attempt, nextInMs) => {
				said.push(`busy ${attempt} ${nextInMs}`);
				setTimeout(() => stopper.abort(), 0);
			},
		};
		const began = Date.now();
		const outcome = await new GatedProvider(inner, held, A, notes, isLocal).chat('m', question('a'), () => { }, stopper.signal).then(() => 'answered', (error: Error) => error.message);
		assert.deepStrictEqual([outcome, Date.now() - began < 500, said, inner.log, line(held, 'm')], [
			'stopped',
			true,
			['busy 0 1000'],
			['start a', 'end a'],
			'- < ',
		]);
	});

	test('Stop while queued leaves the queue at once, and nothing is acquired', async () => {
		const held = gate();
		const inner = new Staged();
		const notes = recorder();
		const stopper = new AbortController();
		const other = await held.acquire('m', B);
		const waited = new GatedProvider(inner, held, A, notes.notes, isLocal, never).chat('m', question('a'), () => { }, stopper.signal);
		await drain();
		const queued = line(held, 'm');
		stopper.abort();
		const outcome = await waited.then(() => 'answered', (error: Error) => error.message);
		other.release();
		assert.deepStrictEqual([queued, outcome, notes.said, inner.log, line(held, 'm')], [
			'b < a',
			'The wait for the model was stopped.',
			['waiting m (b)'],
			[],
			'- < ',
		]);
	});

	test('a request already stopped when the model is granted is not sent', async () => {
		// The gate hands a free model to a stopped signal, and so would the wire: the request would
		// die there, after the record had been told the model was acquired.
		const held = gate();
		const inner = new Staged();
		const notes = recorder();
		const stopped = new AbortController();
		stopped.abort();
		const gated = new GatedProvider(inner, held, A, notes.notes, isLocal, never);
		const outcomes = await Promise.all([
			gated.chat('m', question('local'), () => { }, stopped.signal).then(() => 'answered', (error: Error) => error.message),
			gated.complete('anthropic/claude-x', question('remote'), stopped.signal).then(() => 'answered', (error: Error) => error.message),
		]);
		assert.deepStrictEqual([outcomes, notes.said, inner.log, line(held, 'm')], [
			['The request was stopped before it was sent.', 'The request was stopped before it was sent.'],
			[],
			[],
			'- < ',
		]);
	});

	test('any other failure is thrown through unchanged, with the model given back', async () => {
		const held = gate();
		const failure = new Error('Ollama /api/chat failed: HTTP 500 — internal error');
		const gated = new GatedProvider(new Staged([failure]), held, A, {}, isLocal, never);
		const thrown = await gated.chat('m', question('a'), () => { }, live()).then(() => undefined, (error: Error) => error);
		assert.deepStrictEqual([thrown === failure, line(held, 'm')], [true, '- < ']);
	});

	test('a note that throws does not keep the model', async () => {
		// Notes are a caller writing into its record; a record disposed under a running task is the
		// realistic way for one to throw, and the model must not stay held by a task that is gone.
		const held = gate();
		const inner = new Staged();
		const notes: GateNotes = {
			acquired: () => {
				throw new Error('record disposed');
			},
		};
		const outcome = await new GatedProvider(inner, held, A, notes, isLocal, never).chat('m', question('a'), () => { }, live()).then(() => 'answered', (error: Error) => error.message);
		assert.deepStrictEqual([outcome, inner.log, line(held, 'm')], ['record disposed', [], '- < ']);
	});

	test('a busy answer after part of a reply has been drawn is not retried into a reply that reads twice', async () => {
		const held = gate();
		const inner = provider({
			chat: async (_model, _messages, onToken) => {
				onToken('half an answer');
				throw busy();
			},
		});
		const outcome = await new GatedProvider(inner, held, A, {}, isLocal, never).chat('m', question('a'), () => { }, live()).then(() => 'answered', (error: Error) => error.message);
		assert.deepStrictEqual([outcome, line(held, 'm')], [BUSY, '- < ']);
	});

	test('thinking drawn or a tool call acted on counts as part of the answer, and still reaches the caller', async () => {
		const held = gate();
		const heard: string[] = [];
		const busyAfter = (say: (options: CompletionOptions) => void): ModelProvider => provider({
			chat: async (_model, _messages, _onToken, _signal, options) => {
				say(options ?? {});
				throw busy();
			},
		});
		const options: CompletionOptions = {
			onThought: text => { heard.push(`thought ${text}`); },
			onToolCall: call => { heard.push(`call ${call.name}`); },
		};
		const outcomes: string[] = [];
		for (const inner of [
			busyAfter(one => one.onThought?.('let me see')),
			busyAfter(one => one.onToolCall?.({ id: 'call_1', name: 'read_file', input: {}, rawInput: '{}' })),
		]) {
			outcomes.push(await new GatedProvider(inner, held, A, {}, isLocal, never).chat('m', question('a'), () => { }, live(), options).then(() => 'answered', (error: Error) => error.message));
		}
		assert.deepStrictEqual([outcomes, heard, line(held, 'm')], [
			[BUSY, BUSY],
			['thought let me see', 'call read_file'],
			'- < ',
		]);
	});

	test('after ten minutes of busy answers the failure carries the server\'s own words', async () => {
		const held = gate();
		const inner = new Staged(Array.from({ length: 30 }, busy));
		const notes = recorder();
		let clock = 0;
		const delays: number[] = [];
		const sleep: Sleep = async ms => {
			delays.push(ms);
			clock += ms;
		};
		const gated = new GatedProvider(inner, held, A, notes.notes, isLocal, sleep, () => clock);
		const outcome = await gated.chat('m', question('a'), () => { }, live()).then(() => 'answered', (error: Error) => error.message);
		// Twenty-five requests and twenty-four waits: the model is taken again after the last wait,
		// and it is the answer to that request that runs out the clock.
		assert.deepStrictEqual([outcome, delays, delays.reduce((sum, one) => sum + one, 0), inner.log.length, notes.said.slice(-2), line(held, 'm')], [
			`Ollama stayed busy for 10 minutes: ${BUSY}`,
			[...BUSY_BACKOFF_MS, ...Array.from({ length: 18 }, () => 30000)],
			MOST_BUSY_WAIT_MS,
			50,
			['busy 23 30000', 'acquired m'],
			'- < ',
		]);
	});

	test('the busy clock starts at the first busy answer, not at the request', async () => {
		const held = gate();
		const inner = new Staged();
		let clock = 0;
		const gated = new GatedProvider(inner, held, A, {}, isLocal, async ms => { clock += ms; }, () => clock);
		const first = gated.chat('m', question('a'), () => { }, live());
		await drain();
		// Nine minutes on the server before it first says it is full, then seven busy answers whose
		// waits add up to a minute: a clock started at the request would call that ten minutes and
		// give up on the seventh, and one started at the first busy answer has nine minutes left.
		clock = 9 * 60 * 1000;
		for (let attempt = 0; attempt < 7; attempt++) {
			inner.finish('a', busy());
			await drain();
		}
		inner.finish('a', 'answer');
		assert.deepStrictEqual([await first, clock, inner.log.length], [{ replyTokens: 6 }, 9 * 60 * 1000 + 90000, 16]);
	});

	test('complete() takes the same turn as chat(), and is retried the same way', async () => {
		const held = gate();
		const inner = new Staged();
		const notes = recorder();
		const a = new GatedProvider(inner, held, A, {}, isLocal, never);
		const b = new GatedProvider(inner, held, B, notes.notes, isLocal, never);
		const one = a.chat('m', question('a'), () => { }, live());
		const two = b.complete('m', question('b'), live());
		const whileHeld = [await settled(two), [...inner.log]];
		inner.finish('a');
		await drain();
		inner.finish('b', 'the whole answer');
		const delays: number[] = [];
		const retried = await new GatedProvider(new Staged([busy(), 'ok']), held, C, {}, isLocal, async ms => { delays.push(ms); }).complete('m', question('c'), live());
		assert.deepStrictEqual([whileHeld, await one, await two, inner.log, notes.said, retried, delays], [
			['pending', ['start a']],
			{ replyTokens: 4 },
			'the whole answer',
			['start a', 'end a', 'start b', 'end b'],
			['waiting m (a)', 'acquired m'],
			'ok',
			[1000],
		]);
	});

	test('every other member delegates verbatim, and optional ones exist only where the inner has them', async () => {
		const held = gate();
		const calls: string[] = [];
		// `Required` on purpose: a member added to the interface and not here is a compile error,
		// and once here the assertion below demands the wrapper hands it on.
		const full: Required<ModelProvider> = {
			id: 'full',
			displayName: 'Full',
			status: async () => {
				calls.push('status');
				return { available: true, baseUrl: 'http://x' };
			},
			listModels: async () => {
				calls.push('listModels');
				return [{ name: 'm' }];
			},
			pullModel: async (model, onProgress) => {
				calls.push(`pullModel ${model}`);
				onProgress({ status: 'pulling' });
			},
			chat: async (model, messages, onToken) => {
				calls.push(`chat ${model} ${labelOf(messages)}`);
				onToken('hi');
				return { replyTokens: 1 };
			},
			complete: async (model, messages) => {
				calls.push(`complete ${model} ${labelOf(messages)}`);
				return 'whole';
			},
			infill: async (model, prefix, suffix, onToken) => {
				calls.push(`infill ${model} ${prefix}|${suffix}`);
				onToken('gap');
				return { replyTokens: 1 };
			},
			generate: async (model, prompt, onToken) => {
				calls.push(`generate ${model} ${prompt}`);
				onToken('raw');
				return { replyTokens: 1 };
			},
			canInfill: async model => {
				calls.push(`canInfill ${model}`);
				return true;
			},
			embed: async (model, texts) => {
				calls.push(`embed ${model} ${texts.join(',')}`);
				return [new Float32Array([1, 0])];
			},
			canEmbed: async model => {
				calls.push(`canEmbed ${model}`);
				return true;
			},
			supportsTools: async model => {
				calls.push(`supportsTools ${model}`);
				return true;
			},
			supportsVision: async model => {
				calls.push(`supportsVision ${model}`);
				return false;
			},
			contextLimit: async model => {
				calls.push(`contextLimit ${model}`);
				return 8192;
			},
		};
		const gated = new GatedProvider(full, held, A, {}, isLocal, never);
		const heard: string[] = [];
		const progress: string[] = [];
		const returned = [
			gated.id,
			gated.displayName,
			await gated.status(),
			await gated.listModels(),
			await gated.pullModel('p', one => progress.push(one.status), live()),
			await gated.chat('m', question('q'), token => heard.push(token), live()),
			await gated.complete('m', question('w'), live()),
			await gated.infill?.('i', 'pre', 'suf', token => heard.push(token), live()),
			await gated.generate?.('g', 'all', token => heard.push(token), live()),
			await gated.canInfill?.('i'),
			await gated.embed?.('e', ['x', 'y'], live()),
			await gated.canEmbed?.('e'),
			await gated.supportsTools?.('t'),
			await gated.supportsVision?.('v'),
			await gated.contextLimit?.('c'),
		];
		const shape = (one: GatedProvider) => (Object.keys(full) as (keyof ModelProvider)[]).map(name => `${name}: ${typeof one[name]}`);
		// Absent, not present-and-undefined: the members the inner lacks are not own properties either.
		const owned = (one: GatedProvider) => Object.keys(one).filter(name => Object.keys(full).includes(name));
		const bare = new GatedProvider(new Staged(), held, A);
		assert.deepStrictEqual([calls, returned, heard, progress, shape(gated), shape(bare), owned(gated), owned(bare)], [
			['status', 'listModels', 'pullModel p', 'chat m q', 'complete m w', 'infill i pre|suf', 'generate g all', 'canInfill i', 'embed e x,y', 'canEmbed e', 'supportsTools t', 'supportsVision v', 'contextLimit c'],
			['full', 'Full', { available: true, baseUrl: 'http://x' }, [{ name: 'm' }], undefined, { replyTokens: 1 }, 'whole', { replyTokens: 1 }, { replyTokens: 1 }, true, [new Float32Array([1, 0])], true, true, false, 8192],
			['hi', 'gap', 'raw'],
			['pulling'],
			['id: string', 'displayName: string', 'status: function', 'listModels: function', 'pullModel: function', 'chat: function', 'complete: function', 'infill: function', 'generate: function', 'canInfill: function', 'embed: function', 'canEmbed: function', 'supportsTools: function', 'supportsVision: function', 'contextLimit: function'],
			['id: string', 'displayName: string', 'status: function', 'listModels: function', 'pullModel: function', 'chat: function', 'complete: function', 'infill: undefined', 'generate: undefined', 'canInfill: undefined', 'embed: undefined', 'canEmbed: undefined', 'supportsTools: undefined', 'supportsVision: undefined', 'contextLimit: undefined'],
			['infill', 'generate', 'canInfill', 'embed', 'canEmbed', 'supportsTools', 'supportsVision', 'contextLimit'],
			[],
		]);
	});

	test('infill and embed pass a held model straight through: they serve other models by design', async () => {
		const held = gate();
		const inner = provider({
			infill: async () => ({ replyTokens: 1 }),
			embed: async () => [new Float32Array([1])],
			chat: () => new Promise<CompletionStats>(() => { /* held open; the point is that chat waits and the others do not */ }),
		});
		const gated = new GatedProvider(inner, held, A, {}, isLocal, never);
		const other = await held.acquire('m', B);
		const states = [
			await settled(gated.infill!('m', 'pre', 'suf', () => { }, live())),
			await settled(gated.embed!('m', ['x'], live())),
			await settled(gated.chat('m', question('a'), () => { }, live())),
			line(held, 'm'),
		];
		other.release();
		assert.deepStrictEqual(states, ['resolved', 'resolved', 'pending', 'b < a']);
	});

	test('abortableSleep waits, or ends at once with "stopped" when the signal says so', async () => {
		const timers = () => process.getActiveResourcesInfo().filter(one => one === 'Timeout').length;
		const already = new AbortController();
		already.abort();
		const midway = new AbortController();
		const before = timers();
		const cut = abortableSleep(10000, midway.signal);
		const armed = timers() - before;
		midway.abort();
		const cleared = timers() - before;
		const outcomes = await Promise.all([
			abortableSleep(1, live()).then(() => 'slept', (error: Error) => error.message),
			abortableSleep(10000, already.signal).then(() => 'slept', (error: Error) => error.message),
			cut.then(() => 'slept', (error: Error) => error.message),
		]);
		// One timer while it waits and none after Stop: a leaked one holds the host for ten seconds.
		assert.deepStrictEqual([outcomes, armed, cleared], [['slept', 'stopped', 'stopped'], 1, 0]);
	});
});
