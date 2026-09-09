/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What a task's things are called.
//
// A task has a branch, a folder, a terminal, a run of commits and a marker in git's own admin
// directory, and every one of those names comes from the same two pieces: a slug of the title and
// a short random id. One function per name, so the branch and the folder cannot disagree about
// which task they belong to, and the id so that two tasks called "fix the tests" do not fight
// over one folder.
//
// The slug has to be a name on every filesystem this runs on, which is a shorter list of rules
// than it sounds: lower-case letters, digits and hyphens, nothing else. That leaves out every
// character Windows reserves and every trailing dot or space it strips; what it does not leave
// out is `con`, `nul` and their kind, which Windows refuses as a file name whatever comes after
// them, so those get a word appended.
//
// This module imports `path` and `crypto`, which the rest of `pure/` does not: it names folders,
// and a folder is joined the way the platform joins them. Nothing here reads the disk.

import { createHash } from 'crypto';
import * as path from 'path';

/** Longer than this and the folder name stops being readable in a tab title. */
const MOST_SLUG = 32;

/** Where a title is cut for a terminal tab. */
const MOST_TERMINAL_TITLE = 30;

/** Names Windows refuses as a file, in any case, with or without an extension. */
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/;

/**
 * The title as a name: lower-case, letters and digits, hyphens between words, at most 32 characters
 * cut at a word, `task` when nothing is left. Accented letters lose their accents where the letter
 * decomposes; the rest are dropped with the punctuation.
 */
export function slugOf(title: string): string {
	let slug = title
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/g, '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');
	if (slug.length > MOST_SLUG) {
		const head = slug.slice(0, MOST_SLUG);
		if (slug[MOST_SLUG] === '-') {
			slug = head;
		} else {
			const dash = head.lastIndexOf('-');
			slug = dash > 0 ? head.slice(0, dash) : head;
		}
		slug = slug.replace(/-+$/g, '');
	}
	if (slug.length === 0) {
		return 'task';
	}
	return RESERVED.test(slug) ? `${slug}-task` : slug;
}

const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';

/** Six characters of base36: enough that two tasks in one repository do not collide by accident. */
export function shortId(random: () => number = Math.random): string {
	let out = '';
	for (let i = 0; i < 6; i++) {
		const at = Math.min(ALPHABET.length - 1, Math.max(0, Math.floor(random() * ALPHABET.length)));
		out += ALPHABET[at];
	}
	return out;
}

/** `nexus/<slug>-<id>`. */
export function branchNameFor(slug: string, id: string): string {
	return `nexus/${slug}-${id}`;
}

/** `nexus-<slug>-<id>`: the folder's own name, and git's admin entry for it. */
export function worktreeNameFor(slug: string, id: string): string {
	return `nexus-${slug}-${id}`;
}

/**
 * Beside the repository, in `<repo>.worktrees/`, which is where VS Code's own worktree menu puts
 * them and looks for them. Never inside the workspace: a folder in there is a folder the index
 * walks, the graph analyses and the reader's own build finds.
 */
export function worktreeFolderFor(repoRoot: string, slug: string, id: string): string {
	return path.join(path.dirname(repoRoot), `${path.basename(repoRoot)}.worktrees`, worktreeNameFor(slug, id));
}

/**
 * Where the worktree goes when the folder beside the repository cannot be written: under the
 * extension's own storage, in a folder named by a hash of the repository's real path so two
 * repositories with the same name do not share one. Around a hundred characters before the
 * repository's own depth, which is why every git call carries `core.longpaths`.
 */
export function fallbackWorktreeFolderFor(globalStorageFsPath: string, repoRoot: string, slug: string, id: string): string {
	const key = createHash('sha1').update(repoRoot).digest('hex').slice(0, 8);
	return path.join(globalStorageFsPath, 'worktrees', key, worktreeNameFor(slug, id));
}

/** `Nexus Task · <title>`, the title cut to fit a terminal tab. */
export function terminalNameFor(title: string): string {
	const cut = title.length <= MOST_TERMINAL_TITLE ? title : `${title.slice(0, MOST_TERMINAL_TITLE - 1).trimEnd()}…`;
	return `Nexus Task · ${cut}`;
}

/** The snapshot commit's message. */
export const BASE_MESSAGE = 'nexus: base — your files as they were when the task started';

/** The commit made after turn `n`, saying how the turn ended where it did not end on its own. */
export function turnMessageFor(n: number, title: string, ending?: 'stopped' | 'interrupted'): string {
	return `nexus: turn ${n} — ${title}${ending ? ` (${ending})` : ''}`;
}

/** The provenance file in the worktree's admin directory: a worktree without it is not ours. */
export const MARKER_FILE = 'nexus-task.json';

/** The marker's format; a marker with another number is not read. */
export const MARKER_FORMAT = 1;

export interface Marker {
	readonly taskId: string;
	readonly createdAt: number;
	/** The main checkout the task was started from, as an fsPath. */
	readonly repoRoot: string;
}

/** The marker as it is written, format first. */
export function markerText(marker: Marker): string {
	return `${JSON.stringify({ format: MARKER_FORMAT, taskId: marker.taskId, createdAt: marker.createdAt, repoRoot: marker.repoRoot }, null, 2)}\n`;
}

/** The marker read back, or nothing where the text is not one: not JSON, another format, a field missing. */
export function parseMarker(text: string): Marker | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (typeof parsed !== 'object' || parsed === null) {
		return undefined;
	}
	const candidate = parsed as { format?: unknown; taskId?: unknown; createdAt?: unknown; repoRoot?: unknown };
	if (candidate.format !== MARKER_FORMAT
		|| typeof candidate.taskId !== 'string' || candidate.taskId.length === 0
		|| typeof candidate.createdAt !== 'number' || !Number.isFinite(candidate.createdAt)
		|| typeof candidate.repoRoot !== 'string' || candidate.repoRoot.length === 0) {
		return undefined;
	}
	return { taskId: candidate.taskId, createdAt: candidate.createdAt, repoRoot: candidate.repoRoot };
}

/** The turn id an Apply is recorded under in the task's conversation, so its checkpoint has a stable name. */
export function applyTurnId(taskId: string, n: number): string {
	return `apply-${taskId}-${n}`;
}
