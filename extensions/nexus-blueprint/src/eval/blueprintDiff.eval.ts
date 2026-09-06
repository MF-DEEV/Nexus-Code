/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Whether a difference between two drawings of a function is one anybody can read.
//
// The risk this feature has is not that the matching is wrong - a wrong match is visible the moment
// you look at it. The risk is that the *layout* moves: a run of statements is laid out left to right
// and wraps, so one statement inserted can push everything after it along and, at the wrap, onto
// another row. A drawing where twenty boxes moved because one was added is a worse way of seeing a
// change than the text it replaced, and it fails silently - it looks like a diff, it is just a diff
// of the wrong thing.
//
// So the number to have before any of this is drawn is: over real changes to this repository, how
// much does the untouched part of a function move. That decides whether the "after" state can be
// laid out tightly at all, and how much work the transition between the states has to do.
//
//   npm run eval-blueprint-diff
//
// Reads the repository's own history through `git show`. Needs nothing else - no model, no network,
// no editor. It is not a test and the mocha glob does not pick it up; its numbers go in
// docs/MEASUREMENTS.md.

import { execFileSync } from 'child_process';
import { join } from 'path';
import { diffBlueprints } from '../pure/diff';
import { keysOf, matchNodes, parentsOf, textLikeness } from '../pure/diffMatch';
import { blueprintsFromSource } from '../pure/fromSource';
import { blueprintKey } from '../pure/identity';
import { layoutBlueprint } from '../pure/layout';
import { Blueprint } from '../pure/model';

const ROOT = join(__dirname, '..', '..', '..', '..');

/** Where this product's own code lives. Upstream's history is not this product's history. */
const OURS = [
	'extensions/nexus-ai/src',
	'extensions/nexus-blueprint/src',
	'extensions/nexus-graph/src',
	'src/vs/workbench/contrib/nexus',
];

const COMMITS = 500;
/** Above this a function is not being read on a canvas anyway, and one outlier would own the mean. */
const MOST_NODES = 400;
/** A threshold above 1 can never be reached, which is how pass three is switched off for a run. */
const NO_SIMILARITY = 2;

function git(...args: string[]): string {
	// A path that is not in the parent commit is normal and frequent, and git says so on stderr.
	// Those are answered by returning nothing, so letting them through would bury the numbers.
	return execFileSync('git', ['-C', ROOT, ...args],
		{ encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
}

function blobAt(commit: string, path: string): string | undefined {
	try {
		return git('show', `${commit}:${path}`);
	} catch {
		return undefined; // added in this commit, deleted in it, or renamed across it
	}
}

interface Pair {
	readonly commit: string;
	readonly path: string;
	readonly name: string;
	readonly before: Blueprint;
	readonly after: Blueprint;
}

/** Every function that a commit in this repository's own history actually changed. */
function corpus(): Pair[] {
	const commits = git('log', '--format=%H', '-n', String(COMMITS), '--', ...OURS).trim().split('\n').filter(Boolean);
	const pairs: Pair[] = [];

	for (const commit of commits) {
		let touched: string[];
		try {
			touched = git('diff-tree', '--no-commit-id', '--name-only', '-r', '-m', '--first-parent', commit, '--', ...OURS)
				.trim().split('\n').filter(path => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path));
		} catch {
			continue;
		}
		for (const path of touched) {
			const was = blobAt(`${commit}^`, path);
			const is = blobAt(commit, path);
			if (was === undefined || is === undefined || was === is) {
				continue;
			}
			let before: Blueprint[];
			let after: Blueprint[];
			try {
				before = blueprintsFromSource(path, was);
				after = blueprintsFromSource(path, is);
			} catch {
				continue;
			}
			const byKey = new Map(after.map(one => [blueprintKey(after, one), one]));
			for (const one of before) {
				const other = byKey.get(blueprintKey(before, one));
				if (!other || one.nodes.length > MOST_NODES || other.nodes.length > MOST_NODES) {
					continue;
				}
				// Only functions that actually changed. Two readings of the same text have nothing to
				// say and would flatter every number here.
				if (sameShape(one, other)) {
					continue;
				}
				pairs.push({ commit, path, name: one.name, before: one, after: other });
			}
		}
	}
	return pairs;
}

function sameShape(one: Blueprint, other: Blueprint): boolean {
	const say = (blueprint: Blueprint) => blueprint.nodes
		.map(node => `${node.kind}/${node.title}/${node.inputs.map(pin => pin.text ?? pin.name).join(',')}`).join(';');
	return say(one) === say(other);
}

function at(values: readonly number[], percentile: number): number {
	if (!values.length) {
		return 0;
	}
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.floor((percentile / 100) * sorted.length))];
}

