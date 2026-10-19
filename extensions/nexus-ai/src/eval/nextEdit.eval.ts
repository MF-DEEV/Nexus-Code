/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Whether pointing at the next change is worth interrupting somebody for.
//
// This one measures a refusal as carefully as it measures a hit, which is unusual and is the whole
// point. A completion nobody wanted costs a glance; a *jump* nobody wanted moves the cursor out of
// the sentence somebody was writing. So the number that decides whether this ships is not how often
// it is right - it is how often it speaks up when the correct answer was silence.
//
// **The corpus is this repository's history, and the first version of this file read it wrongly.**
// It seeded every episode from a commit's *first* hunk, which in a feature commit is a new function
// rather than an edit, and reported 3.7% recall - a number about what commits are, not about what
// this feature does. An episode is now seeded from any hunk that replaced **one line with one
// line**, which is the shape a burst of typing actually leaves, and every other hunk in the file is
// the answer. A one-for-one replacement also shifts nothing below it, so the answer needs no
// arithmetic to stay where it is.
//
// Three populations, and they answer three different questions:
//
//   - **repeats** - the seed's own word appears in another hunk of the same file. This is the
//     population the feature exists for, and recall here is the number worth quoting.
//   - **all positives** - any file with another hunk. Recall here is lower by construction, because
//     most second hunks are unrelated to the first.
//   - **controls** - the file's only hunk. Nothing else in that file needed the same change, so the
//     correct answer is silence and every proposal here is a wrong one. This is the set that decides
//     the default. A repeat that really lived in another file counts as a false alarm too, which is
//     right: a proposal made *in this file* was wrong wherever the real one was.
//
// Two stages are reported separately, because they can offer different things. Without a model only
// `rename` and `literal` can be carried out - a `signature` change names a place and has nothing to
// write there, and offering a jump with nothing at the end of it is the worst of both. With a model,
// those places become candidates and what goes in them is somebody else's measurement.
//
// **The second pass needs a live model and is the one that decides whether stage 2 ships.** With
// `NEXUS_NEXT_EDIT_MODEL` set, every place stage 1 found but could not write is put to the model in
// the real prompt, parsed by the real parser, and scored two ways: did it write what the developer
// wrote where the developer did write something, and - the number that matters - did it say
// NO_EDITS where the developer did nothing. A model that never refuses is a model that turns every
// signature change into an interruption.
//
//   node extensions/nexus-ai/out/eval/nextEdit.eval.js [commits]
//   NEXUS_NEXT_EDIT_MODEL=qwen2.5-coder:7b node extensions/nexus-ai/out/eval/nextEdit.eval.js 400
//
// NEXUS_NEXT_EDIT_FROM pins the history to a commit, NEXUS_NEXT_EDIT_CONTEXT sets the lines either
// side of the place (8, as the setting), and NEXUS_NEXT_EDIT_QUESTIONS how many are asked (120).
//
// Not a test, and deliberately not named like one: it needs a git history and takes a minute. The
// numbers it prints are the ones quoted in docs/MEASUREMENTS.md.

import { execFileSync } from 'child_process';
import { join } from 'path';
import { applyPattern, candidatesFor, Candidate, ChangePattern, isWorthJumping, Limits, patternOf, rankCandidates } from '../pure/nextEdit';
import { frameNextEdit, frameSweep, narrowTo, nextEditFormatOf, NextEditReply, parseNextEdit, parseSweep, SWEEP_STOPS, sweepMaxTokens } from '../pure/nextEditPrompt';
import { fimFamilyOf, stopTokensFor } from '../pure/fimFamilies';
import { OllamaProvider } from '../providers/ollamaProvider';

const ROOT = join(__dirname, '../../../..');
// The whole editor rather than the Nexus code alone. The retrieval evaluation reads only what this
// project wrote, because its questions had to be answerable; this one needs *small* commits, and the
// Nexus history has almost none - a file changed in exactly one place, which is the only honest
// control, turned up six times in 128 commits. The inherited history has thousands, written by
// people who had never heard of this feature, which is as close to an unrehearsed corpus as a fork
// is going to get.
const PATHS = ['src/vs', 'extensions'];
/** Swept rather than chosen: the defaults these settings ship with come out of the table below. */
const SWEEP: Limits[] = [
	// A flat ceiling, for comparison: length is all that is asked about.
	{ maxCandidates: 20, shortName: 0, shortNameCandidates: 0, minLength: 3 },
	{ maxCandidates: 20, shortName: 0, shortNameCandidates: 0, minLength: 6 },
	{ maxCandidates: 20, shortName: 0, shortNameCandidates: 0, minLength: 8 },
	// Shortness read as a reason to want fewer places rather than as a refusal.
	{ maxCandidates: 20, shortName: 6, shortNameCandidates: 1, minLength: 3 },
	{ maxCandidates: 20, shortName: 6, shortNameCandidates: 2, minLength: 3 },
	{ maxCandidates: 20, shortName: 6, shortNameCandidates: 4, minLength: 3 },
	{ maxCandidates: 20, shortName: 8, shortNameCandidates: 2, minLength: 3 },
	{ maxCandidates: 12, shortName: 6, shortNameCandidates: 2, minLength: 3 },
];
const LIMITS = SWEEP[4];

