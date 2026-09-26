/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What may be run without asking.
//
// The sibling of `safety.ts`, and written the same way: the whole of the decision in one file that
// can be read in a sitting and tested a case at a time, rather than spread through the code that
// runs things. An MCP tool is a wider power than an edit - it reaches a database, a repository, a
// production API - so the rules are stricter and the refusals are refusals rather than questions.
//
// Four rules decide everything.
//
// **Plan mode calls nothing.** Plan works out the steps and writes nothing; a tool call is the
// thing that writes. Refused before the tool is even looked at.
//
// **Chat, the default, asks.** A panel that reaches the world the moment it is opened has taken a
// decision nobody offered - the same argument that keeps Chat from writing to files. The single
// exception is a tool the server itself declares read-only *and* the reader has already allowed.
//
// **An absent hint is not a safe hint.** `readOnlyHint` and `destructiveHint` are strings a server
// wrote about itself, and the spec says outright that a client must treat them as untrusted. So
// they are used to *relax* nothing that was not also agreed to, and a tool that declares nothing
// at all is asked about in every mode - including Auto, which is the mode that would otherwise run
// it. Hints sort the UI; they never skip the question.
//
// **A prompted call never carries an agreement.** Where the model had no tool API and the call was
// read out of its prose, it is asked about every time, however many times the reader has allowed
// that tool - because what was parsed out of prose is not what the reader agreed to.

import { ModeId, modeOf } from './modes';
import { AlwaysAllow, stillAgreed } from './toolPin';
import { ToolDefinition } from './toolWire';

export type ToolVerdict = 'allow' | 'ask' | 'refuse';

export interface ToolJudged {
	readonly verdict: ToolVerdict;
	/** Why, in the words the card will use. Empty where there is nothing to say. */
	readonly because: string;
}

export interface JudgeInput {
	readonly mode: ModeId;
	/** The tool as it is *now*, or undefined where it is no longer offered. */
	readonly tool: ToolDefinition | undefined;
	readonly always: readonly AlwaysAllow[];
	/** Whether the server holding it is running. */
	readonly running: boolean;
	/** Whether the arguments matched the tool's own schema. */
	readonly validArguments: boolean;
	/** Whether the call was read out of the model's prose rather than taken off the wire. */
	readonly prompted: boolean;
}

export function judgeTool(input: JudgeInput): ToolJudged {
	if (!input.tool) {
		return { verdict: 'refuse', because: 'that tool is not connected any more' };
	}
	if (!input.validArguments) {
		return { verdict: 'refuse', because: 'the arguments do not match what the tool takes' };
	}

	const mode = modeOf(input.mode);
	const withheld = whyNoTools(mode.id);
	if (withheld) {
		return { verdict: 'refuse', because: withheld };
	}
	if (!input.running) {
		// Not a refusal: the server can be started, and the card offers to.
		return { verdict: 'ask', because: 'that server is not running yet' };
	}

	const agreed = !input.prompted && stillAgreed(input.always, input.tool);
	const readOnly = input.tool.annotations?.readOnlyHint === true;

	switch (mode.id) {
		case 'chat':
			return agreed && readOnly
				? { verdict: 'allow', because: '' }
				: { verdict: 'ask', because: 'Chat mode asks before anything reaches outside the editor' };
		case 'edit':
			return agreed
				? { verdict: 'allow', because: '' }
				: { verdict: 'ask', because: '' };
		// Agent is Edit's rule, not Auto's. It runs unattended for many steps, so an agreement has to
		// mean something or the reader is asked the same question twenty times in one run - and the
		// Always allow button records something with no effect in the mode it was pressed in. But it
		// is not Auto: Auto reads a server's own hints to skip the question for a tool nobody
		// agreed to, and an unattended loop is the last place to trust a server's word about itself.
		case 'agent':
			return agreed
				? { verdict: 'allow', because: '' }
				: { verdict: 'ask', because: 'Agent asks before anything reaches outside the editor' };
		case 'auto':
			if (agreed) {
				return { verdict: 'allow', because: '' };
			}
			if (!input.tool.annotations?.declared) {
				return { verdict: 'ask', because: 'that server does not say what this tool does to the world' };
			}
			if (input.tool.annotations.destructiveHint) {
				return { verdict: 'ask', because: 'the server says this one destroys things' };
			}
			if (input.tool.annotations.openWorldHint) {
				return { verdict: 'ask', because: 'the server says this one reaches outside your machine' };
			}
			return readOnly
				? { verdict: 'allow', because: '' }
				: { verdict: 'ask', because: 'the server does not say this one only reads' };
		default:
			return { verdict: 'ask', because: '' };
	}
}

/**
 * Whether the arguments the model wrote match what the tool takes.
 *
 * Deliberately shallow: required keys present, and no key the schema does not have where it says
 * it takes no others. A full JSON Schema validator is a dependency and a maintenance surface, and
 * what this is for is catching the model inventing an argument - which is a missing or a spurious
 * key, every time. The server validates properly; this is so an obvious miss is refused before it
 * costs a round trip, and so the card never shows a call that was never going to work.
 */
export function argumentsFit(schema: Record<string, unknown> | undefined, input: Record<string, unknown>): boolean {
	if (!schema || typeof schema !== 'object') {
		return true;
	}
	const properties = schema.properties && typeof schema.properties === 'object'
		? schema.properties as Record<string, unknown>
		: undefined;
	const required = Array.isArray(schema.required) ? schema.required as string[] : [];
	for (const key of required) {
		if (input[key] === undefined) {
			return false;
		}
	}
	if (properties && schema.additionalProperties === false) {
		for (const key of Object.keys(input)) {
			if (properties[key] === undefined) {
				return false;
			}
		}
	}
	return true;
}

/**
 * What the model may be told about tools in this mode at all.
 *
 * Plan writes nothing and calls nothing. Agent drives its own loop with its own tools, taught as
 * tags: a model handed both protocols in one prompt writes one inside the other, so MCP stays out
 * of it and the window says so rather than offering tools that never arrive.
 */
export function toolsAllowedIn(mode: ModeId): boolean {
	return whyNoTools(mode) === '';
}

/**
 * Why this mode is given no tools, in the words every surface uses. Empty where it is given them.
 *
 * In one place because three surfaces say it: the tools row under the composer's plus, the MCP window, and the
 * refusal a call gets if one ever arrives anyway. Only Plan is left, and Agent is not: a server's
 * tools are taught to it *in its own tag protocol* rather than beside it, so there are not two
 * protocols in one prompt and there is nothing to keep apart.
 */
export function whyNoTools(mode: ModeId): string {
	return modeOf(mode).id === 'plan' ? 'Plan works out the steps and calls nothing.' : '';
}
