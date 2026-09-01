/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Whether the search is worth having, measured rather than asserted.
//
// Everything else in this feature is a unit test: it says the arithmetic is the arithmetic and the
// bytes round-trip. None of that answers the only question that matters - does asking this index a
// question in English find the file that answers it - and that question has no correct answer to
// assert, only a number that is better or worse than the number the other design got.
//
// So this is not a test and is deliberately not named like one: `*.eval.ts` can never be picked up
// by the mocha glob. It needs a live Ollama with an embedding model, which CI does not have and
// should not have, and it takes minutes rather than milliseconds. It is run by hand, and the numbers
// it prints are the ones quoted in the settings descriptions and in docs/MEASUREMENTS.md.
//
// The corpus is the Nexus code rather than the whole fork: 250-odd files that this repository's own
// documentation describes in prose, which is what makes it possible to write thirty questions with
// known answers. Measuring against a hundred thousand files of inherited VS Code would be measuring
// something nobody here can check.
//
//   node extensions/nexus-ai/out/eval/retrieval.eval.js

import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';
import { Bm25Doc, buildBm25, searchBm25 } from '../pure/index/bm25';
import { chunkFile } from '../pure/index/chunk';
import { documentText, profileFor, queryText, storedDims } from '../pure/index/embedProfiles';
import { idsOf, rrf } from '../pure/index/fuse';
import { shouldIndex } from '../pure/index/ignore';
import { mergeHits } from '../pure/index/retrieval';
import { cosineTop, l2Normalise, truncateMrl } from '../pure/index/vectors';

const ROOT = join(__dirname, '../../../..');
const CORPUS = [
	'extensions/nexus-ai/src', 'extensions/nexus-ai/media',
	'extensions/nexus-graph/src', 'extensions/nexus-graph/media',
	'extensions/nexus-blueprint/src', 'extensions/nexus-blueprint/media',
	'src/vs/workbench/contrib/nexus', 'docs',
];
const OLLAMA = process.env['NEXUS_OLLAMA'] ?? 'http://localhost:11434';
const MODEL = process.env['NEXUS_EMBED_MODEL'] ?? 'nomic-embed-text';
const BATCH = 64;
const AT = [1, 5, 10];

interface Question {
	readonly q: string;
	readonly targets: readonly string[];
}

interface Piece {
	readonly path: string;
	readonly symbol: string;
	readonly startLine: number;
	readonly endLine: number;
	readonly text: string;
}

function walk(directory: string, into: string[]): void {
	let entries: string[];
	try {
		entries = readdirSync(directory);
	} catch {
		return;
	}
	for (const entry of entries) {
		const full = join(directory, entry);
		const stat = statSync(full);
		const path = relative(ROOT, full).replace(/\\/g, '/');
		// Not this directory. The questions are in a file in the corpus, and a question matches its
		// own text better than it matches anything else in the repository - which is why the first
		// run of this reported a recall@1 of exactly zero for the lexical retriever: every question
		// found itself. A benchmark that contains its own answer key measures nothing.
		if (path.includes('/eval/')) {
			continue;
		}
		if (stat.isDirectory()) {
			walk(full, into);
		} else if (shouldIndex(path, stat.size)) {
			into.push(full);
		}
	}
}

function collect(): Piece[] {
	const files: string[] = [];
	for (const one of CORPUS) {
		walk(join(ROOT, one), files);
	}
	const pieces: Piece[] = [];
	for (const file of files.sort()) {
		const path = relative(ROOT, file).replace(/\\/g, '/');
		for (const chunk of chunkFile(path, readFileSync(file, 'utf8'))) {
			pieces.push({ path, symbol: chunk.symbol, startLine: chunk.startLine, endLine: chunk.endLine, text: chunk.text });
		}
	}
	return pieces;
}

async function embed(texts: readonly string[]): Promise<Float32Array[]> {
	const response = await fetch(`${OLLAMA}/api/embed`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			model: MODEL,
			input: [...texts],
			truncate: true,
			keep_alive: '10m',
			options: { num_ctx: profileFor(MODEL).contextTokens },
		}),
	});
	if (!response.ok) {
		throw new Error(`${response.status} from /api/embed: ${await response.text()}`);
	}
	const body = await response.json() as { embeddings?: number[][] };
	return (body.embeddings ?? []).map(one => Float32Array.from(one));
}

/** Where the first correct file appears in a ranked list of pieces, or nothing. */
function rankOfTarget(hits: readonly { path: string }[], targets: readonly string[]): number | undefined {
	for (let at = 0; at < hits.length; at++) {
		if (targets.includes(hits[at].path)) {
			return at + 1;
		}
	}
	return undefined;
}

interface Score {
	readonly name: string;
	readonly recall: Record<number, number>;
	readonly mrr: number;
	readonly missed: string[];
}

