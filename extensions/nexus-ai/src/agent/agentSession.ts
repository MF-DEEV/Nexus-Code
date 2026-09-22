/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The loop.
//
// Ask, read what came back, do the one thing it asked for, hand the result back, ask again. That is
// the whole of it, and everything else in this file is one of the four ways it goes wrong.
//
// **It never stops.** A model that writes no tool call has finished - that is the terminator, and
// it is the only one. The alternative, telling the model it must always call something, is what
// produces the loop every local-model agent has been reported stuck in: a model that has run out
// of ideas is nagged into calling the same tool forever. Here, running out of ideas ends the task
// with whatever prose it wrote, which is also what the person wanted to read.
//
// **It answers before it looks.** Left to itself a model writes the tool call and then keeps
// writing, inventing the result it hopes for and reasoning on from there - confidently, and about
// a file it has not read. So the stream is cut the moment one whole call has arrived. Nothing after
// the call is ever seen, which means nothing invented can be believed.
//
// **It goes round in circles.** Asking for the same file twice is normal; asking a third time is a
// model that is not going to get anywhere. The second time it is told it has seen this before, the
// third time the run ends.
//
// **It runs out of room.** Results are large, the conversation only grows, and the backend's answer
// to a prompt that is too long is to cut the front off - which is the system prompt, which is the
// tool protocol. So the transcript is fitted here, from the back, before every ask.

import { ChatMessage, CompletionOptions, CompletionStats, ModelProvider } from '../providers/modelProvider';
import { adviseCall, budgetFor, callKey, fitTranscript, outOfStepsMessage, refusalMessage, resultMessage, ToolExecutor, ToolOutcome, withNewestPictures } from '../pure/agentLoop';
import {
	changedTestLabel, changedTestNote, Ending, harnessResult, NoTests, noTests, nudgeMessage, RunKind, TestChange, TestCommand,
	TestLedger, TestsHook, testsLabel, testsNote, TestsVerdict, TESTS_NUDGED, TESTS_RUNNING,
} from '../pure/testLoop';
import { danglingCall, firstToolCall, proseBefore, TOOLS, ToolSpec, withoutFakeResults, withoutPartialCall, withoutUnfinishedCall } from '../pure/tools';
import { splitReasoning, StepImage, StepRow } from '../pure/reasoning';
import { ChatImage } from '../pure/images';
import { problemNote } from '../pure/diagnostics';
import { addUsage, UsageCounts } from '../pure/usage';

/** One request that happened and reported nothing. Not the same thing as one that reported zero. */
const NOTHING_COUNTED: UsageCounts = { requests: 1, counted: 0 };

export interface AgentStep {
	readonly label: string;
	readonly detail?: string;
	readonly ms?: number;
	readonly state: 'running' | 'done' | 'failed';
	/** What the page logged, for rows rather than a block of text. */
	readonly rows?: readonly StepRow[];
	/** What the agent's browser showed after this step, by reference. */
	readonly image?: StepImage;
}

export interface AgentHooks {
	/** The whole visible answer so far, tool calls taken out. Called on every token. */
	readonly onText: (text: string) => void;
	readonly onThought: (text: string) => void;
	/** The tool steps, replaced whole each time one changes. Short lists; not worth a delta. */
	readonly onSteps: (steps: readonly AgentStep[]) => void;
	/**
	 * The running total for this turn, after each request settles.
	 *
	 * A run is a dozen requests each carrying the whole history, so what it has cost is only worth
	 * knowing while it is still possible to stop it. Called with the total so far and not with the
	 * step's own numbers, because the caller draws a total and adding twice is the easy mistake.
	 */
	readonly onUsage?: (usage: UsageCounts) => void;
	/**
	 * Puts a picture a tool took where the panel can draw it again, and answers with the reference.
	 *
	 * The bytes never sit on a step: a step is written into workspace state with the conversation
	 * on every message after it, and a screenshot there is a megabyte written again each time.
	 * Absent, pictures are shown to the model where the model can see and drawn for nobody.
	 */
	readonly keep?: (image: ChatImage, alt: string) => Promise<StepImage | undefined>;
}

export interface AgentOutcome {
	readonly text: string;
	readonly steps: readonly AgentStep[];
	readonly stats: CompletionStats;
	readonly stopped: boolean;
	readonly error?: string;
	/** Files the run changed, in the order it changed them, each named once. */
	readonly wrote: readonly string[];
	/** How many tool calls it made. */
	readonly used: number;
	/**
	 * What became of the project's tests, where this run changed anything they could be about.
	 *
	 * The line under the answer, and the one thing in this outcome that is about what the run
	 * *proved* rather than what it did.
	 */
	readonly tests?: TestsVerdict;
}

