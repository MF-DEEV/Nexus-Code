/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Which tools a background task is taught.
//
// The same catalogue as the panel's Agent mode, less what cannot help in a worktree, and the
// difference is decided here in one place so the prompt, the parser and the executor read one
// list. The rule is the panel's own: nothing that cannot help is taught, because a tool that is
// taught and then refuses has spent a step, and a small model with the refusal in its history
// reaches for it again.
//
// **No `get_problems`.** A language server checks only files that are open in a tab - written
// down in the TypeScript extension this fork ships, and measured before that was read, when a
// clean bill of health was given to a file with a type error in it. A worktree has no tabs, so the
// answer would be "no problems" about every file, which is the false clean bill the panel already
// paid for once. The protocol is built with `tellsAboutProblems` off for the same reason.
//
// **No browser.** The browser's tools open the app's dev server, and the dev server is the
// reader's: a task that started one in a worktree would take the port the reader's own is on, or
// open the reader's page and report on code it never changed. Port collisions are the one failure
// the issue names outright, so the browser is not taught here at all - not the house's seven, and
// not a server's tool that answers to one of their names.
//
// **`search_codebase` only where there is an index to search**, which is the panel's rule at
// `builtInTools()` and asks `searchable()` rather than `available`, because the reader who turned
// indexing off must not be taught the tool either. A server's tools arrive already agreed to -
// `always`, from the same workspace memory the panel reads - and are appended after the built-ins
// exactly as `agentToolsFromMcp` shaped them.

import { browserToolNames } from '../browserTools';
import { BuiltInToolName, namesOf, TOOLS, ToolSpec } from '../tools';

/** The built-ins a worktree cannot honour. */
export const NOT_TAUGHT_IN_BACKGROUND: readonly BuiltInToolName[] = ['get_problems'];

/** Every built-in a background task is taught, in the catalogue's order. */
export const BACKGROUND_TOOL_NAMES: readonly BuiltInToolName[] = TOOLS
	.map(one => one.name)
	.filter((one): one is BuiltInToolName => !(NOT_TAUGHT_IN_BACKGROUND as readonly string[]).includes(one));

/**
 * Every name a built-in or the browser answers to, lower-cased.
 *
 * `agentToolsFromMcp` already drops a server tool that takes a built-in's name, and takes the
 * browser's names only where the caller passes them as reserved - which the background does not,
 * having no browser to reserve them for. So they are reserved here instead: a server tool called
 * `browser_navigate`, or given `open_page` as its bare alias, is a browser whichever server it
 * came from, and the reason the house's browser is kept out of a worktree applies to it too.
 */
const RESERVED = new Set([...TOOLS.flatMap(namesOf), ...browserToolNames()].map(one => one.toLowerCase()));

/**
 * The tools a background task is taught: the built-ins a worktree can honour, then the server
 * tools the reader has already agreed to.
 */
export function backgroundTools(searchable: boolean, agreedMcp: readonly ToolSpec[]): readonly ToolSpec[] {
	const taught = new Set<string>(BACKGROUND_TOOL_NAMES);
	const builtIn = TOOLS.filter(one => taught.has(one.name) && (searchable || one.name !== 'search_codebase'));
	const elsewhere = agreedMcp.filter(spec => !namesOf(spec).some(name => RESERVED.has(name.toLowerCase())));
	return [...builtIn, ...elsewhere];
}
