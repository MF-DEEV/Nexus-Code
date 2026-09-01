/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The conversation the model is told about, rebuilt from the conversation the reader can see.
//
// The panel keeps turns to draw and a history to send, and they are not the same list: a turn
// holds cards, steps and decisions, while a history holds what the model needs to make sense of
// what it said last time. Tool calls are where the difference becomes load-bearing.
//
// **The orphan rule.** An assistant turn that declares a tool call must be followed by that call's
// result. Anthropic answers a dangling `tool_use` with a flat 400; the other wires accept it and
// quietly reason from a hole. So a turn whose results were lost - the panel was closed mid-call,
// the conversation was reopened from disk, the reader retried from further up - is replayed as
// *text*, with the call summarised in prose. The model then knows a tool was used and that the
// answer is gone, which is the truth, rather than being handed an incomplete exchange.

import { ToolCall } from './toolWire';

/** What became of one call, as the panel drew it. */
export type ToolTurnState = 'awaiting' | 'running' | 'done' | 'failed' | 'denied' | 'cancelled' | 'stale';

export interface ToolTurn {
	readonly id: string;
	readonly server: string;
	readonly serverName: string;
	/** Qualified, as the model wrote it. */
	readonly name: string;
	/** As the server calls it, for the card. */
	readonly tool: string;
	readonly input: Record<string, unknown>;
	readonly inputText: string;
	/**
	 * Required, not optional. `workspaceState` drops `undefined` on the way out, and a card
	 * restored without a state offers to run something that already ran.
	 */
	readonly state: ToolTurnState;
	/** Everything the tool said. What the panel shows. */
	readonly output?: string;
	/** What the model was given, where that is less. */
	readonly shown?: string;
	readonly droppedChars?: number;
	readonly ms?: number;
	readonly isError?: boolean;
	/** The tool's pin at the moment it was allowed, so a later change can be noticed. */
	readonly pin?: string;
	/** Why it was refused or held, in the words the card uses. */
	readonly because?: string;
	/** Whether the call was read out of prose rather than taken off the wire. */
	readonly prompted?: boolean;
}

/** Enough of a turn for this file to work on. The panel's own `Turn` is a superset. */
export interface Turnish {
	readonly role: 'user' | 'assistant';
	readonly text: string;
	readonly calls?: readonly ToolTurn[];
}

export interface HistoryMessage {
	readonly role: 'system' | 'user' | 'assistant' | 'tool';
	readonly content: string;
	readonly toolCalls?: readonly ToolCall[];
	readonly toolCallId?: string;
	readonly toolName?: string;
	readonly isError?: boolean;
}

/** A call that finished, one way or another, and so has something to say back to the model. */
function answered(call: ToolTurn): boolean {
	return call.state === 'done' || call.state === 'failed' || call.state === 'denied' || call.state === 'cancelled';
}

/** The calls on a turn that were declared but never answered. */
export function orphanedCalls(turn: Turnish): ToolTurn[] {
	return (turn.calls ?? []).filter(call => !answered(call));
}

function resultOf(call: ToolTurn): string {
	switch (call.state) {
		case 'denied':
			return 'The reader did not allow this call.';
		case 'cancelled':
			return 'The reader stopped this call.';
		default:
			return call.shown ?? call.output ?? '';
	}
}

/** How a turn whose results are gone is described instead of replayed. */
function inProse(turn: Turnish): string {
	const named = (turn.calls ?? []).map(call => call.name).join(', ');
	const said = turn.text.trim();
	const note = `[Nexus asked ${named} here, and the answer was lost when the panel was closed.]`;
	return said ? `${said}\n\n${note}` : note;
}

/**
 * What the model is told, out of what the reader can see.
 *
 * Every assistant turn either carries all of its calls with all of their results, or none of them.
 * There is no middle: a half-replayed exchange is the failure this exists to prevent.
 */
export function historyFrom(turns: readonly Turnish[]): HistoryMessage[] {
	const history: HistoryMessage[] = [];
	for (const turn of turns) {
		if (turn.role === 'user') {
			history.push({ role: 'user', content: turn.text });
			continue;
		}
		const calls = turn.calls ?? [];
		if (calls.length === 0) {
			history.push({ role: 'assistant', content: turn.text });
			continue;
		}
		if (orphanedCalls(turn).length > 0) {
			history.push({ role: 'assistant', content: inProse(turn) });
			continue;
		}
		history.push({
			role: 'assistant',
			content: turn.text,
			toolCalls: calls.map(call => ({ id: call.id, name: call.name, input: call.input, rawInput: call.inputText })),
		});
		for (const call of calls) {
			history.push({
				role: 'tool',
				content: resultOf(call),
				toolCallId: call.id,
				toolName: call.name,
				isError: call.isError === true || call.state === 'failed',
			});
		}
	}
	return history;
}
