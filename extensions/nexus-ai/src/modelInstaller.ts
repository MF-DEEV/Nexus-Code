/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ModelProvider } from './providers/modelProvider';

export interface InstallProgress {
	readonly model: string;
	readonly status: string;
	readonly completed?: number;
	readonly total?: number;
}

export interface InstallSettled {
	readonly model: string;
	readonly error?: string;
	readonly cancelled?: boolean;
}

export interface Unsubscribe {
	dispose(): void;
}

class Listeners<T> {

	private readonly held = new Set<(value: T) => void>();

	readonly add = (listener: (value: T) => void): Unsubscribe => {
		this.held.add(listener);
		return { dispose: () => { this.held.delete(listener); } };
	};

	fire(value: T): void {
		for (const listener of [...this.held]) {
			listener(value);
		}
	}

	clear(): void {
		this.held.clear();
	}
}

export class ModelInstaller {

	private abort: AbortController | undefined;
	private active: string | undefined;
	private readonly progressed = new Listeners<InstallProgress>();
	private readonly finished = new Listeners<InstallSettled>();

	readonly onProgress = this.progressed.add;
	readonly onSettled = this.finished.add;

	constructor(private readonly provider: ModelProvider) { }

	get pulling(): string | undefined {
		return this.active;
	}

	async install(model: string): Promise<void> {
		this.abort?.abort();
		const abort = new AbortController();
		this.abort = abort;
		this.active = model;
		this.progressed.fire({ model, status: 'starting' });
		try {
			await this.provider.pullModel(model, progress => this.progressed.fire({ model, ...progress }), abort.signal);
			this.settle(abort, { model });
		} catch (error) {
			this.settle(abort, abort.signal.aborted
				? { model, cancelled: true }
				: { model, error: error instanceof Error ? error.message : String(error) });
		}
	}

	private settle(abort: AbortController, result: InstallSettled): void {
		if (this.abort === abort) {
			this.abort = undefined;
			this.active = undefined;
		}
		this.finished.fire(result);
	}

	cancel(): void {
		this.abort?.abort();
	}

	dispose(): void {
		this.abort?.abort();
		this.progressed.clear();
		this.finished.clear();
	}
}