/** One place a file changed. `at` is zero-based into the parent. */
interface Hunk {
	readonly at: number;
	readonly removed: string[];
	readonly added: string[];
}

function git(args: string[]): string {
	return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
}

function commits(most: number): string[] {
	// From a fixed commit where one is named, so two models compared a day apart, or on either side of
	// a commit of their own, are asked the same questions.
	return git(['log', '--no-merges', `-n${most}`, '--format=%H', process.env['NEXUS_NEXT_EDIT_FROM'] ?? 'HEAD', '--', ...PATHS])
		.split('\n').filter(one => one.length > 0);
}

/**
 * The hunks of one commit, per file.
 *
 * `-U0` is what makes a hunk a *place* rather than a paragraph: with context lines, two changes
 * eight lines apart arrive as one hunk and the episode stops being an episode.
 */
function hunksOf(commit: string): Map<string, Hunk[]> {
	let diff: string;
	try {
		diff = git(['diff', '-U0', '--no-color', `${commit}^`, commit, '--', ...PATHS]);
	} catch {
		return new Map(); // the first commit has no parent
	}
	const files = new Map<string, Hunk[]>();
	let path: string | undefined;
	let hunk: { at: number; removed: string[]; added: string[] } | undefined;

	const close = () => {
		if (path && hunk) {
			files.get(path)!.push(hunk);
		}
		hunk = undefined;
	};

	for (const line of diff.split('\n')) {
		if (line.startsWith('+++ b/')) {
			close();
			path = line.slice(6);
			if (!path.endsWith('.ts') && !path.endsWith('.js')) {
				path = undefined;
			} else if (!files.has(path)) {
				files.set(path, []);
			}
			continue;
		}
		if (line.startsWith('@@')) {
			close();
			const at = /^@@ -(\d+)(?:,(\d+))? \+/.exec(line);
			if (at && path) {
				const start = Number(at[1]);
				const count = at[2] === undefined ? 1 : Number(at[2]);
				hunk = { at: count === 0 ? start : start - 1, removed: [], added: [] };
			}
			continue;
		}
		if (!hunk) {
			continue;
		}
		if (line.startsWith('-')) {
			hunk.removed.push(line.slice(1));
		} else if (line.startsWith('+')) {
			hunk.added.push(line.slice(1));
		}
	}
	close();
	return files;
}

function fileAt(commit: string, path: string): string[] | undefined {
	try {
		return git(['show', `${commit}:${path}`]).split('\n');
	} catch {
		return undefined;
	}
}

interface Episode {
	readonly path: string;
	readonly before: string[];
	readonly after: string[];
	readonly cursor: number;
	/** Where the rest of the same change went. Empty for a control. */
	readonly rest: Hunk[];
	/** Whether the seed's own word turns up in one of them: the population this feature is for. */
	readonly repeat: boolean;
}

/** One line replaced by one line: the shape a burst of typing leaves, and the only seed used. */
function isOneForOne(hunk: Hunk): boolean {
	return hunk.removed.length === 1 && hunk.added.length === 1;
}

function wordsOf(line: string): Set<string> {
	return new Set(line.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) ?? []);
}

function episodesOf(commit: string): { positive: Episode[]; control: Episode[] } {
	const positive: Episode[] = [];
	const control: Episode[] = [];
	const files = hunksOf(commit);

	for (const [path, hunks] of files) {
		if (hunks.length === 0) {
			continue;
		}
		const parent = fileAt(`${commit}^`, path);
		if (!parent || parent.length > 8000) {
			continue;
		}
		for (let seed = 0; seed < hunks.length; seed++) {
			const one = hunks[seed];
			if (!isOneForOne(one)) {
				continue;
			}
			const after = [...parent.slice(0, one.at), ...one.added, ...parent.slice(one.at + 1)];
			const rest = hunks.filter((_, i) => i !== seed);
			const changedWords = new Set([...wordsOf(one.removed[0])].filter(w => !wordsOf(one.added[0]).has(w)));
			const repeat = rest.some(other => other.removed.some(line => [...wordsOf(line)].some(w => changedWords.has(w))));
			const episode: Episode = { path, before: parent, after, cursor: one.at, rest, repeat };
			if (rest.length > 0) {
				positive.push(episode);
			} else {
				control.push(episode);
			}
		}
	}
	return { positive, control };
}