export interface AgentLimits {
	readonly maxSteps: number;
	readonly contextWindow: number;
	readonly replyTokens: number;
	/**
	 * Every tool this run was taught, built in and from the servers alike.
	 *
	 * Passed rather than assumed because the parser's one safety rule is that a call is a call only
	 * if it names a tool that was *offered* - so the list the prompt taught and the list the parser
	 * reads against have to be the same list, or a server's tool is written by the model and then
	 * read as prose.
	 */
	readonly tools?: readonly ToolSpec[];
}

export class AgentSession {

	constructor(
		private readonly provider: ModelProvider,
		private readonly tools: ToolExecutor,
	) { }

	async run(
		model: string,
		messages: readonly ChatMessage[],
		limits: AgentLimits,
		hooks: AgentHooks,
		signal: AbortSignal,
		tests?: TestsHook,
	): Promise<AgentOutcome> {
		// What the prompt taught, which is what the parser must read against.
		const known = limits.tools ?? TOOLS;
		const transcript: ChatMessage[] = [...messages];
		const steps: AgentStep[] = [];
		// What has been asked for, and whether the ask changed a file. Both, because after a change
		// the world is not the one the earlier asks were answered from: reading that file again, or
		// running the tests again, is a different question with a different answer, and counting it
		// as a repeat is what used to end a fix loop on its third `npm test` as "stuck". A repeated
		// *change* still counts, so an edit that flips back and forth is caught as before.
		const seen: { key: string; wrote: boolean }[] = [];
		const wrote: string[] = [];
		// Everything this run has done to the project's tests. Absent where the caller taught no
		// test command and no way of asking for one, which is what keeps Agent mode's behaviour
		// exactly as it was for anybody who turns this off.
		const ledger = tests ? new TestLedger(tests.writeTests, tests.known) : undefined;
		let ending: Ending = 'answered';
		// How many changes in a row have left errors behind. Not how many errors there are: one
		// edit that does not compile is ordinary and a model fixes it next step, and it is only
		// the run of them that says the model is not going to.
		let leftProblems = 0;
		// The prose from the turns that are already behind us. The panel shows this plus whatever
		// the current turn has written so far, so an answer built over six turns reads as one.
		let settled = '';
		let stats: CompletionStats = {};
		let used = 0;
		let error: string | undefined;
		const budget = budgetFor(limits.contextWindow, limits.replyTokens);

		while (!signal.aborted) {
			const turn = new AbortController();
			const relay = () => turn.abort();
			signal.addEventListener('abort', relay, { once: true });
			// Cut as soon as one whole call has arrived, so nothing the model writes after it is
			// ever read. `cutting` keeps the abort from being reported as a failure.
			let cutting = false;
			let raw = '';

			const show = () => {
				const visible = withoutPartialCall(proseBefore(raw, firstToolCall(raw, known)), known);
				hooks.onText(withoutFakeResults(joined(settled, visible)));
			};

			// What this request has counted, taken off the wire as it arrives rather than out of the
			// return value. The request below is **aborted** the moment a whole tool call has been
			// written - which is the whole design of this loop - and an aborted request throws, so
			// its counts would otherwise never be seen at all. Measured against `qwen2.5-coder:7b` on
			// a two-file project: three requests, two of them cut, and the turn reported one of them.
			let counted: CompletionStats | undefined;
			try {
				const options: CompletionOptions = {
					contextWindow: limits.contextWindow,
					maxTokens: limits.replyTokens,
					onThought: hooks.onThought,
					onUsage: one => { counted = one; },
				};
				// Added, never replaced. One turn of Agent mode is a dozen requests, each carrying the
				// whole history, and the last of them is the cheapest - so a run whose stats were the
				// last step's under-reported the expensive part of every answer this mode gives.
				counted = await this.provider.chat(model, fitTranscript(transcript, budget), token => {
					raw += token;
					if (!cutting && firstToolCall(raw, known)) {
						cutting = true;
						turn.abort();
					}
					show();
				}, turn.signal, options);
			} catch (failure) {
				if (signal.aborted) {
					// Counted first: this request happened and the wire may well have said what it
					// cost before the reader pressed Stop.
					stats = addUsage(stats, counted ?? NOTHING_COUNTED);
					hooks.onUsage?.(stats);
					break;
				}
				if (!cutting) {
					stats = addUsage(stats, counted ?? NOTHING_COUNTED);
					hooks.onUsage?.(stats);
					error = failure instanceof Error ? failure.message : String(failure);
					break;
				}
			} finally {
				signal.removeEventListener('abort', relay);
			}
			// Always a request, counted or not. A backend that says nothing until it is done - which
			// is every local one - reports nothing for a step that was cut, and the panel then says
			// "at least" rather than a total the reader would take as complete.
			stats = addUsage(stats, counted ?? NOTHING_COUNTED);
			hooks.onUsage?.(stats);

			// A whole call, or - the reply being over - an opening tag of a tool that needs nothing,
			// left unclosed at its very end. Never while the reply is still arriving: the cut above
			// only ever fires on a whole call, so a reply that reaches here uncut is finished.
			const call = firstToolCall(raw, known) ?? (cutting ? undefined : danglingCall(raw, known));
			const prose = proseBefore(raw, call);
			if (!call) {
				// No call, so this is the answer. Everything the model wrote this turn is kept.
				// Said outright rather than through `show()`: this turn's prose has just become
				// part of `settled`, and `show()` would put it after itself a second time.
				settled = withoutFakeResults(withoutUnfinishedCall(joined(settled, prose), known));
				hooks.onText(settled);
				if (!tests || !ledger) {
					break;
				}
				// The model believes it has finished, and whether it has is a question about the
				// tests. This is the one place the loop goes on after prose and the only thing that
				// may make it: a change nothing has been run against is not finished work. Every
				// branch below either ends the run or asks the model exactly once more, so the run
				// is bounded by the rounds the ledger counts and not by the model's willingness.
				const answer = splitReasoning(prose, true).answer.trim();
				let again = false;
				while (!signal.aborted) {
					const next = ledger.atEnd();
					if (next === 'end') {
						break;
					}
					if (next === 'resolve') {
						await this.askForTests(tests, ledger, steps, hooks, signal);
						continue;
					}
					if (next === 'nudge') {
						// A change with no test beside it, said once and once only. The message is
						// the editor's and says so: a model told by "the person" to write a test
						// answers the person, and nobody asked this.
						const about = ledger.nudgeAbout();
						ledger.nudgeSent();
						transcript.push({ role: 'assistant', content: answer || '(nothing said)' });
						transcript.push({ role: 'user', content: nudgeMessage(about) });
						steps.push({ label: TESTS_NUDGED, state: 'done' });
						hooks.onSteps(steps);
						again = true;
						break;
					}
					const command = ledger.running;
					if (!command) {
						break;
					}
					const checked = await this.runTests(command, ledger, steps, hooks, signal);
					if (checked.kind !== 'failed' || signal.aborted) {
						break;
					}
					// The call is written in on the model's behalf, so the result it is handed still
					// follows a call: the protocol it was taught pairs the two, and a result standing
					// on its own reads as the one thing the prompt tells it never to write itself.
					transcript.push({
						role: 'assistant',
						content: `${answer}\n<run_command>\n<command>${command.line}</command>\n</run_command>`.trim(),
					});
					transcript.push(resultMessage(
						{ name: 'run_command', args: {}, start: 0, end: 0 },
						[harnessResult(command, checked.body), testsNote(ledger.redRounds)].join('\n\n'),
					));
					if (ledger.spent) {
						ending = 'gaveUp';
						steps.push({ label: `Stopped: the tests failed ${ledger.redRounds} rounds in a row`, state: 'failed' });
						hooks.onSteps(steps);
						const last = await this.finalWord(model, transcript, limits, budget, hooks, settled, signal);
						settled = last.text;
						stats = addUsage(stats, last.stats);
						hooks.onUsage?.(stats);
						break;
					}
					again = true;
					break;
				}
				if (again && !signal.aborted) {
					continue;
				}
				break;
			}

			settled = joined(settled, prose);
			// The model is told back exactly what was taken as its call, and nothing after it. Its
			// own invented continuation must not survive into the next turn as something it said.
			// Its thinking does not go back either: a reasoning model writes that for itself, it is
			// several times the length of the answer, and handing it back is how a small window
			// fills with a model rereading its own first guess instead of the file it just read.
			transcript.push({
				role: 'assistant',
				content: `${splitReasoning(prose, true).answer}\n${raw.slice(call.start, call.end)}`.trim(),
			});

			const key = callKey(call);
			// A tool that says the same call is worth making again - the browser's reads - is never
			// "stuck": what it looks at changes between two identical asks. The step budget is what
			// bounds those, as it bounds everything.
			const advice = known.find(one => one.name === call.name)?.repeatable ? 'go' : adviseCall(seen.map(one => one.key), key);
			seen.push({ key, wrote: false });
			if (advice === 'stuck') {
				ending = 'cut';
				steps.push({ label: `Stopped: asked for ${call.name} the same way three times`, state: 'failed' });
				hooks.onSteps(steps);
				transcript.push(refusalMessage(call, 'you have now asked for exactly this three times. Stop calling tools and say what you have found and what is blocking you.'));
				const last = await this.finalWord(model, transcript, limits, budget, hooks, settled, signal);
				settled = last.text;
				stats = addUsage(stats, last.stats);
				hooks.onUsage?.(stats);
				break;
			}

			const at = steps.length;
			steps.push({ label: runningLabel(call.name, known), state: 'running' });
			hooks.onSteps(steps);

			const started = Date.now();
			let outcome: ToolOutcome;
			try {
				outcome = await this.tools.run(call, signal, label => {
					// Only while the step is still the running one: a note that arrived late must
					// not overwrite the finished label with "waiting for…" after the fact.
					if (steps[at]?.state === 'running') {
						steps[at] = { label, state: 'running' };
						hooks.onSteps(steps);
					}
				});
			} catch (failure) {
				outcome = {
					ok: false,
					body: `That tool threw: ${failure instanceof Error ? failure.message : String(failure)}`,
					label: `${call.name} failed`,
				};
			}
			used++;
			// The ledger reads every step, and it reads it before the row is drawn: a test changed
			// while the tests are failing is said in the row itself, not only afterwards.
			let flagged: TestChange | undefined;
			let ranTests: RunKind | undefined;
			if (ledger) {
				if (outcome.wrote) {
					// `content` for a whole-file write: switching a test off by rewriting the file is the
					// easiest route of all, and read only through `search`/`replace` it would be filed
					// as an ordinary change.
					ledger.afterWrite(outcome.wrote, outcome.created === true, call.args['search'], call.args['replace'] ?? call.args['content']);
					flagged = ledger.flagFor(outcome.wrote);
				}
				if (call.name === 'run_command') {
					ranTests = ledger.afterRun(call.args['command'] ?? '', call.args['cwd'], outcome.ran, outcome.detail ?? outcome.body, false);
				}
			}
			// The picture for the reader is put away before the row is drawn, so the row arrives
			// with its picture rather than gaining one a moment later and moving what is below it.
			const image = outcome.figure && hooks.keep ? await hooks.keep(outcome.figure, outcome.figureAlt ?? outcome.label) : undefined;
			steps[at] = {
				label: `${outcome.label}${flagged ? ` — ${changedTestLabel(flagged)}` : ''}`,
				detail: outcome.detail,
				ms: outcome.ms ?? Date.now() - started,
				state: outcome.ok ? 'done' : 'failed',
				...(outcome.rows?.length ? { rows: outcome.rows } : {}),
				...(image ? { image } : {}),
			};
			hooks.onSteps(steps);
			if (outcome.wrote && !wrote.includes(outcome.wrote)) {
				wrote.push(outcome.wrote);
			}
			if (outcome.wrote && outcome.ok) {
				seen[seen.length - 1] = { key, wrote: true };
				// Forgotten: everything that only looked at something. See `seen` above.
				for (let each = seen.length - 1; each >= 0; each--) {
					if (!seen[each].wrote) {
						seen.splice(each, 1);
					}
				}
			}

			if (signal.aborted) {
				break;
			}
			if (outcome.declined) {
				// The person said no. Carrying on would mean the model working around a decision
				// somebody just made, which is not what "no" means.
				ending = 'cut';
				transcript.push(resultMessage(call, outcome.body));
				const last = await this.finalWord(model, transcript, limits, budget, hooks, settled, signal);
				settled = last.text;
				stats = addUsage(stats, last.stats);
				hooks.onUsage?.(stats);
				break;
			}

			if (outcome.wrote) {
				leftProblems = outcome.newProblems ? leftProblems + 1 : 0;
			}
			const notes = [
				advice === 'repeated' ? '(You already asked for exactly this. The answer has not changed — do something else.)' : undefined,
				outcome.newProblems ? problemNote(leftProblems) : undefined,
				flagged ? changedTestNote(flagged) : undefined,
				ranTests === 'failed' && ledger ? testsNote(ledger.redRounds) : undefined,
			].filter((one): one is string => one !== undefined);
			transcript.push(resultMessage(call, [outcome.body, ...notes].join('\n\n'), outcome.images));
			// The bound is on rounds of failing tests, not on who asked for the run. Checked here as
			// well as after the loop's own run, or a model that runs `npm test` itself goes round
			// until it runs out of steps - measured: twelve red rounds and no stop - which is the
			// unbounded fix loop this count exists to prevent.
			if (ranTests === 'failed' && ledger?.spent) {
				ending = 'gaveUp';
				steps.push({ label: `Stopped: the tests failed ${ledger.redRounds} rounds in a row`, state: 'failed' });
				hooks.onSteps(steps);
				const last = await this.finalWord(model, transcript, limits, budget, hooks, settled, signal);
				settled = last.text;
				stats = addUsage(stats, last.stats);
				hooks.onUsage?.(stats);
				break;
			}
			if (outcome.images?.length) {
				// Only the newest result keeps its pictures. Every request replays the whole
				// transcript, and a picture the model has already looked at costs the same again
				// at every step after it - for nothing, since the newest is what it is working from.
				transcript.splice(0, transcript.length, ...withNewestPictures(transcript));
			}

			if (used >= limits.maxSteps) {
				ending = 'cut';
				steps.push({ label: `Used all ${limits.maxSteps} steps`, state: 'failed' });
				hooks.onSteps(steps);
				transcript.push(outOfStepsMessage(limits.maxSteps));
				const last = await this.finalWord(model, transcript, limits, budget, hooks, settled, signal);
				settled = last.text;
				stats = addUsage(stats, last.stats);
				hooks.onUsage?.(stats);
				break;
			}
		}

		const verdict = ledger?.verdict(signal.aborted ? 'stopped' : ending);
		return { text: settled, steps, stats, stopped: signal.aborted, error, wrote, used, ...(verdict ? { tests: verdict } : {}) };
	}

