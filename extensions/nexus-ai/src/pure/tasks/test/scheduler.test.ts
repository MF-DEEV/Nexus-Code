/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { BUSY_BACKOFF_MS, busyDelay, Holder, isServerBusy, Lease, ModelGate, MOST_BUSY_WAIT_MS, planNext } from '../scheduler';

/** Local unless it names a service, which is the rule `splitModel` gives the real gate. */
function gate(): ModelGate {
	return new ModelGate(model => !model.includes('/'));
}

const PANEL: Holder = { id: 'panel', title: 'the panel', first: true };
const A: Holder = { id: 'a', title: '"Fix the tests"' };
const B: Holder = { id: 'b', title: '"Add retries"' };
const C: Holder = { id: 'c', title: '"Rename helpers"' };

/** Whether a promise has settled by the time the microtasks drain, without waiting on it. */
async function settled(promise: Promise<unknown>): Promise<'resolved' | 'rejected' | 'pending'> {
	let state: 'resolved' | 'rejected' | 'pending' = 'pending';
	promise.then(() => { state = 'resolved'; }, () => { state = 'rejected'; });
	await Promise.resolve();
	await Promise.resolve();
	return state;
}

/** The gate's view of one model, in one line. */
function line(held: ModelGate, model: string): string {
	return `${held.holderOf(model)?.id ?? '-'} < ${held.queueFor(model).map(one => one.id).join(',')}`;
}