interface Answer {
	readonly pattern: ChangePattern;
	readonly candidate: Candidate;
	/** What this candidate becomes, where the feature can work it out without a model. */
	readonly made: string | undefined;
}

/** What the feature would do, with no language server to help it. `withModel` widens what may be offered. */
function propose(episode: Episode, withModel: boolean, limits: Limits = LIMITS): Answer | undefined {
	const pattern = patternOf(episode.before, episode.after);
	if (!pattern) {
		return undefined;
	}
	if (!withModel && pattern.kind !== 'rename' && pattern.kind !== 'literal') {
		return undefined;
	}
	const skip = { from: pattern.at, to: pattern.at };
	const candidates = candidatesFor(pattern, episode.after, skip);
	if (!isWorthJumping(pattern, candidates, episode.cursor, limits)) {
		return undefined;
	}
	const ranked = rankCandidates(candidates, episode.cursor, new Set<number>());
	const candidate = ranked.find(one => one.line !== episode.cursor);
	if (!candidate) {
		return undefined;
	}
	return { pattern, candidate, made: applyPattern(candidate.before, candidate.column, pattern) };
}

function share(part: number, whole: number): string {
	return whole === 0 ? '    - ' : `${(100 * part / whole).toFixed(1).padStart(5)}%`;
}

interface Tally {
	seen: number; proposed: number; placed: number; written: number; made: number;
}

function empty(): Tally {
	return { seen: 0, proposed: 0, placed: 0, written: 0, made: 0 };
}

/**
 * Whether the commit really did make *this* substitution here.
 *
 * The strict test - the line we would write equals the line that was committed - is the honest
 * headline and it undercounts, because a developer who renames a variable often changes something
 * else on the same line in the same commit, and the proposal was still the right one to accept.
 * This is the looser reading of the same question: by the time the commit landed, was the new name
 * there and the old one gone? Both are reported, and neither is quietly dropped for the other.
 */
function substitutionLanded(pattern: ChangePattern, made: string, committed: readonly string[]): boolean {
	if (pattern.kind !== 'rename' && pattern.kind !== 'literal') {
		return false;
	}
	const whole = (word: string) => new RegExp(`(^|[^A-Za-z0-9_$])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9_$]|$)`);
	void made;
	return committed.some(line => whole(pattern.to).test(line) && !whole(pattern.from).test(line));
}

function score(episode: Episode, answer: Answer, into: Tally): void {
	into.proposed++;
	const hit = episode.rest.find(one =>
		answer.candidate.line >= one.at && answer.candidate.line <= one.at + Math.max(0, one.removed.length - 1));
	if (!hit) {
		return;
	}
	into.placed++;
	if (answer.made !== undefined && hit.added.some(one => one.trim() === answer.made!.trim())) {
		into.written++;
	}
	if (answer.made !== undefined && substitutionLanded(answer.pattern, answer.made, hit.added)) {
		into.made++;
	}
}

function report(name: string, tally: Tally): void {
	process.stdout.write(`  ${name.padEnd(22)}`
		+ `spoke up ${String(tally.proposed).padStart(4)} of ${String(tally.seen).padStart(4)} ${share(tally.proposed, tally.seen)}`
		+ `   right place ${share(tally.placed, tally.proposed)}`
		+ `   same change ${share(tally.made, tally.proposed)}`
		+ `   exact line ${share(tally.written, tally.proposed)}\n`);
}

/** How many questions one run puts to the model. Each is about a second, and the point is a share. */
const MOST_QUESTIONS = Number(process.env['NEXUS_NEXT_EDIT_QUESTIONS'] ?? 120);
/**
 * Lines either side of the place, as `nexusAi.nextEdit.contextLines`. A model that writes the whole
 * window back (Sweep) pays for every one of them in output tokens, so this is the knob its latency
 * turns on.
 */
const AROUND = Number(process.env['NEXUS_NEXT_EDIT_CONTEXT'] ?? 8);

/**
 * The half that needs a model: places stage 1 found and could not write.
 *
 * Scored against what the commit did at that place - which for most of them is nothing, and that is
 * the interesting half. A model that answers every question has turned a feature into a nuisance.
 */
