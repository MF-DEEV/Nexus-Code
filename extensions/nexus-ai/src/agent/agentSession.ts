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
import { adviseCall, budgetFor, callKey, fitTranscript, outOfStepsMessage, refusalMessage, resultMessage, ToolExecutor, ToolOutcome } from '../pure/agentLoop';
import { firstToolCall, proseBefore, TOOLS, ToolSpec, withoutFakeResults, withoutPartialCall, withoutUnfinishedCall } from '../pure/tools';
import { splitReasoning } from '../pure/reasoning';
import { problemNote } from '../pure/diagnostics';

export interface AgentStep {
	readonly label: string;
	readonly detail?: string;
	readonly ms?: number;
	readonly state: 'running' | 'done' | 'failed';
}

export interface AgentHooks {
	/** The whole visible answer so far, tool calls taken out. Called on every token. */
	readonly onText: (text: string) => void;
	readonly onThought: (text: string) => void;
	/** The tool steps, replaced whole each time one changes. Short lists; not worth a delta. */
	readonly onSteps: (steps: readonly AgentStep[]) => void;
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
	): Promise<AgentOutcome> {
		// What the prompt taught, which is what the parser must read against.
		const known = limits.tools ?? TOOLS;
		const transcript: ChatMessage[] = [...messages];
		const steps: AgentStep[] = [];
		const seen: string[] = [];
		const wrote: string[] = [];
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

			try {
				const options: CompletionOptions = {
					contextWindow: limits.contextWindow,
					maxTokens: limits.replyTokens,
					onThought: hooks.onThought,
				};
				stats = await this.provider.chat(model, fitTranscript(transcript, budget), token => {
					raw += token;
					if (!cutting && firstToolCall(raw, known)) {
						cutting = true;
						turn.abort();
					}
					show();
				}, turn.signal, options);
			} catch (failure) {
				if (signal.aborted) {
					break;
				}
				if (!cutting) {
					error = failure instanceof Error ? failure.message : String(failure);
					break;
				}
			} finally {
				signal.removeEventListener('abort', relay);
			}

			const call = firstToolCall(raw, known);
			const prose = proseBefore(raw, call);
			if (!call) {
				// No call, so this is the answer. Everything the model wrote this turn is kept.
				// Said outright rather than through `show()`: this turn's prose has just become
				// part of `settled`, and `show()` would put it after itself a second time.
				settled = withoutFakeResults(withoutUnfinishedCall(joined(settled, prose), known));
				hooks.onText(settled);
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
			const advice = adviseCall(seen, key);
			seen.push(key);
			if (advice === 'stuck') {
				steps.push({ label: `Stopped: asked for ${call.name} the same way three times`, state: 'failed' });
				hooks.onSteps(steps);
				transcript.push(refusalMessage(call, 'you have now asked for exactly this three times. Stop calling tools and say what you have found and what is blocking you.'));
				const last = await this.finalWord(model, transcript, limits, budget, hooks, settled, signal);
				settled = last.text;
				stats = last.stats ?? stats;
				break;
			}

			const at = steps.length;
			steps.push({ label: runningLabel(call.name), state: 'running' });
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
			steps[at] = {
				label: outcome.label,
				detail: outcome.detail,
				ms: outcome.ms ?? Date.now() - started,
				state: outcome.ok ? 'done' : 'failed',
			};
			hooks.onSteps(steps);
			if (outcome.wrote && !wrote.includes(outcome.wrote)) {
				wrote.push(outcome.wrote);
			}

			if (signal.aborted) {
				break;
			}
			if (outcome.declined) {
				// The person said no. Carrying on would mean the model working around a decision
				// somebody just made, which is not what "no" means.
				transcript.push(resultMessage(call, outcome.body));
				const last = await this.finalWord(model, transcript, limits, budget, hooks, settled, signal);
				settled = last.text;
				break;
			}

			if (outcome.wrote) {
				leftProblems = outcome.newProblems ? leftProblems + 1 : 0;
			}
			const notes = [
				advice === 'repeated' ? '(You already asked for exactly this. The answer has not changed — do something else.)' : undefined,
				outcome.newProblems ? problemNote(leftProblems) : undefined,
			].filter((one): one is string => one !== undefined);
			transcript.push(resultMessage(call, [outcome.body, ...notes].join('\n\n')));

			if (used >= limits.maxSteps) {
				steps.push({ label: `Used all ${limits.maxSteps} steps`, state: 'failed' });
				hooks.onSteps(steps);
				transcript.push(outOfStepsMessage(limits.maxSteps));
				const last = await this.finalWord(model, transcript, limits, budget, hooks, settled, signal);
				settled = last.text;
				stats = last.stats ?? stats;
				break;
			}
		}

		return { text: settled, steps, stats, stopped: signal.aborted, error, wrote, used };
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
		try {
			const stats = await this.provider.chat(model, fitTranscript(transcript, budget), token => {
				raw += token;
				const visible = withoutPartialCall(proseBefore(raw, firstToolCall(raw, known)), known);
				hooks.onText(withoutFakeResults(joined(settled, visible)));
			}, signal, {
				contextWindow: limits.contextWindow,
				maxTokens: limits.replyTokens,
				onThought: hooks.onThought,
			});
			const prose = proseBefore(raw, firstToolCall(raw, known));
			return { text: withoutFakeResults(withoutUnfinishedCall(joined(settled, prose), known)), stats };
		} catch {
			const prose = proseBefore(raw, firstToolCall(raw, known));
			return { text: withoutFakeResults(withoutUnfinishedCall(joined(settled, prose), known)) };
		}
	}
}

/** What the row says while the tool is still working. Named for the doing, not for the tool. */
function runningLabel(name: string): string {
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
