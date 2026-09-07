/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What the page logged, read out of what the browser server said.
//
// Playwright MCP answers `browser_console_messages` as text, in a shape measured against version
// 0.0.80 rather than read out of its documentation, because the documentation does not say:
//
//   ### Result
//   Total messages: 6 (Errors: 3, Warnings: 1)
//
//   [LOG] booted @ http://127.0.0.1:55487/:2
//   [WARNING] a warning @ http://127.0.0.1:55487/:3
//   [ERROR] Failed to load resource: the server responded with a status of 404 (Not Found) @ http://127.0.0.1:55487/missing:0
//   Error: uncaught boom
//       at http://127.0.0.1:55487/:7:26
//   ### Page
//   - Page URL: ...
//
// Two things in there are worth knowing before reading the code. An uncaught exception is **not**
// written as `[ERROR]`: it is the error's own text followed by its stack, indented, which is how a
// `pageerror` looks and is the one line here that most often names the bug. And everything after
// `### Page` is the server describing the page again, which every answer carries and which the
// model has already been shown.
//
// The other half of this file is the same idea `pure/diagnostics.ts` is built on: what a change
// *caused* is the difference between two readings, compared by kind and count and never by
// position. A console line carries `@ url:line`, and an edit above the throw moves the line
// without changing the error - so the location is kept for the reader and left out of the key.

export type ConsoleLevel = 'error' | 'warning' | 'log' | 'info' | 'debug' | 'pageerror';

export interface ConsoleEntry {
	readonly level: ConsoleLevel;
	/** The message, without the `@ url:line` that trails it. */
	readonly text: string;
	/** `url:line`, where the line said one. */
	readonly where?: string;
}

export interface ConsoleReading {
	readonly entries: readonly ConsoleEntry[];
	/** What the header counted, where there was one. The list may be shorter when a level was asked for. */
	readonly errors?: number;
	readonly warnings?: number;
}

const LEVEL_MARK = /^\[(LOG|WARNING|WARN|ERROR|INFO|DEBUG|TRACE)\]\s?(.*)$/;
const HEADER_COUNTS = /^Total messages:\s*\d+\s*\(Errors:\s*(\d+),\s*Warnings:\s*(\d+)\)/i;
const HEADING = /^###\s/;
const HEADER_LINES = /^(Total messages:|Returning \d+ messages?)/i;

function levelOf(mark: string): ConsoleLevel {
	switch (mark.toUpperCase()) {
		case 'ERROR': return 'error';
		case 'WARNING':
		case 'WARN': return 'warning';
		case 'INFO': return 'info';
		case 'DEBUG':
		case 'TRACE': return 'debug';
		default: return 'log';
	}
}

/**
 * `message @ http://host:port/path:12` → the message and where it was said.
 *
 * `found` is whether the line carried a location at all, which is what tells the last line of a
 * console message from the ones before it: the server appends the location to a message *after*
 * its text, newlines and all, so it sits on the last line and nowhere else. A location with no
 * address (` @ :0`, a message from nowhere) is found and worth nothing.
 */
function cutWhere(text: string): { text: string; where?: string; found: boolean } {
	const at = text.lastIndexOf(' @ ');
	if (at < 0) {
		return { text, found: false };
	}
	const where = text.slice(at + 3).trim();
	// A message can contain ` @ ` of its own; only a trailing location that looks like one is cut.
	if (/^(https?:\/\/\S+|<anonymous>|[\w./\\:-]+):\d+$/.test(where) || /^\S+:\d+$/.test(where)) {
		return { text: text.slice(0, at), where, found: true };
	}
	if (/^:(\d+|undefined)$/.test(where)) {
		return { text: text.slice(0, at), found: true };
	}
	return { text, found: false };
}

/**
 * The entries, in the order they were logged.
 *
 * Only the `### Result` section is read; a heading ends it. A line that opens with a level mark
 * starts a console message, which runs **until the line that carries its location**, whatever
 * the lines in between look like: a message is written with the newlines it was logged with, and
 * a React warning is three paragraphs with a blank line in the middle. Read line by line, that
 * second paragraph was an unindented line with no mark - a page error - and every React warning
 * became a warning and an uncaught error, which the check after a change then reported as an
 * error the change had not fixed. Outside a message, an indented line continues the entry before
 * it (a stack frame), and an unindented line with no mark is a page error, which is how the
 * server writes an uncaught exception.
 */