async function askTheModel(episodes: readonly { episode: Episode; answer: Answer }[], model: string): Promise<void> {
	const provider = new OllamaProvider(() => process.env['OLLAMA_HOST'] ?? 'http://localhost:11434', fetch);
	const stops = stopTokensFor(model);
	const family = fimFamilyOf(model);
	const took: number[] = [];
	let asked = 0, refused = 0, wrote = 0;
	let shouldHaveRefused = 0, refusedWhenItShould = 0;
	let shouldHaveWritten = 0, wroteWhatWasWritten = 0;

	for (const { episode, answer } of episodes.slice(0, MOST_QUESTIONS)) {
		const line = answer.candidate.line;
		const hit = episode.rest.find(one => line >= one.at && line <= one.at + Math.max(0, one.removed.length - 1));
		const site = {
			path: episode.path,
			before: episode.after.slice(Math.max(0, line - AROUND), line),
			region: episode.after[line] ?? '',
			after: episode.after.slice(line + 1, line + 1 + AROUND),
			line,
		};
		const event = {
			path: episode.path,
			line: answer.pattern.at,
			was: episode.before[answer.pattern.at] ?? '',
			now: episode.after[answer.pattern.at] ?? '',
		};
		const sweep = nextEditFormatOf(model) === 'sweep';
		const framed = frameNextEdit(event, site, family, 'nexus', stops);

		// A deadline on every question. Without one a single request that never answers hangs the
		// whole run, which is how the first version of this spent twenty minutes at 0% CPU.
		const abort = new AbortController();
		const deadline = setTimeout(() => abort.abort(), 20_000);
		const started = Date.now();
		let written = '';
		try {
			if (sweep) {
				await provider.generate(model, frameSweep(event, site), chunk => { written += chunk; }, abort.signal, {
					maxTokens: sweepMaxTokens(site), temperature: 0, contextWindow: 8192, keepAlive: '30m', stop: [...SWEEP_STOPS],
				});
			} else {
				await provider.infill(model, framed.prefix, framed.suffix, chunk => { written += chunk; }, abort.signal, {
					maxTokens: 96, temperature: 0, contextWindow: 8192, keepAlive: '30m', stop: [...framed.stop],
				});
			}
		} catch (error) {
			if (!abort.signal.aborted) {
				process.stdout.write(`  (a question could not be asked: ${String(error)})\n`);
				continue;
			}
		} finally {
			clearTimeout(deadline);
		}
		took.push(Date.now() - started);
		asked++;
		if (asked % 20 === 0) {
			process.stdout.write(`  ${asked} asked\n`);
		}

		const parsed: NextEditReply = sweep ? parseSweep(written, site) : parseNextEdit(written, site.region, stops);
		if (hit) {
			shouldHaveWritten++;
			if (parsed.kind === 'edit') {
				wrote++;
				const narrowed = narrowTo(site.region, parsed.replacement);
				if (narrowed && hit.added.some(one => one.trim() === parsed.replacement.trim())) {
					wroteWhatWasWritten++;
				}
			}
		} else {
			shouldHaveRefused++;
			if (parsed.kind !== 'edit') {
				refused++;
				refusedWhenItShould++;
			}
		}
	}

	took.sort((a, b) => a - b);
	const at = (share: number) => took.length === 0 ? 0 : took[Math.min(took.length - 1, Math.floor(took.length * share))];
	process.stdout.write(`\nWith ${model}, ${asked} questions, ${AROUND} lines either side\n`);
	process.stdout.write(`  said nothing where the commit did nothing   ${refusedWhenItShould} of ${shouldHaveRefused}   ${share(refusedWhenItShould, shouldHaveRefused)}\n`);
	process.stdout.write(`  wrote something where the commit did        ${wrote} of ${shouldHaveWritten}   ${share(wrote, shouldHaveWritten)}\n`);
	process.stdout.write(`  wrote what the commit wrote                 ${wroteWhatWasWritten} of ${shouldHaveWritten}   ${share(wroteWhatWasWritten, shouldHaveWritten)}\n`);
	// What the editor would have thrown away: `nexusAi.nextEdit.timeoutMs` is 3000, and this run waits 20s.
	process.stdout.write(`  p50 ${at(0.5)}ms   p95 ${at(0.95)}ms   past the 3000ms deadline ${took.filter(ms => ms > 3000).length} of ${took.length}\n`);
}

