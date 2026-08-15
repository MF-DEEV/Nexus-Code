/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { InstallProgress, InstallSettled, ModelInstaller } from '../modelInstaller';
import { ChatMessage, CompletionStats, ModelInfo, ModelProvider, ProviderStatus, PullProgress } from '../providers/modelProvider';

class Pullable implements ModelProvider {

	readonly id = 'test';
	readonly displayName = 'Test';
	readonly started: string[] = [];
	private settle: ((value: void) => void) | undefined;
	private fail: ((error: Error) => void) | undefined;
	private report: ((progress: PullProgress) => void) | undefined;
	private signal: AbortSignal | undefined;

	async status(): Promise<ProviderStatus> {
		return { available: true, baseUrl: 'test' };
	}

	async listModels(): Promise<ModelInfo[]> {
		return [];
	}

	pullModel(model: string, onProgress: (progress: PullProgress) => void, signal: AbortSignal): Promise<void> {
		this.started.push(model);
		this.report = onProgress;
		this.signal = signal;
		return new Promise<void>((resolve, reject) => {
			this.settle = resolve;
			this.fail = reject;
			signal.addEventListener('abort', () => reject(new Error('aborted')));
		});
	}

	async chat(_model: string, _messages: readonly ChatMessage[], _onToken: (token: string) => void, _signal: AbortSignal): Promise<CompletionStats> {
		return {};
	}

	async complete(): Promise<string> {
		return '';
	}

	progress(progress: PullProgress): void {
		this.report?.(progress);
	}

	onAbort(listener: () => void): void {
		this.signal?.addEventListener('abort', listener);
	}

	finish(): void {
		this.settle?.();
	}

	break(why: string): void {
		this.fail?.(new Error(why));
	}
}

function watch(installer: ModelInstaller): { progress: InstallProgress[]; settled: InstallSettled[] } {
	const seen = { progress: [] as InstallProgress[], settled: [] as InstallSettled[] };
	installer.onProgress(one => seen.progress.push(one));
	installer.onSettled(one => seen.settled.push(one));
	return seen;
}

suite('Nexus AI - installing a model', () => {

	test('a download reports where it has got to, and says so when it lands', async () => {
		const provider = new Pullable();
		const installer = new ModelInstaller(provider);
		const seen = watch(installer);

		const running = installer.install('qwen2.5-coder:7b');
		provider.progress({ status: 'pulling', completed: 50, total: 100 });
		const pullingDuring = installer.pulling;
		provider.finish();
		await running;

		assert.deepStrictEqual({
			pullingDuring,
			pullingAfter: installer.pulling,
			progress: seen.progress,
			settled: seen.settled,
		}, {
			pullingDuring: 'qwen2.5-coder:7b',
			pullingAfter: undefined,
			progress: [
				{ model: 'qwen2.5-coder:7b', status: 'starting' },
				{ model: 'qwen2.5-coder:7b', status: 'pulling', completed: 50, total: 100 },
			],
			settled: [{ model: 'qwen2.5-coder:7b' }],
		});
	});

	test('a download that fails reports why, and is no longer running', async () => {
		const provider = new Pullable();
		const installer = new ModelInstaller(provider);
		const seen = watch(installer);

		const running = installer.install('ghost:7b');
		provider.break('model not found');
		await running;

		assert.deepStrictEqual({ settled: seen.settled, pulling: installer.pulling }, {
			settled: [{ model: 'ghost:7b', error: 'model not found' }],
			pulling: undefined,
		});
	});

	test('cancelling is reported as cancelled, never as a failure', async () => {
		const provider = new Pullable();
		const installer = new ModelInstaller(provider);
		const seen = watch(installer);

		const running = installer.install('llama3.2:3b');
		installer.cancel();
		await running;

		assert.deepStrictEqual(seen.settled, [{ model: 'llama3.2:3b', cancelled: true }]);
	});

	test('starting a second download stops the first, and the first cannot then clear the second', async () => {
		const provider = new Pullable();
		const installer = new ModelInstaller(provider);
		const seen = watch(installer);

		const first = installer.install('one:7b');
		const second = installer.install('two:7b');
		await first;

		assert.deepStrictEqual({
			started: provider.started,
			settledSoFar: seen.settled,
			stillPulling: installer.pulling,
		}, {
			started: ['one:7b', 'two:7b'],
			settledSoFar: [{ model: 'one:7b', cancelled: true }],
			stillPulling: 'two:7b',
		});

		provider.finish();
		await second;

		assert.deepStrictEqual({ settled: seen.settled, pulling: installer.pulling }, {
			settled: [{ model: 'one:7b', cancelled: true }, { model: 'two:7b' }],
			pulling: undefined,
		});
	});

	test('a listener that has gone stops hearing about it', async () => {
		const provider = new Pullable();
		const installer = new ModelInstaller(provider);
		const heard: InstallProgress[] = [];
		const listening = installer.onProgress(one => heard.push(one));

		const running = installer.install('one:7b');
		listening.dispose();
		provider.progress({ status: 'pulling' });
		provider.finish();
		await running;

		assert.deepStrictEqual(heard, [{ model: 'one:7b', status: 'starting' }]);
	});

	test('disposing stops whatever is downloading, and tells nobody who is going away with it', async () => {
		const provider = new Pullable();
		const installer = new ModelInstaller(provider);
		const seen = watch(installer);
		let stopped = false;

		const running = installer.install('one:7b');
		provider.onAbort(() => { stopped = true; });
		installer.dispose();
		await running;

		assert.deepStrictEqual({ stopped, settled: seen.settled, pulling: installer.pulling }, {
			stopped: true,
			settled: [],
			pulling: undefined,
		});
	});
});
