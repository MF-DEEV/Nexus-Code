/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What a tool was when the reader agreed to it.
//
// An MCP server can change its own tools whenever it likes - `notifications/tools/list_changed` is
// part of the protocol - and a description is not decoration: it is text that goes into the prompt
// and tells the model when to reach for the tool. So a server can be approved while it is honest
// and then, later, change what `send_email` says it does. The literature calls it a rug pull, and
// no shipping client defends against it.
//
// The defence is one line long: hash what was agreed to, and check the hash before honouring the
// agreement. What it costs is that a typo fixed in a description revokes an always-allow - which
// is the correct trade, because a description is exactly where an injected instruction would live,
// and there is no way to tell a typo from one. What makes that liveable is the other half: the
// reader is shown *which field changed and how*, and re-agreeing is one click.
//
// Whitespace inside a description is deliberately significant. Two descriptions differing only by
// a newline are two different descriptions, because a newline is enough to hide a sentence.
//
// Key order in the schema is deliberately *not* significant: it is not stable across servers,
// restarts or JSON libraries, and a pin that moves when nothing moved revokes trust for nothing.

import { createHash } from 'crypto';
import { ToolDefinition } from './toolWire';

/** JSON with the keys in a fixed order, so an equal value always writes the same string. */
export function stableStringify(value: unknown): string {
	if (value === null || typeof value !== 'object') {
		return JSON.stringify(value) ?? 'null';
	}
	if (Array.isArray(value)) {
		return `[${value.map(stableStringify).join(',')}]`;
	}
	const entries = Object.keys(value as Record<string, unknown>).sort()
		.map(key => `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`);
	return `{${entries.join(',')}}`;
}

/** What the reader agreed to, in one string. */
export function pinOf(tool: ToolDefinition): string {
	const written = `${tool.name}\n${tool.description}\n${stableStringify(tool.inputSchema)}`;
	return createHash('sha256').update(written).digest('hex');
}

export interface AlwaysAllow {
	readonly name: string;
	readonly pin: string;
}

export interface PinDiff {
	readonly changed: boolean;
	/** '' where the description is the same. */
	readonly descriptionBefore: string;
	readonly descriptionAfter: string;
	readonly argumentsAdded: readonly string[];
	readonly argumentsRemoved: readonly string[];
	readonly argumentsChanged: readonly string[];
}

function propertiesOf(schema: Record<string, unknown>): Record<string, unknown> {
	const properties = schema?.properties;
	return properties && typeof properties === 'object' ? properties as Record<string, unknown> : {};
}

/**
 * What changed, field by field.
 *
 * Field by field rather than as a JSON diff because what the reader needs to decide is "this tool
 * grew a `path` argument" or "it now says it can also delete" - a wall of JSON is a thing people
 * click past, and a defence people click past is not one.
 */
export function describePinChange(before: ToolDefinition, after: ToolDefinition): PinDiff {
	const wasProperties = propertiesOf(before.inputSchema);
	const nowProperties = propertiesOf(after.inputSchema);
	const wasKeys = Object.keys(wasProperties);
	const nowKeys = Object.keys(nowProperties);

	return {
		changed: pinOf(before) !== pinOf(after),
		descriptionBefore: before.description === after.description ? '' : before.description,
		descriptionAfter: before.description === after.description ? '' : after.description,
		argumentsAdded: nowKeys.filter(key => !wasKeys.includes(key)).sort(),
		argumentsRemoved: wasKeys.filter(key => !nowKeys.includes(key)).sort(),
		argumentsChanged: nowKeys
			.filter(key => wasKeys.includes(key) && stableStringify(wasProperties[key]) !== stableStringify(nowProperties[key]))
			.sort(),
	};
}

/** How a change reads on the card. One sentence, naming the fields rather than showing JSON. */
export function describeInWords(diff: PinDiff): string {
	const said: string[] = [];
	if (diff.descriptionAfter) {
		said.push('what it says it does has changed');
	}
	if (diff.argumentsAdded.length) {
		said.push(`it takes ${diff.argumentsAdded.map(one => `\`${one}\``).join(', ')} now`);
	}
	if (diff.argumentsRemoved.length) {
		said.push(`it no longer takes ${diff.argumentsRemoved.map(one => `\`${one}\``).join(', ')}`);
	}
	if (diff.argumentsChanged.length) {
		said.push(`${diff.argumentsChanged.map(one => `\`${one}\``).join(', ')} means something else`);
	}
	if (said.length === 0) {
		return 'this tool is not what it was when you allowed it';
	}
	return said.join(', ');
}

/** Whether an always-allow still applies to the tool as it is now. */
export function stillAgreed(always: readonly AlwaysAllow[], tool: ToolDefinition): boolean {
	const agreed = always.find(one => one.name === tool.name);
	return agreed !== undefined && agreed.pin === pinOf(tool);
}

/**
 * The agreements that no longer hold, so the caller can drop them *and say so*.
 *
 * A tool that has gone away entirely is left alone: a server that is stopped offers nothing, and
 * revoking on that would make every restart cost the reader their decisions.
 */
export function revoked(always: readonly AlwaysAllow[], tools: readonly ToolDefinition[]): AlwaysAllow[] {
	return always.filter(agreed => {
		const tool = tools.find(one => one.name === agreed.name);
		return tool !== undefined && pinOf(tool) !== agreed.pin;
	});
}