async function main(): Promise<void> {
	const most = Number(process.argv[2] ?? 1500);
	const all = commits(most);
	process.stdout.write(`Reading ${all.length} commits of ${PATHS.join(', ')}\n\n`);

	const cached = new Map<string, { positive: Episode[]; control: Episode[] }>();
	for (const commit of all) {
		cached.set(commit, episodesOf(commit));
	}

	const questions: { episode: Episode; answer: Answer }[] = [];
	const stage1 = { repeats: empty(), positives: empty() };
	const stage2 = { repeats: empty(), positives: empty() };
	let falseStage1 = 0, falseStage2 = 0;
	let controls = 0;
	for (const commit of all) {
		controls += cached.get(commit)!.control.length;
	}
	const byKind = new Map<string, Tally>();
	const misplaced: string[] = [];

	for (const commit of all) {
		const { positive, control } = cached.get(commit)!;
		for (const episode of positive) {
			stage1.positives.seen++;
			stage2.positives.seen++;
			if (episode.repeat) {
				stage1.repeats.seen++;
				stage2.repeats.seen++;
			}

			const one = propose(episode, false);
			if (one) {
				score(episode, one, stage1.positives);
				if (episode.repeat) {
					score(episode, one, stage1.repeats);
				}
			}
			const two = propose(episode, true);
			if (two) {
				score(episode, two, stage2.positives);
				if (episode.repeat) {
					score(episode, two, stage2.repeats);
				}
				const kind = byKind.get(two.pattern.kind) ?? empty();
				score(episode, two, kind);
				byKind.set(two.pattern.kind, kind);
				if (two.made === undefined) {
					questions.push({ episode, answer: two });
				}

				const hit = episode.rest.some(h =>
					two.candidate.line >= h.at && two.candidate.line <= h.at + Math.max(0, h.removed.length - 1));
				if (!hit && misplaced.length < 10) {
					misplaced.push(`${commit.slice(0, 8)} ${episode.path}:${two.candidate.line + 1} (${two.pattern.kind})`);
				}
			}
		}
		for (const episode of control) {
			if (propose(episode, false)) {
				falseStage1++;
			}
			if (propose(episode, true)) {
				falseStage2++;
			}
		}
	}

	process.stdout.write('Where the two settings should sit (stage 1, on repeats and controls)\n');
	process.stdout.write('  most  short  of them  minLen     spoke up   same change   exact line   spoke up wrongly\n');
	for (const limits of SWEEP) {
		const tally = empty();
		let wrong = 0;
		for (const commit of all) {
			const { positive, control } = cached.get(commit)!;
			for (const episode of positive) {
				if (!episode.repeat) {
					continue;
				}
				tally.seen++;
				const answer = propose(episode, false, limits);
				if (answer) {
					score(episode, answer, tally);
				}
			}
			for (const episode of control) {
				if (propose(episode, false, limits)) {
					wrong++;
				}
			}
		}
		process.stdout.write(`  ${String(limits.maxCandidates).padStart(4)}  ${String(limits.shortName).padStart(5)}`
			+ `  ${String(limits.shortNameCandidates).padStart(7)}  ${String(limits.minLength).padStart(6)}`
			+ `     ${share(tally.proposed, tally.seen)}       ${share(tally.made, tally.proposed)}`
			+ `      ${share(tally.written, tally.proposed)}`
			+ `           ${share(wrong, controls)}\n`);
	}

	process.stdout.write('\nStage 1 - no model, only a substitution it can carry out itself\n');
	report('repeats', stage1.repeats);
	report('all positives', stage1.positives);
	process.stdout.write('\nStage 2 - a model may be asked what goes at a place found the same way\n');
	report('repeats', stage2.repeats);
	report('all positives', stage2.positives);

	process.stdout.write(`\nControls (the answer was silence): ${controls}\n`);
	process.stdout.write(`  stage 1 spoke up ${falseStage1} ${share(falseStage1, controls)}\n`);
	process.stdout.write(`  stage 2 spoke up ${falseStage2} ${share(falseStage2, controls)}\n`);

	process.stdout.write('\nBy kind of change (stage 2), of the proposals made:\n');
	for (const [kind, tally] of byKind) {
		process.stdout.write(`  ${kind.padEnd(22)}${String(tally.proposed).padStart(4)} proposals`
			+ `   right place ${share(tally.placed, tally.proposed)}`
			+ `   same change ${share(tally.made, tally.proposed)}\n`);
	}
	if (misplaced.length > 0) {
		process.stdout.write('\nPointed somewhere the commit did not touch:\n');
		for (const one of misplaced) {
			process.stdout.write(`  ${one}\n`);
		}
	}

	const model = process.env['NEXUS_NEXT_EDIT_MODEL'];
	if (model) {
		await askTheModel(questions, model);
	} else {
		process.stdout.write(`\n(${questions.length} places stage 1 found and could not write. Set NEXUS_NEXT_EDIT_MODEL to put them to a model.)\n`);
	}
}

main().catch(error => { process.stderr.write(`${String(error)}\n`); process.exit(1); });