suite('Nexus AI - who goes next, and who has the model', () => {

	test('slots go to the oldest queued tasks, as many as are free', () => {
		assert.deepStrictEqual([
			planNext({ maxParallel: 3, running: ['r1'], queued: [{ id: 'q3', enqueuedAt: 30 }, { id: 'q1', enqueuedAt: 10 }, { id: 'q2', enqueuedAt: 20 }] }),
			planNext({ maxParallel: 3, running: ['r1', 'r2', 'r3'], queued: [{ id: 'q1', enqueuedAt: 10 }] }),
			planNext({ maxParallel: 1, running: ['r1', 'r2'], queued: [{ id: 'q1', enqueuedAt: 10 }] }),
			planNext({ maxParallel: 2, running: [], queued: [] }),
			planNext({ maxParallel: 2, running: ['q1'], queued: [{ id: 'q1', enqueuedAt: 10 }, { id: 'q2', enqueuedAt: 10 }, { id: 'q3', enqueuedAt: 10 }] }),
		], [
			['q1', 'q2'],
			[],
			[],
			[],
			['q2'],
		]);
	});

	test('two holders on one local model take turns, and the hand-over is immediate', async () => {
		const held = gate();
		const first = await held.acquire('qwen2.5-coder:7b', A);
		const second = held.acquire('qwen2.5-coder:7b', B);
		const before = [line(held, 'qwen2.5-coder:7b'), await settled(second)];
		first.release();
		const after = [line(held, 'qwen2.5-coder:7b'), await settled(second)];
		(await second).release();
		assert.deepStrictEqual([before, after, line(held, 'qwen2.5-coder:7b')], [
			['a < b', 'pending'],
			['b < ', 'resolved'],
			'- < ',
		]);
	});

	test('the panel overtakes a waiting task, and waits its turn behind another panel request', async () => {
		const held = gate();
		const first = await held.acquire('m', A);
		const b = held.acquire('m', B);
		const p1 = held.acquire('m', PANEL);
		const p2 = held.acquire('m', { ...PANEL, id: 'panel-2' });
		const c = held.acquire('m', C);
		const order: string[] = [line(held, 'm')];
		first.release();
		order.push(line(held, 'm'));
		(await p1).release();
		order.push(line(held, 'm'));
		(await p2).release();
		order.push(line(held, 'm'));
		(await b).release();
		order.push(line(held, 'm'));
		(await c).release();
		order.push(line(held, 'm'));
		assert.deepStrictEqual(order, [
			'a < panel,panel-2,b,c',
			'panel < panel-2,b,c',
			'panel-2 < b,c',
			'b < c',
			'c < ',
			'- < ',
		]);
	});

	test('a cloud model is never held and never queued', async () => {
		const held = gate();
		const one = held.acquire('anthropic/claude-sonnet-4', A);
		const two = held.acquire('anthropic/claude-sonnet-4', B);
		const states = [await settled(one), await settled(two)];
		(await one).release();
		assert.deepStrictEqual([states, line(held, 'anthropic/claude-sonnet-4'), held.sharing().size], [['resolved', 'resolved'], '- < ', 0]);
	});

	test('two different local models are two lines', async () => {
		const held = gate();
		const one = held.acquire('qwen2.5-coder:7b', A);
		const two = held.acquire('llama3.1:8b', B);
		assert.deepStrictEqual([await settled(one), await settled(two), line(held, 'qwen2.5-coder:7b'), line(held, 'llama3.1:8b')], ['resolved', 'resolved', 'a < ', 'b < ']);
	});

	test('what sharing() says is who is on each model, holder first', async () => {
		const held = gate();
		await held.acquire('m', A);
		void held.acquire('m', B);
		await held.acquire('n', C);
		const shared = [...held.sharing()].map(([model, holders]) => `${model}: ${holders.map(one => one.title).join(', ')}`);
		assert.deepStrictEqual(shared, ['m: "Fix the tests", "Add retries"', 'n: "Rename helpers"']);
	});

	test('releasing twice, or releasing a lease that was already handed on, changes nothing', async () => {
		const held = gate();
		const first = await held.acquire('m', A);
		const second = held.acquire('m', B);
		first.release();
		first.release();
		const seen = [line(held, 'm')];
		const lease: Lease = await second;
		first.release();
		seen.push(line(held, 'm'));
		lease.release();
		lease.release();
		seen.push(line(held, 'm'));
		assert.deepStrictEqual(seen, ['b < ', 'b < ', '- < ']);
	});

	test('a wait that is stopped leaves the queue, and the model goes to whoever is still waiting', async () => {
		const held = gate();
		const first = await held.acquire('m', A);
		const stopper = new AbortController();
		const b = held.acquire('m', B, stopper.signal);
		const c = held.acquire('m', C);
		stopper.abort();
		const afterAbort = [await settled(b), line(held, 'm')];
		first.release();
		const afterRelease = [await settled(c), line(held, 'm')];
		const alreadyStopped = new AbortController();
		alreadyStopped.abort();
		const refused = await settled(held.acquire('m', A, alreadyStopped.signal));
		const message = await b.then(() => '', (error: Error) => error.message);
		assert.deepStrictEqual([afterAbort, afterRelease, refused, message], [
			['rejected', 'a < c'],
			['resolved', 'c < '],
			'rejected',
			'The wait for the model was stopped.',
		]);
	});

	test('a stopped signal on a free model still gets the model', async () => {
		const held = gate();
		const stopped = new AbortController();
		stopped.abort();
		assert.deepStrictEqual(await settled(held.acquire('m', A, stopped.signal)), 'resolved');
	});

	test('a full server is told apart from a broken request', () => {
		assert.deepStrictEqual([
			isServerBusy('Ollama /api/chat failed: HTTP 503 — server busy, please try again.  maximum pending requests exceeded'),
			isServerBusy('Ollama /api/chat failed: HTTP 503'),
			isServerBusy('Server Busy'),
			isServerBusy('Ollama /api/chat failed: HTTP 500 — internal error'),
			isServerBusy('Ollama /api/chat failed: HTTP 404 — model "x" not found'),
			isServerBusy('fetch failed'),
			isServerBusy('HTTP 5030'),
			isServerBusy(''),
		], [true, true, true, false, false, false, false, false]);
	});

	test('the busy sentence is still the one the Ollama provider writes', () => {
		// The busy test above is built on this template; a reworded provider must reword the test.
		const source = readFileSync(join(__dirname, '..', '..', '..', '..', 'src', 'providers', 'ollamaProvider.ts'), 'utf8');
		assert.deepStrictEqual([
			source.includes('`Ollama ${endpoint} failed: HTTP ${response.status}'),
			source.includes('describeFailure(\'/api/chat\', response)'),
		], [true, true]);
	});

	test('the wait grows and then stops growing', () => {
		assert.deepStrictEqual([
			BUSY_BACKOFF_MS,
			[0, 1, 2, 3, 4, 5, 6, 9, -1, 2.7].map(busyDelay),
			MOST_BUSY_WAIT_MS,
		], [
			[1000, 2000, 4000, 8000, 15000, 30000],
			[1000, 2000, 4000, 8000, 15000, 30000, 30000, 30000, 1000, 4000],
			600000,
		]);
	});
});
