/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import {
	EVENT_GAP_MS, FireCheck, globMatches, isDue, lastSentence, mayRun, MOST_RUNS_KEPT, nextDue, nextSentence, reflogSaysCommit, Routine, startedInLastDay,
	triggerIcon, triggerSentence, WHEN_CHOICES, withRun,
} from '../routines';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** In the reader's own clock, so the times read the same in every zone. Wednesday 21 October 2026. */
function at(day: number, hours: number, minutes = 0): number {
	return new Date(2026, 9, day, hours, minutes).getTime();
}

const WEDNESDAY_8 = at(21, 8);

function routine(more: Partial<Routine> = {}): Routine {
	return {
		id: 'r1', repoRoot: '/work/repo', prompt: 'Review the day\'s changes', agent: '', agentHash: '', agentName: '', model: 'qwen2.5-coder:7b',
		trigger: { kind: 'daily', at: '09:00', weekdays: true }, enabled: true, createdAt: WEDNESDAY_8, runs: [],
		...more,
	};
}

const FINE: FireCheck = { enabled: true, trusted: true, running: false, startedToday: 0, runsPerDay: 12, agentHash: undefined, agentGone: false };

suite('Nexus AI - routines', () => {

	test('the next time the clock says to run, weekends skipped where it is weekdays', () => {
		const friday10 = at(23, 10);
		assert.deepStrictEqual([
			nextDue({ kind: 'daily', at: '09:00', weekdays: true }, WEDNESDAY_8, WEDNESDAY_8),
			nextDue({ kind: 'daily', at: '09:00', weekdays: true }, friday10, WEDNESDAY_8),
			nextDue({ kind: 'daily', at: '09:00', weekdays: false }, friday10, WEDNESDAY_8),
			nextDue({ kind: 'every', hours: 4 }, WEDNESDAY_8 + 5 * HOUR, WEDNESDAY_8),
			nextDue({ kind: 'daily', at: '25:00', weekdays: false }, WEDNESDAY_8, WEDNESDAY_8),
			nextDue({ kind: 'commit' }, WEDNESDAY_8, WEDNESDAY_8),
		], [
			at(21, 9),
			// Friday at ten: the next weekday nine is Monday's.
			at(26, 9),
			at(24, 9),
			WEDNESDAY_8 + 8 * HOUR,
			undefined,
			undefined,
		]);
	});

	test('a time that passed while the editor was closed is due once, not once per time missed', () => {
		const ranMonday = routine({ lastDueAt: at(19, 9) });
		assert.deepStrictEqual([
			isDue(routine(), at(21, 8, 59)),
			isDue(routine(), at(21, 9)),
			// Three nines went by since Monday's; it is due, and once it runs `lastDueAt` is now.
			isDue(ranMonday, at(22, 18)),
			isDue({ ...ranMonday, lastDueAt: at(22, 18) }, at(22, 19)),
			isDue(routine({ trigger: { kind: 'commit' } }), at(30, 9)),
		], [false, true, true, false, false]);
	});

	test('every limit that holds a routine back is a sentence, and the agent changing pauses it', () => {
		const withAgent = routine({ agent: 'reviewer', agentHash: 'aaa', agentName: 'Reviewer' });
		const eventful = routine({ trigger: { kind: 'commit' }, runs: [{ at: WEDNESDAY_8, taskId: 't1' }] });
		const says = (one: Routine, check: Partial<FireCheck>, now = WEDNESDAY_8 + 30 * MIN) => {
			const verdict = mayRun(one, now, { ...FINE, ...check });
			return verdict.run ? 'run' : `${verdict.pause ? 'pause: ' : ''}${verdict.because}`;
		};

		assert.deepStrictEqual([
			says(routine(), {}),
			says(routine(), { enabled: false }),
			says(routine(), { trusted: false }),
			says(withAgent, { agentHash: 'aaa' }),
			says(withAgent, { agentHash: 'bbb' }),
			says(withAgent, { agentGone: true }),
			says(routine(), { running: true }),
			says(eventful, {}, WEDNESDAY_8 + 4 * MIN),
			says(eventful, {}, WEDNESDAY_8 + EVENT_GAP_MS),
			says(routine(), { startedToday: 12 }),
			says(routine({ paused: 'Paused: the agent changed.' }), {}),
		], [
			'run',
			'It is turned off.',
			'Skipped: this workspace is not trusted, and a routine runs commands unattended.',
			'run',
			'pause: Paused: Reviewer\'s instructions changed since this routine was made. Turn it on again to run the new ones.',
			'pause: Paused: the agent Reviewer is gone. Pick another agent or delete this routine.',
			'Skipped: the last run is still going.',
			'Skipped: it ran 4 min ago, and waits ten minutes between runs.',
			'run',
			'Skipped: routines already started 12 tasks today, the most nexusAi.tasks.routineRunsPerDay allows.',
			'Paused: the agent changed.',
		]);
	});

	test('runs are kept newest first, as many as are kept, and the day\'s starts are counted across routines', () => {
		let one = routine();
		for (let i = 0; i < MOST_RUNS_KEPT + 3; i++) {
			one = withRun(one, { at: WEDNESDAY_8 + i * MIN, taskId: `t${i}` });
		}
		const other = withRun(routine({ id: 'r2' }), { at: WEDNESDAY_8 - 2 * DAY, taskId: 'old' });
		const skipped = withRun(routine({ id: 'r3' }), { at: WEDNESDAY_8, skipped: 'Skipped: x' });

		assert.deepStrictEqual({
			kept: one.runs.length,
			newest: one.runs[0].taskId,
			today: startedInLastDay([one, other, skipped], WEDNESDAY_8 + HOUR),
		}, {
			kept: MOST_RUNS_KEPT,
			newest: `t${MOST_RUNS_KEPT + 2}`,
			// Every start counts, the ones the row no longer keeps too; the two-day-old one does not.
			today: MOST_RUNS_KEPT + 3,
		});
	});

	test('the daily cap sees every start of the day, not only the runs the row keeps', () => {
		let hourly = routine({ trigger: { kind: 'every', hours: 1 } });
		for (let i = 0; i < 20; i++) {
			hourly = withRun(hourly, { at: WEDNESDAY_8 + i * HOUR, taskId: `t${i}` });
		}
		const now = WEDNESDAY_8 + 20 * HOUR;
		assert.deepStrictEqual({
			kept: hourly.runs.length,
			today: startedInLastDay([hourly], now),
			// A start a day old has dropped out of the count.
			tomorrow: startedInLastDay([hourly], WEDNESDAY_8 + 25 * HOUR),
			capped: mayRun(hourly, now, { ...FINE, startedToday: startedInLastDay([hourly], now) }).run,
		}, { kept: MOST_RUNS_KEPT, today: 20, tomorrow: 18, capped: false });
	});

	test('which saved files a save routine watches', () => {
		assert.deepStrictEqual([
			globMatches('src/**', 'src/a.ts'),
			globMatches('src/**', 'src/deep/b.ts'),
			globMatches('src/**', 'test/a.ts'),
			globMatches('**/*.ts', 'a.ts'),
			globMatches('**/*.ts', 'src/x/a.ts'),
			globMatches('*.md', 'docs/a.md'),
			globMatches('src/?.ts', 'src/a.ts'),
			globMatches('', 'a.ts'),
			globMatches('./src/**', 'src/a.ts'),
			globMatches('src/**', './src/a.ts'),
		], [true, true, false, true, true, false, true, false, true, true]);
	});

	test('a reflog line is a commit only where somebody committed', () => {
		const line = (what: string) => `aaa bbb Dawid <d@x> 1761040000 +0200\t${what}`;
		assert.deepStrictEqual([
			reflogSaysCommit(line('commit: add retries')),
			reflogSaysCommit(line('commit (amend): add retries')),
			reflogSaysCommit(line('commit (merge): Merge branch x')),
			reflogSaysCommit(line('commit (initial): init')),
			reflogSaysCommit(line('checkout: moving from main to x')),
			reflogSaysCommit(line('reset: moving to HEAD~1')),
			reflogSaysCommit(line('pull: Fast-forward')),
			reflogSaysCommit(''),
		], [true, true, true, true, false, false, false, false]);
	});

	test('what a routine\'s row says', () => {
		const tuesday = routine({ lastDueAt: at(21, 9) });
		assert.deepStrictEqual({
			triggers: WHEN_CHOICES.filter(one => one.trigger).map(one => [triggerSentence(one.trigger!), triggerIcon(one.trigger!)]),
			next: [
				nextSentence(routine(), WEDNESDAY_8),
				nextSentence(tuesday, at(21, 10)),
				nextSentence(routine({ enabled: false }), WEDNESDAY_8),
				nextSentence(routine({ trigger: { kind: 'commit' } }), WEDNESDAY_8),
				nextSentence(routine({ paused: 'Paused: x' }), WEDNESDAY_8),
			],
			last: [lastSentence(routine()), lastSentence(withRun(routine(), { at: at(21, 9, 5), taskId: 't' })), lastSentence(withRun(routine(), { at: WEDNESDAY_8, skipped: 'Skipped: busy' }))],
		}, {
			triggers: [
				['Every weekday at 09:00', 'clock'],
				['Every day at 09:00', 'clock'],
				['Every day at 02:00', 'clock'],
				['Every hour', 'clock'],
				['After every commit', 'git-commit'],
				['When the tests fail in a terminal', 'beaker'],
				['When a file matching src/** is saved', 'save'],
			],
			next: ['Next today at 09:00', 'Next tomorrow at 09:00', 'Off', 'Waiting for a commit', 'Paused: x'],
			last: ['Has not run yet', 'Last ran at 09:05', 'Skipped: busy'],
		});
	});
});
