/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Which model each of Claude Code's aliases stands for today. `opus` is whatever Claude Code
// decides is the latest Opus, so the version cannot be written down here - it would be right on
// the day it was written and wrong from the next release on. It is read out of the tool instead,
// and without asking any model anything: Claude Code names the model it resolved an alias to in the
// `system/init` event it prints before its first request, so it is run against an address where
// nothing listens, read up to that event, and stopped. No request leaves the machine and no part of
// the reader's plan is spent on finding out.

/**
 * Where the probe is pointed, and what it is told not to do on the way. Port 1 on the loopback
 * address refuses at once; the second keeps it from reaching anywhere else either.
 */
export const CLAUDE_PROBE_ENV: Readonly<Record<string, string>> = {
	ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
	CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
};

/**
 * The run that names `alias`'s model. `--bare` keeps the reader's own hooks and plugins from
 * running for something that is not a session of theirs; it leaves how an alias is resolved alone,
 * measured on claude 2.1.302 against the same aliases without it.
 */
export function probeArgs(alias: string): string[] {
	return ['-p', '--bare', '--output-format', 'stream-json', '--verbose', '--max-turns', '1', '--permission-mode', 'plan', '--model', alias];
}

/** The model a line of Claude Code's stream-json says the run uses, where it is the `init` event. */
export function initModelOf(line: string): string | undefined {
	const trimmed = line.trim();
	if (!trimmed.startsWith('{')) {
		return undefined;
	}
	try {
		const event = JSON.parse(trimmed) as { readonly type?: unknown; readonly subtype?: unknown; readonly model?: unknown };
		return event.type === 'system' && event.subtype === 'init' && typeof event.model === 'string' && event.model ? event.model : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The version a reader would say, out of a model's full name: `claude-opus-5-5` is 5.5,
 * `claude-fable-5-1[1m]` 5.1, a dated `claude-haiku-4-5-20251001` 4.5 and `claude-opus-4` plain 4.
 * The window is left out: the list says it in a column of its own.
 */
export function versionLabel(model: string): string | undefined {
	const named = /^claude-[a-z]+-(?<major>\d+)(?:-(?<minor>\d{1,2}))?(?:-\d{8})?(?:\[[^\]]*\])?$/.exec(model.trim().toLowerCase());
	if (!named?.groups) {
		return undefined;
	}
	return named.groups.minor ? `${named.groups.major}.${named.groups.minor}` : named.groups.major;
}