function score(name: string, ranks: (number | undefined)[], questions: readonly Question[]): Score {
	const recall: Record<number, number> = {};
	for (const k of AT) {
		recall[k] = ranks.filter(one => one !== undefined && one <= k).length / ranks.length;
	}
	return {
		name,
		recall,
		mrr: ranks.reduce((sum: number, one) => sum + (one ? 1 / one : 0), 0) / ranks.length,
		missed: questions.filter((_, at) => ranks[at] === undefined || ranks[at]! > 10).map(one => one.q),
	};
}

async function main(): Promise<void> {
	try {
		const version = await fetch(`${OLLAMA}/api/version`, { signal: AbortSignal.timeout(2000) });
		if (!version.ok) {
			throw new Error(String(version.status));
		}
	} catch {
		console.log(`skipped: no Ollama at ${OLLAMA}`);
		return;
	}

	const questions = JSON.parse(readFileSync(join(__dirname, '../../src/eval/questions.json'), 'utf8')) as Question[];

	const collectedAt = Date.now();
	const pieces = collect();
	const files = new Set(pieces.map(one => one.path)).size;
	const lexical = buildBm25(pieces.map((one): Bm25Doc => ({ path: one.path, symbol: one.symbol, content: one.text })));
	const builtAt = Date.now();

	// Sanity before anything is measured: a question whose answer is not in the corpus measures the
	// corpus, not the search.
	const indexed = new Set(pieces.map(one => one.path));
	const unreachable = questions.flatMap(one => one.targets.filter(target => !indexed.has(target)));
	if (unreachable.length > 0) {
		console.log(`WARNING: ${unreachable.length} target files are not in the corpus and can never be found:`);
		console.log(unreachable.map(one => `  ${one}`).join('\n'));
	}

	process.stdout.write(`Embedding ${pieces.length} passages with ${MODEL}`);
	const embeddedAt = Date.now();
	let dims = 0;
	let vectors = new Float32Array(0);
	for (let at = 0; at < pieces.length; at += BATCH) {
		const batch = pieces.slice(at, at + BATCH);
		const answered = await embed(batch.map(one => documentText(MODEL, one.path, one.text)));
		if (dims === 0) {
			dims = storedDims(MODEL, answered[0].length);
			vectors = new Float32Array(pieces.length * dims);
		}
		for (let index = 0; index < answered.length; index++) {
			vectors.set(truncateMrl(l2Normalise(answered[index]), dims), (at + index) * dims);
		}
		process.stdout.write('.');
	}
	const embedMs = Date.now() - embeddedAt;
	console.log('');

	const ranks: Record<string, (number | undefined)[]> = { 'bm25 only': [], 'embeddings only': [], 'hybrid (rrf)': [] };
	const latency: number[] = [];
	for (const question of questions) {
		const words = searchBm25(lexical, question.q, 40);
		const askedAt = Date.now();
		const [asked] = await embed([queryText(MODEL, question.q)]);
		const meaning = cosineTop(vectors, dims, pieces.length, truncateMrl(l2Normalise(asked), dims), 40);
		latency.push(Date.now() - askedAt);

		const hitsOf = (ids: readonly number[]) => mergeHits(ids.map(id => ({
			path: pieces[id].path, symbol: pieces[id].symbol,
			startLine: pieces[id].startLine, endLine: pieces[id].endLine,
		})));

		ranks['bm25 only'].push(rankOfTarget(hitsOf(idsOf(words)), question.targets));
		ranks['embeddings only'].push(rankOfTarget(hitsOf(idsOf(meaning)), question.targets));
		ranks['hybrid (rrf)'].push(rankOfTarget(hitsOf(idsOf(rrf([idsOf(words), idsOf(meaning)], 40))), question.targets));
	}

	const scores = Object.entries(ranks).map(([name, one]) => score(name, one, questions));
	latency.sort((left, right) => left - right);

	console.log('');
	console.log(`corpus     ${files} files, ${pieces.length} passages, read and cut in ${builtAt - collectedAt}ms`);
	console.log(`vectors    ${MODEL}, ${dims} dims, ${(vectors.byteLength / 1e6).toFixed(1)} MB, embedded in ${(embedMs / 1000).toFixed(1)}s`);
	console.log(`query      p50 ${latency[Math.floor(latency.length / 2)]}ms, p95 ${latency[Math.floor(latency.length * 0.95)]}ms (embedding the question dominates)`);
	console.log(`questions  ${questions.length}`);
	console.log('');
	console.log('| retriever        | recall@1 | recall@5 | recall@10 |   MRR |');
	console.log('|------------------|---------:|---------:|----------:|------:|');
	for (const one of scores) {
		console.log(`| ${one.name.padEnd(16)} | ${pct(one.recall[1])} | ${pct(one.recall[5])} | ${pct(one.recall[10])} | ${one.mrr.toFixed(3)} |`);
	}
	console.log('');
	for (const one of scores) {
		console.log(`${one.name} missed ${one.missed.length}:`);
		console.log(one.missed.map(q => `  ${q}`).join('\n') || '  nothing');
	}
}

function pct(value: number): string {
	return `${(value * 100).toFixed(0)}%`.padStart(8);
}

main().catch(error => {
	console.error(error);
	process.exitCode = 1;
});