function median(values: readonly number[]): number {
	return at(values, 50);
}

function share(part: number, whole: number): string {
	return whole === 0 ? '-' : `${Math.round((100 * part) / whole)}%`;
}

/** Where every box sits, by node id. */
function boxes(blueprint: Blueprint): Map<string, { x: number; y: number }> {
	return new Map(layoutBlueprint(blueprint).boxes.map(box => [box.id, { x: box.x, y: box.y }]));
}

/**
 * The matching this product had before there was a matcher: the structural key, taken at its word.
 * It is what the issue proposed and it is the thing the three passes have to beat.
 */
function naiveMatch(before: Blueprint, after: Blueprint): Map<string, string> {
	const theirs = new Map<string, string>();
	for (const [id, key] of keysOf(after)) {
		theirs.set(key, id);
	}
	const pairs = new Map<string, string>();
	const taken = new Set<string>();
	for (const [id, key] of keysOf(before)) {
		const other = theirs.get(key);
		if (other !== undefined && !taken.has(other)) {
			taken.add(other);
			pairs.set(id, other);
		}
	}
	return pairs;
}

function main(): void {
	const started = Date.now();
	const pairs = corpus();
	if (!pairs.length) {
		console.log('No changed functions found in this history. Nothing to measure.');
		return;
	}

	let nodes = 0;
	let matched = 0;
	const byPass = [0, 0, 0];
	let withoutSimilarity = 0;
	let naiveAgrees = 0;
	let naivePairs = 0;

	const stillDrifted: number[] = [];
	let stillNodes = 0;
	let stillPut = 0;
	const slid: number[] = [];
	const slidShare: number[] = [];
	const unionWider: number[] = [];
	const counted = { added: 0, removed: 0, changed: 0, moved: 0 };

	for (const pair of pairs) {
		const diff = diffBlueprints(pair.before, pair.after);
		nodes += pair.before.nodes.length;
		matched += diff.match.pairs.size;
		diff.match.byPass.forEach((count, at) => (byPass[at] += count));
		withoutSimilarity += matchNodes(pair.before, pair.after, NO_SIMILARITY).pairs.size;

		const naive = naiveMatch(pair.before, pair.after);
		naivePairs += naive.size;
		for (const [one, other] of naive) {
			if (diff.match.pairs.get(one) === other) {
				naiveAgrees++;
			}
		}

		counted.added += diff.counts.added;
		counted.removed += diff.counts.removed;
		counted.changed += diff.counts.changed;
		counted.moved += diff.counts.moved;

		// The number the issue asks for. Laid out on their own, how far does a node that nobody
		// touched sit from where it used to sit?
		const was = boxes(pair.before);
		const is = boxes(pair.after);
		for (const node of diff.nodes) {
			if (node.change !== 'same') {
				continue;
			}
			const union = diff.union.nodes.find(one => one.id === node.id)!;
			const from = was.get(union.before!.id);
			const to = is.get(union.after!.id);
			if (!from || !to) {
				continue;
			}
			stillNodes++;
			const drift = Math.abs(from.x - to.x) + Math.abs(from.y - to.y);
			if (drift === 0) {
				stillPut++;
			} else {
				stillDrifted.push(drift);
			}
		}

		// And what the transition out of the middle state actually has to carry: the nodes whose
		// place differs between the union drawing and the tight one.
		const middle = boxes(diff.states.both);
		const tight = boxes(diff.states.after);
		let moving = 0;
		for (const [id, at] of tight) {
			const from = middle.get(id);
			if (from && (from.x !== at.x || from.y !== at.y)) {
				moving++;
			}
		}
		slid.push(moving);
		slidShare.push(tight.size ? moving / tight.size : 0);

		const bothWide = layoutBlueprint(diff.states.both).width;
		const afterWide = layoutBlueprint(diff.states.after).width;
		unionWider.push(afterWide ? bothWide / afterWide : 1);
	}

	const say = (label: string, value: string) => console.log(`${label.padEnd(46)}${value}`);

	console.log('\n=== Corpus =======================================================');
	say('Commits read', String(COMMITS));
	say('Changed functions', String(pairs.length));
	say('Files', String(new Set(pairs.map(pair => pair.path)).size));
	say('Nodes in the before readings', String(nodes));
	say('Read in', `${((Date.now() - started) / 1000).toFixed(1)}s`);

	console.log('\n=== Matching =====================================================');
	say('Matched by all three passes', `${matched} (${share(matched, nodes)} of before nodes)`);
	say('  pass 1, signature that stands alone', String(byPass[0]));
	say('  pass 2, structural key', String(byPass[1]));
	say('  pass 3, similarity', String(byPass[2]));
	say('Matched with similarity switched off', String(withoutSimilarity));
	say('Pairs pass 3 rescues from added+removed', String(matched - withoutSimilarity));
	say('The bare structural key, taken at its word', String(naivePairs));
	say('  of those, pairs the three passes agree with', `${naiveAgrees} (${share(naiveAgrees, naivePairs)})`);
	say('  pairs it gets wrong', String(naivePairs - naiveAgrees));

	console.log('\n=== What is drawn ================================================');
	say('Added', String(counted.added));
	say('Removed', String(counted.removed));
	say('Changed', String(counted.changed));
	say('Moved', String(counted.moved));

	console.log('\n=== Movement: the risk the issue names ===========================');
	say('Untouched nodes', String(stillNodes));
	say('  in exactly the same place afterwards', `${stillPut} (${share(stillPut, stillNodes)})`);
	say('  somewhere else', `${stillDrifted.length} (${share(stillDrifted.length, stillNodes)})`);
	say('  median distance when they do move', `${median(stillDrifted)}px`);
	say('  worst', `${stillDrifted.length ? Math.max(...stillDrifted) : 0}px`);

	console.log('\n=== What the transition has to carry =============================');
	for (const percentile of [50, 75, 90, 95, 99]) {
		say(`Nodes that slide, p${percentile} per function`, String(at(slid, percentile)));
	}
	say('  worst', String(Math.max(...slid)));
	say('  share of the drawing, median', share(Math.round(100 * median(slidShare)), 100));
	say('Middle state wider than the tight one, median', `${(median(unionWider) * 100 - 100).toFixed(0)}%`);
	console.log('');
	// Above some number of boxes moving at once nobody can follow the motion, and the honest answer
	// is to stop moving and keep the union's places for the tight state too. This says what such a
	// cap would cost: how many functions still get their tight drawing.
	for (const cap of [0, 4, 8, 12, 16, 24, 32]) {
		const under = slid.filter(count => count <= cap).length;
		say(`Functions where at most ${cap} boxes slide`, `${under} of ${slid.length} (${share(under, slid.length)})`);
	}

	console.log('\n=== Where the similarity threshold should sit ====================');
	// A pair held together by nothing a reader would recognise: the two boxes share no part of their
	// name, and they are not even written inside the same statement. Everything keeping them together
	// is the shape of their pins, which every call of the same arity has in common. Those are the
	// ones somebody would look at and say those are two different things.
	console.log('threshold   pairs found   held on pins alone   added+removed');
	for (const threshold of [0.3, 0.4, 0.5, 0.6, 0.7, 0.8]) {
		let found = 0;
		let thin = 0;
		let loose = 0;
		for (const pair of pairs) {
			const diff = diffBlueprints(pair.before, pair.after, threshold);
			const beforeParents = parentsOf(pair.before);
			const afterParents = parentsOf(pair.after);
			found += diff.match.byPass[2];
			loose += diff.counts.added + diff.counts.removed;
			for (const union of diff.union.nodes) {
				if (!union.before || !union.after || textLikeness(union.before.title, union.after.title) > 0) {
					continue;
				}
				const wasUnder = beforeParents.get(union.before.id);
				const isUnder = afterParents.get(union.after.id);
				const together = wasUnder !== undefined && isUnder !== undefined
					&& diff.match.pairs.get(wasUnder) === isUnder;
				if (!together) {
					thin++;
				}
			}
		}
		console.log(`${String(threshold).padEnd(12)}${String(found).padEnd(14)}${String(thin).padEnd(21)}${loose}`);
	}
	console.log('');
}

main();