export function parseConsole(said: string): ConsoleReading {
	const entries: ConsoleEntry[] = [];
	let errors: number | undefined;
	let warnings: number | undefined;
	let inResult = false;
	let seenHeading = false;
	let current: { level: ConsoleLevel; lines: string[]; open: boolean; where?: string } | undefined;

	const close = () => {
		if (!current) {
			return;
		}
		const text = current.lines.join('\n').trim();
		if (text.length > 0 || current.where) {
			entries.push({ level: current.level, text, ...(current.where ? { where: current.where } : {}) });
		}
		current = undefined;
	};
	/** A line of an open message: its location, where it carries one, ends the message. */
	const take = (line: string): string => {
		const cut = cutWhere(line);
		if (cut.found && current) {
			current.open = false;
			if (cut.where) {
				current.where = cut.where;
			}
		}
		return cut.text.trimEnd();
	};
	const begin = (level: ConsoleLevel, first: string) => {
		close();
		current = { level, lines: [], open: level !== 'pageerror' };
		current.lines.push(level === 'pageerror' ? first.trimEnd() : take(first));
	};

	for (const raw of said.split('\n')) {
		const line = raw.replace(/\r$/, '');
		if (HEADING.test(line)) {
			close();
			seenHeading = true;
			inResult = /^###\s+Result/i.test(line);
			continue;
		}
		if (seenHeading && !inResult) {
			continue;
		}
		const marked = LEVEL_MARK.exec(line);
		if (marked) {
			begin(levelOf(marked[1]), marked[2]);
			continue;
		}
		if (current?.open) {
			current.lines.push(take(line));
			continue;
		}
		const counted = HEADER_COUNTS.exec(line);
		if (counted) {
			errors = Number(counted[1]);
			warnings = Number(counted[2]);
			continue;
		}
		if (HEADER_LINES.test(line)) {
			continue;
		}
		if (line.trim().length === 0) {
			close();
			continue;
		}
		if (/^\s/.test(line) && current) {
			current.lines.push(line.trimEnd());
			continue;
		}
		begin('pageerror', line);
	}
	close();
	return { entries, ...(errors !== undefined ? { errors } : {}), ...(warnings !== undefined ? { warnings } : {}) };
}

export function isErrorEntry(entry: ConsoleEntry): boolean {
	return entry.level === 'error' || entry.level === 'pageerror';
}

/**
 * The entries in `after` that were not in `before`.
 *
 * The console only grows between two reads of the same page, so what lies past `before` is what
 * is new. A navigation empties it: the server answers with the messages since the last
 * navigation, so a new page's first entries would sit *under* the old count and be dropped -
 * measured, a click that moved to a page logging three errors reported one. So `after` is read as
 * a growth only where it begins with `before`, entry for entry; anywhere else all of it is new.
 */
export function newSince(before: readonly ConsoleEntry[], after: readonly ConsoleEntry[]): ConsoleEntry[] {
	const grew = after.length >= before.length && before.every((one, at) => sameEntry(one, after[at]));
	return grew ? after.slice(before.length) : [...after];
}

function sameEntry(a: ConsoleEntry, b: ConsoleEntry): boolean {
	return a.level === b.level && a.text === b.text && a.where === b.where;
}

/** "2 errors and 1 warning", "1 error", "no errors" - one place for the plural. */
export function countConsole(entries: readonly ConsoleEntry[]): string {
	const errors = entries.filter(isErrorEntry).length;
	const warnings = entries.filter(one => one.level === 'warning').length;
	const parts: string[] = [];
	if (errors > 0) {
		parts.push(`${errors} ${errors === 1 ? 'error' : 'errors'}`);
	}
	if (warnings > 0) {
		parts.push(`${warnings} ${warnings === 1 ? 'warning' : 'warnings'}`);
	}
	if (parts.length === 0) {
		const others = entries.length;
		return others === 0 ? 'nothing' : `${others} ${others === 1 ? 'message' : 'messages'}, no errors`;
	}
	return parts.join(' and ');
}

/** The page's own summary line, where the answer carried one: `Console: 3 errors, 1 warnings`. */
export function pageSummary(said: string): { url?: string; title?: string; errors?: number; warnings?: number } {
	const url = /^- Page URL:\s*(\S+)/m.exec(said)?.[1];
	const title = /^- Page Title:\s*(.*)$/m.exec(said)?.[1]?.trim();
	const console = /^- Console:\s*(\d+)\s+errors?,\s*(\d+)\s+warnings?/m.exec(said);
	return {
		...(url ? { url } : {}),
		...(title ? { title } : {}),
		...(console ? { errors: Number(console[1]), warnings: Number(console[2]) } : {}),
	};
}
