/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// `timeoutMs`, as the router honours it for every backend.
//
// Real timers, a few milliseconds long, rather than fakes: the deadline is an `AbortSignal` handed
// to the backend, and what is under test is that the backend's own reaction to it - a fetch that
// throws, a socket that fails in words of its own, a CLI that quietly returns what it had - ends in
// the same sentence for the caller, while the caller's own Stop goes on being its own.

import * as assert from 'assert';
import { CompletionOptions, ModelProvider } from '../modelProvider';
import { ModelRouter } from '../modelRouter';

/**
 * How the fake backend meets a request once it is stopped: it throws the reason, as fetch does; it
 * fails in words of its own, as a dropped socket does; it hands back what it had, as the CLI does;
 * or it takes a while to wind down before throwing. `answers` and `fails` never wait to be stopped.
 */
type Behaviour = 'answers' | 'fails' | 'hangs' | 'fails its own way' | 'returns what it had' | 'winds down slowly';

/** The request as the backend meets it, given the signal it was handed and the answer it would give. */
function meet<T>(behaviour: Behaviour, signal: AbortSignal, answer: T): Promise<T> {
	if (behaviour === 'answers') {
		return Promise.resolve(answer);
	}
	if (behaviour === 'fails') {
		return Promise.reject(new Error('model not found'));
	}
	return new Promise<T>((resolve, reject) => {
		const reason = () => signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason));
		const stop = () => {
			switch (behaviour) {
				case 'hangs': reject(reason()); break;
				case 'fails its own way': reject(new Error('socket hang up')); break;
				case 'returns what it had': resolve(answer); break;
				case 'winds down slowly': setTimeout(() => reject(reason()), 30); break;
			}
		};
		if (signal.aborted) {
			stop();
			return;
		}
		signal.addEventListener('abort', stop, { once: true });
	});
}

/** A local backend that meets every request the same way and remembers the signal it was handed. */
function backend(behaviour: Behaviour, received: AbortSignal[] = []): ModelProvider {
	return {
		id: 'fake',
		displayName: 'Fake',
		status: async () => ({ available: true, baseUrl: '' }),
		listModels: async () => [],
		pullModel: async () => { },
		chat: (_model, _messages, _onToken, signal) => {
			received.push(signal);
			return meet(behaviour, signal, { replyTokens: 1 });
		},
		complete: (_model, _messages, signal) => {
			received.push(signal);
			return meet(behaviour, signal, 'the answer');
		},
		infill: (_model, _prefix, _suffix, _onToken, signal) => {
			received.push(signal);
			return meet(behaviour, signal, { replyTokens: 1 });
		},
	};
}

function router(local: ModelProvider): ModelRouter {
	return new ModelRouter(local, { providerFor: () => undefined, models: () => [], ready: async () => { } });
}

const METHODS = ['chat', 'complete', 'infill'] as const;
type Method = typeof METHODS[number];

/** A caller that presses Stop part of the way through, as the reader does. */
function stoppedAfter(ms: number): AbortSignal {
	const stop = new AbortController();
	setTimeout(() => stop.abort(new Error('stopped by the reader')), ms);
	return stop.signal;
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** One request through the router, as the sentence a caller would be left with. */
function ask(provider: ModelRouter, method: Method, signal: AbortSignal, options: CompletionOptions): Promise<string> {
	const asked = method === 'chat'
		? provider.chat('qwen2.5-coder:7b', [], () => { }, signal, options)
		: method === 'complete'
			? provider.complete('qwen2.5-coder:7b', [], signal, options)
			: provider.infill('qwen2.5-coder:7b', 'before', 'after', () => { }, signal, options);
	return asked.then(answer => `answered ${JSON.stringify(answer)}`, (error: Error) => error.message);
}

suite('Nexus AI - model router deadline', () => {

	test('a request that runs past timeoutMs is abandoned, and says so, however the backend stops', async () => {
		const outcomes: Record<string, Record<string, string | boolean>> = {};
		for (const method of METHODS) {
			const hung: AbortSignal[] = [];
			const live = () => new AbortController().signal;
			outcomes[method] = {
				hangs: await ask(router(backend('hangs', hung)), method, live(), { timeoutMs: 20 }),
				hungSignalAborted: hung[0].aborted,
				failsItsOwnWay: await ask(router(backend('fails its own way')), method, live(), { timeoutMs: 20 }),
				returnsWhatItHad: await ask(router(backend('returns what it had')), method, live(), { timeoutMs: 20 }),
				inTime: await ask(router(backend('answers')), method, live(), { timeoutMs: 60000 }),
				failsOnItsOwn: await ask(router(backend('fails')), method, live(), { timeoutMs: 60000 }),
				callerStops: await ask(router(backend('hangs')), method, stoppedAfter(5), { timeoutMs: 60000 }),
				callerStopsAndItReturnsWhatItHad: await ask(router(backend('returns what it had')), method, stoppedAfter(5), { timeoutMs: 60000 }),
				callerStopsWhileItWindsDownPastTheDeadline: await ask(router(backend('winds down slowly')), method, stoppedAfter(5), { timeoutMs: 20 }),
			};
		}

		const late = 'qwen2.5-coder:7b did not finish answering within 20 ms.';
		const expected = (answer: string) => ({
			hangs: late,
			hungSignalAborted: true,
			failsItsOwnWay: late,
			returnsWhatItHad: late,
			inTime: `answered ${answer}`,
			failsOnItsOwn: 'model not found',
			callerStops: 'stopped by the reader',
			callerStopsAndItReturnsWhatItHad: `answered ${answer}`,
			callerStopsWhileItWindsDownPastTheDeadline: 'stopped by the reader',
		});
		assert.deepStrictEqual(outcomes, {
			chat: expected('{"replyTokens":1}'),
			complete: expected('"the answer"'),
			infill: expected('{"replyTokens":1}'),
		});
	});

	// A timer left running would abort the signal the backend still holds, long after it answered.
	test('the deadline is put away once the request has settled', async () => {
		const received: AbortSignal[] = [];
		for (const method of METHODS) {
			await ask(router(backend('answers', received)), method, new AbortController().signal, { timeoutMs: 20 });
			await ask(router(backend('fails', received)), method, new AbortController().signal, { timeoutMs: 20 });
		}
		await sleep(50);

		assert.deepStrictEqual(received.map(signal => signal.aborted), [false, false, false, false, false, false]);
	});

	test('the deadline is said in seconds once it is a second or more', async () => {
		assert.strictEqual(
			await ask(router(backend('hangs')), 'complete', new AbortController().signal, { timeoutMs: 1500 }),
			'qwen2.5-coder:7b did not finish answering within 1.5 s.');
	});

	// 2^31 ms and beyond is past what a timer can wait, and Node fires such a timer at once - so a
	// reader who writes a huge number to mean "never" would have every answer refused immediately.
	test('with no usable timeoutMs the caller\'s own signal is handed on untouched', async () => {
		const handedOn: Record<string, boolean[]> = {};
		for (const method of METHODS) {
			handedOn[method] = [];
			for (const timeoutMs of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31, 3e9]) {
				const received: AbortSignal[] = [];
				const signal = new AbortController().signal;
				await ask(router(backend('answers', received)), method, signal, { timeoutMs });
				handedOn[method].push(received[0] === signal);
			}
		}
		const all = [true, true, true, true, true, true, true];
		assert.deepStrictEqual(handedOn, { chat: all, complete: all, infill: all });
	});
});
