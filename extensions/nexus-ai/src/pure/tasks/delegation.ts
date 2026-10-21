/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { TaskAgent } from '../agents';
import type { ToolSpec } from '../tools';

// One agent handing part of its task to another and waiting for the answer.
//
// Grok Bot's bots pass work to whichever bot's description fits. Here an agent whose file lists
// `delegates` is taught one more tool, `delegate_task`, whose summary names those agents and what
// each is for - so the model picks by description, as there - and a call to it runs the other agent
// on the same copy of the repository while the first one waits, then hands its answer back as the
// tool's result. A coder asks the reviewer to look at what it just wrote; a test fixer asks the
// reviewer whether its fix is the right one.
//
// **The helper works in the same worktree, on the same model.** The caller is blocked in the tool
// call, so nothing writes beside it; what the helper changes is the caller's to keep or undo, and is
// committed with the caller's turn. On the same model because a helper that moved the code to
// another service would be a crossing nobody approved - the agent's own `model:` is not read here.
//
// **It cannot run away.** A helper is never taught the tool itself (one level deep, so no cycle can
// form), an agent cannot hand work to itself, a turn may delegate at most `MOST_DELEGATIONS` times,
// and a helper has `HELPER_STEPS` steps however many the caller had left.

/** The tool's name as the model writes it. */
export const DELEGATE_TOOL = 'delegate_task';

/** How many times one turn may hand work on. */
export const MOST_DELEGATIONS = 3;

/** How many steps a helper may take. */
export const HELPER_STEPS = 12;

/** The agents an agent may hand work to: the ones it lists that exist, never itself. */
export function delegatesOf(agent: TaskAgent | undefined, catalog: readonly TaskAgent[]): TaskAgent[] {
	if (!agent) {
		return [];
	}
	return agent.delegates
		.filter(id => id !== agent.id)
		.map(id => catalog.find(one => one.id === id))
		.filter((one): one is TaskAgent => one !== undefined);
}

/**
 * What a routine is pinned to: the agent's file and the files of every agent it may hand work to.
 * A pull that replaces a helper (a project `reviewer.md` over the built-in one) changes what runs
 * unattended as surely as one that rewrites the agent itself.
 */
export function agentPin(agent: TaskAgent, catalog: readonly TaskAgent[]): string {
	return [agent.hash, ...delegatesOf(agent, catalog).map(one => `${one.id}:${one.hash}`)].join('+');
}

/** The tool, taught with the agents it can reach and what each is for. */
export function delegateSpec(targets: readonly TaskAgent[]): ToolSpec {
	const listed = targets.map(one => `${one.id} (${one.description || one.name}${one.readOnly ? '; changes no file' : ''})`).join('; ');
	const first = targets[0]?.id ?? 'reviewer';
	return {
		name: DELEGATE_TOOL,
		summary: `Hand part of this task to another agent and wait for its answer. It works in this same copy of the repository. Agents you can ask: ${listed}.`,
		params: [
			{ name: 'agent', required: true, note: 'the id of the agent to ask' },
			{ name: 'task', required: true, note: 'what you want it to do, as a sentence it can act on alone' },
		],
		example: `<${DELEGATE_TOOL}>\n<agent>${first}</agent>\n<task>Review the change to src/net.ts for bugs and say what to fix</task>\n</${DELEGATE_TOOL}>`,
	};
}

/** Why a delegation cannot happen, said to the model; undefined where it can. */
export function whyNotDelegate(asked: string, task: string, targets: readonly TaskAgent[], used: number): string | undefined {
	if (!task.trim()) {
		return 'Say what the other agent should do.';
	}
	if (used >= MOST_DELEGATIONS) {
		return `You have already handed work on ${MOST_DELEGATIONS} times in this turn, which is the most a turn may. Finish the rest yourself.`;
	}
	if (!targets.some(one => one.id === asked.trim().toLowerCase())) {
		return `There is no agent called ${asked} you can ask. You can ask: ${targets.map(one => one.id).join(', ') || 'nobody'}.`;
	}
	return undefined;
}

/** What the trail says while a helper works and once it is done. */
export function delegateLabel(name: string, task: string, state: 'running' | 'done' | 'failed', doing?: string): string {
	const short = task.replace(/\s+/g, ' ').trim();
	const what = short.length > 60 ? `${short.slice(0, 59)}…` : short;
	if (state === 'running') {
		return doing ? `${name}: ${doing}` : `Asking ${name}: ${what}`;
	}
	return state === 'done' ? `Asked ${name}: ${what}` : `${name} could not finish: ${what}`;
}

/** What goes back to the caller's model: the helper's answer, and the files it changed. */
export function delegateBody(name: string, answer: string, wrote: readonly string[], failure?: string): string {
	const changed = wrote.length ? `\n\n(${name} changed: ${wrote.join(', ')}.)` : '';
	if (failure) {
		return `${name} stopped before it finished: ${failure}${answer.trim() ? `\n\nWhat it said before that:\n${answer.trim()}` : ''}${changed}`;
	}
	return `${name} answered:\n\n${answer.trim() || '(nothing)'}${changed}`;
}

/** The helper's steps and answer as one block behind the trail's row, for the reader. */
export function delegateDetail(steps: readonly { readonly label: string; readonly state: string }[], answer: string): string {
	const marks: Record<string, string> = { done: '✓', failed: '×', running: '…' };
	const trail = steps.map(one => `${marks[one.state] ?? '·'} ${one.label}`).join('\n');
	return [trail, answer.trim()].filter(Boolean).join('\n\n');
}