	/**
	 * Asks how this project runs its tests, where nothing has said so far.
	 *
	 * Asked here rather than when the run starts, because this is the only moment it matters: a
	 * question that changed no file needs no answer, and a question asked of everybody who opens a
	 * panel is a question people learn to dismiss.
	 */
	private async askForTests(tests: TestsHook, ledger: TestLedger, steps: AgentStep[], hooks: AgentHooks, signal: AbortSignal): Promise<void> {
		// A row only where somebody is actually being waited on: the hook says so by saying what to
		// show, and a task, which never asks anybody, answers without a word.
		let at = -1;
		const say = (label: string) => {
			if (at < 0) {
				at = steps.length;
				steps.push({ label, state: 'running' });
			} else {
				steps[at] = { label, state: 'running' };
			}
			hooks.onSteps(steps);
		};
		// A question that throws - a picker disposed under it, a storage write that failed - must not
		// take the answer with it. The run is otherwise finished; the worst honest outcome is a line
		// saying the tests were not run.
		let answer: TestCommand | NoTests;
		try {
			answer = await tests.resolve(signal, say);
		} catch (failure) {
			answer = { none: failure instanceof Error ? failure.message : String(failure) };
		}
		const settle = (step: AgentStep) => {
			if (at >= 0) {
				steps[at] = step;
				hooks.onSteps(steps);
			}
		};
		if (noTests(answer)) {
			ledger.nothingToRun(answer.none, answer.unknown === true);
			settle({ label: 'The tests were not run', detail: answer.none, state: 'failed' });
			return;
		}
		ledger.found(answer);
		settle({ label: `Tests run with \`${answer.line}\``, state: 'done' });
	}

