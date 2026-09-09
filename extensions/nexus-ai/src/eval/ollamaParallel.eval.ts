/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// How many requests one local model really answers at once.
//
// Not a test: it needs a live Ollama and a chat model, takes a minute, and its numbers go into
// docs/MEASUREMENTS.md rather than into an assertion. Run with `npm run eval-ollama-parallel`.
//
// The question it answers decides the shape of background tasks. Two tasks on the same local
// model either run side by side or take turns, and nothing on the wire says which: `/api/ps`
// reports a loaded model's size and context but not how many requests it serves at a time, and
// `OLLAMA_NUM_PARALLEL` is an environment variable of a process this editor did not start. So it
// is measured. One, two and three identical requests are sent at once and the wall time of each
// batch is compared with the time each request spent generating on its own (`eval_duration`): a
// server that serves them in parallel finishes the batch in about the time of one request, and a
// server that takes turns finishes it in about the sum.
//
// The model is warmed first, because the first request after a start pays the load (hundreds of
// milliseconds to seconds, reported as `load_duration`) and would make "one" look slower than
// "two". Every batch is run several times and the median is what goes in the table.

const OLLAMA = process.env['NEXUS_OLLAMA'] ?? 'http://localhost:11434';
const MODEL = process.env['NEXUS_CHAT_MODEL'] ?? 'qwen2.5-coder:7b';
const ROUNDS = Math.max(1, Number(process.env['NEXUS_EVAL_ROUNDS'] ?? 3));
const TOKENS = Math.max(16, Number(process.env['NEXUS_EVAL_TOKENS'] ?? 96));
const BATCHES = [1, 2, 3];

interface Generated {
	readonly evalMs: number;
	readonly loadMs: number;
	readonly totalMs: number;
	readonly tokens: number;
	readonly wallMs: number;
}

interface Batch {
	readonly size: number;
	readonly wallMs: number;
	readonly requests: readonly Generated[];
}

async function reachable(): Promise<string | undefined> {
	try {
		const response = await fetch(`${OLLAMA}/api/version`);
		if (!response.ok) {
			return undefined;
		}
		const body = await response.json() as { version?: string };
		return body.version ?? 'unknown';
	} catch {
		return undefined;
	}
}

/** One request, and what the server said it spent on it. Each request gets a different prompt so nothing is cached. */
async function generate(tag: string): Promise<Generated> {
	const started = Date.now();
	const response = await fetch(`${OLLAMA}/api/generate`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			model: MODEL,
			prompt: `Write a JavaScript function that sums an array of numbers. Variant ${tag}.`,
			stream: false,
			options: { num_predict: TOKENS, temperature: 0 },
		}),
	});
	if (!response.ok) {
		throw new Error(`/api/generate answered HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
	}
	const body = await response.json() as { eval_count?: number; eval_duration?: number; load_duration?: number; total_duration?: number };
	return {
		evalMs: Math.round((body.eval_duration ?? 0) / 1e6),
		loadMs: Math.round((body.load_duration ?? 0) / 1e6),
		totalMs: Math.round((body.total_duration ?? 0) / 1e6),
		tokens: body.eval_count ?? 0,
		wallMs: Date.now() - started,
	};
}

async function batch(size: number, round: number): Promise<Batch> {
	const started = Date.now();
	const requests = await Promise.all(Array.from({ length: size }, (_, at) => generate(`${size}-${round}-${at}`)));
	return { size, wallMs: Date.now() - started, requests };
}

function median(values: readonly number[]): number {
	const sorted = [...values].sort((left, right) => left - right);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

function seconds(ms: number): string {
	return `${(ms / 1000).toFixed(2).replace('.', ',')} s`;
}

async function loaded(): Promise<string> {
	try {
		const response = await fetch(`${OLLAMA}/api/ps`);
		const body = await response.json() as { models?: { name: string; size_vram?: number; context_length?: number }[] };
		const one = body.models?.find(model => model.name === MODEL);
		if (!one) {
			return 'not listed by /api/ps';
		}
		return `size_vram ${Math.round((one.size_vram ?? 0) / 1e6)} MB, context_length ${one.context_length ?? '?'} (no num_parallel field exists)`;
	} catch {
		return '/api/ps unreachable';
	}
}

async function main(): Promise<void> {
	const version = await reachable();
	if (!version) {
		console.log(`Ollama is not answering at ${OLLAMA}; nothing measured.`);
		return;
	}
	console.log(`Ollama ${version} at ${OLLAMA}, model ${MODEL}, ${TOKENS} tokens per request, ${ROUNDS} round(s) per batch size.`);

	const warm = await generate('warm');
	console.log(`warm-up: load ${warm.loadMs} ms, eval ${warm.evalMs} ms, ${warm.tokens} tokens`);

	const results: Batch[] = [];
	for (let round = 0; round < ROUNDS; round++) {
		for (const size of BATCHES) {
			const one = await batch(size, round);
			results.push(one);
			const evals = one.requests.map(request => request.evalMs).join(' / ');
			const walls = one.requests.map(request => request.wallMs).join(' / ');
			console.log(`round ${round + 1}, ${size} at once: wall ${one.wallMs} ms; eval per request ${evals} ms; wall per request ${walls} ms`);
		}
	}

	console.log('');
	console.log(`Loaded model: ${await loaded()}`);
	console.log('');
	console.log('| requests at once | batch wall time (median) | `eval_duration` per request (median) | tok/s per request |');
	console.log('|---:|---:|---:|---:|');
	for (const size of BATCHES) {
		const of = results.filter(one => one.size === size);
		const wall = median(of.map(one => one.wallMs));
		const evals = median(of.flatMap(one => one.requests.map(request => request.evalMs)));
		const rate = median(of.flatMap(one => one.requests.map(request => request.evalMs > 0 ? Math.round(request.tokens / (request.evalMs / 1000)) : 0)));
		console.log(`| ${size} | ${seconds(wall)} | ${seconds(evals)} | ${rate} |`);
	}
	const one = median(results.filter(each => each.size === 1).map(each => each.wallMs));
	const three = median(results.filter(each => each.size === 3).map(each => each.wallMs));
	const ratio = one > 0 ? three / one : 0;
	console.log('');
	console.log(ratio > 2.4
		? `Three requests took ${ratio.toFixed(1)}x the time of one: the server takes turns on this model (OLLAMA_NUM_PARALLEL is effectively 1).`
		: ratio > 1.4
			? `Three requests took ${ratio.toFixed(1)}x the time of one: partly parallel - the server batches some of them.`
			: `Three requests took ${ratio.toFixed(1)}x the time of one: the server serves this model in parallel.`);
}

main().catch(error => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
});