	/**
	 * Runs the project's tests and reads what they said.
	 *
	 * Through the same executor the model's own commands go through, deliberately: that is where
	 * the buffers the agent wrote are saved to disk first (a test process reads the file, not the
	 * editor's copy of it), where an unrecognised command is held for a person, and where the run
	 * is mirrored into a terminal somebody can read. A second path to spawning things would be a
	 * second set of all three to get wrong.
	 */
	private async runTests(command: TestCommand, ledger: TestLedger, steps: AgentStep[], hooks: AgentHooks, signal: AbortSignal): Promise<{ readonly kind: RunKind; readonly body: string }> {
		const at = steps.length;
		steps.push({ label: TESTS_RUNNING, state: 'running' });
		hooks.onSteps(steps);
		const started = Date.now();
		let outcome: ToolOutcome;
		try {
			outcome = await this.tools.run({
				name: 'run_command',
				args: { command: command.line, ...(command.cwd ? { cwd: command.cwd } : {}) },
				start: 0,
				end: 0,
			}, signal, label => {
				if (steps[at]?.state === 'running') {
					steps[at] = { label, state: 'running' };
					hooks.onSteps(steps);
				}
			});
		} catch (failure) {
			const because = failure instanceof Error ? failure.message : String(failure);
			outcome = { ok: false, body: `The tests could not be run: ${because}`, label: 'The tests could not be run', detail: because };
		}
		const kind = ledger.afterRun(command.line, command.cwd, outcome.ran, outcome.body, true);
		if (!outcome.ran) {
			// Refused, declined, or never started. None of those is a failing test, and the line
			// under the answer says which it was rather than implying the code is broken.
			ledger.nothingToRun(outcome.declined ? `you did not allow \`${command.line}\`` : (outcome.detail?.trim() || 'the tests could not be started'));
		}
		steps[at] = {
			label: outcome.ran ? testsLabel(command, kind, outcome.ran.code) : outcome.label,
			...(outcome.detail ? { detail: outcome.detail } : {}),
			ms: outcome.ms ?? Date.now() - started,
			state: kind === 'passed' ? 'done' : 'failed',
		};
		hooks.onSteps(steps);
		return { kind, body: outcome.body };
	}

	/**
	 * One more ask with tools already refused, purely to get a summary out.
	 *
	 * Its failures are swallowed on purpose: the run is over either way, and the useful thing on
	 * screen at that point is what the tools actually did, which is already drawn. An error thrown
	 * here would replace a working trail with a message about a request nobody made.
	 */
	private async finalWord(
		model: string,
		transcript: readonly ChatMessage[],
		limits: AgentLimits,
		budget: number,
		hooks: AgentHooks,
		settled: string,
		signal: AbortSignal,
	): Promise<{ text: string; stats?: CompletionStats }> {
		const known = limits.tools ?? TOOLS;
		let raw = '';
		let counted: CompletionStats | undefined;
		try {
			const last = await this.provider.chat(model, fitTranscript(transcript, budget), token => {
				raw += token;
				const visible = withoutPartialCall(proseBefore(raw, firstToolCall(raw, known)), known);
				hooks.onText(withoutFakeResults(joined(settled, visible)));
			}, signal, {
				contextWindow: limits.contextWindow,
				maxTokens: limits.replyTokens,
				onThought: hooks.onThought,
				onUsage: one => { counted = one; },
			});
			const prose = proseBefore(raw, firstToolCall(raw, known));
			return { text: withoutFakeResults(withoutUnfinishedCall(joined(settled, prose), known)), stats: last };
		} catch {
			const prose = proseBefore(raw, firstToolCall(raw, known));
			// This one's failures are swallowed - the run is over either way - but the request itself
			// still happened and still cost whatever it cost, so it is counted rather than forgotten.
			return {
				text: withoutFakeResults(withoutUnfinishedCall(joined(settled, prose), known)),
				stats: counted ?? NOTHING_COUNTED,
			};
		}
	}
}

/** What the row says while the tool is still working. Named for the doing, not for the tool. */
function runningLabel(name: string, known: readonly ToolSpec[] = TOOLS): string {
	// A tool that says what it is doing while it runs - the browser's do - is believed. The eight
	// below predate the field and are kept as they are.
	const said = known.find(one => one.name === name)?.running;
	if (said) {
		return said;
	}
	switch (name) {
		case 'read_file': return 'Reading a file';
		case 'list_files': return 'Listing a folder';
		case 'search_files': return 'Searching';
		// On screen the longest of any of them: a first call builds the lexical index before it can
		// answer. Left to the default it showed the bare identifier for those seconds.
		case 'search_codebase': return 'Searching the codebase';
		case 'get_problems': return 'Checking for problems';
		case 'run_command': return 'Running a command';
		case 'edit_file': return 'Changing a file';
		case 'write_file': return 'Writing a file';
		default: return name;
	}
}

/** One answer built out of several turns, with a blank line where each turn stopped. */
function joined(before: string, next: string): string {
	if (!before) {
		return next;
	}
	return next ? `${before}\n\n${next}`.trimEnd() : before;
}
