/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Collecting what the editor already knows about the code in front of the reader.
//
// Two other extensions have already worked this out - one drew the function, one mapped the
// workspace - so this asks them rather than parsing anything again. Neither is required: a
// disabled extension, an unanalysed workspace or a file that is not TypeScript all end with the
// same thing they would have got anyway, which is the code.

import * as vscode from 'vscode';
import { getBlueprintApi } from './blueprintBridge';
import { getGraphApi } from './graphBridge';
import { assembleContext, ContextPart, describeCode, describeFunction, describeNeighbourhood } from './pure/context';
import { citationOf, describePassages, Hit, Passage, Rung } from './pure/index/retrieval';
import { namesToRead } from './pure/mentions';

/** How the structure is divided up when there is room for all of it. */
const FUNCTION_SHARE = 0.35;
const WORKSPACE_SHARE = 0.15;
/** Each file the question named. Named files are the subject, so they get the largest share. */
const MENTION_SHARE = 0.5;
/**
 * The share a workspace search may take.
 *
 * Enough for eight passages of a few dozen lines, and no more: the retrieved passages are the part
 * of the message most likely to be nearly-right rather than right, and SWE-bench found that giving a
 * model more retrieved context *lowered* its success rate even as recall went up.
 */
const SEARCH_SHARE = 0.3;

/**
 * Long enough for an answer that is already computed, short enough that nobody waits on it. The
 * graph analyses the whole workspace the first time it is asked; a chat message is not the moment
 * to block on that, so a slow answer is simply left out of this message and ready for the next.
 */
const GRAPH_PATIENCE_MS = 1500;

/**
 * A name that matches this many files is not a reference to one of them. Two is already generous -
 * `index.ts` in a real workspace is a hundred - and the reader gets told which were read either way.
 */
const MOST_MATCHES = 2;

/** Never; not even where a question names one. Reading it wastes the whole message. */
const NEVER = '{**/node_modules/**,**/.git/**,**/out/**,**/dist/**,**/.build/**}';

export interface GatheredContext {
	readonly text: string;
	/** What was attached, for showing the reader rather than leaving them to guess. */
	readonly included: readonly string[];
	/**
	 * What would not fit. Said out loud, because a file left out of an edit request is the whole
	 * difference between an edit that lands and one that quotes lines from nowhere.
	 */
	readonly dropped: readonly string[];
	readonly searched: number;
	/** Where a whole-workspace search landed, as `path:line`, for the trail and for the history. */
	readonly hits?: readonly string[];
	/** Which search answered: by meaning as well as words, by words alone, or not at all. */
	readonly rung?: Rung;
}

/**
 * The workspace search, as this module needs it.
 *
 * An interface rather than the class, so the gatherer goes on knowing nothing about how an index is
 * built, and so a test can hand it a fixed set of hits.
 */
export interface CodebaseSearch {
	search(query: string, limit: number): Promise<{ hits: readonly Hit[]; rung: Rung; literal: boolean }>;
}

/** One thing the editor is offering to hand over, named before it is handed over. */
export interface OfferedPart {
	/** Steady across cursor moves, so a part the reader dropped stays dropped. */
	readonly id: 'selection' | 'function' | 'workspace' | 'file';
	readonly label: string;
	readonly detail: string;
}

function withinTime<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
	return Promise.race([
		work.catch(() => undefined),
		new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), ms)),
	]);
}

/** The function the cursor is in, described as steps rather than as characters. */
async function functionPart(editor: vscode.TextEditor, budget: number): Promise<ContextPart | undefined> {
	const api = await getBlueprintApi();
	if (typeof api === 'string') {
		return undefined;
	}
	const blueprints = await withinTime(api.read(editor.document.uri.toString()), GRAPH_PATIENCE_MS);
	if (!blueprints?.length) {
		return undefined;
	}
	const line = editor.selection.active.line + 1;
	const containing = blueprints
		.filter(blueprint => blueprint.startLine <= line && line <= blueprint.endLine)
		.sort((a, b) => (a.endLine - a.startLine) - (b.endLine - b.startLine))[0];
	if (!containing) {
		return undefined;
	}
	return { title: `${containing.name}()`, body: describeFunction(containing, budget) };
}

/** Who this file reaches, and who reaches it. */
async function workspacePart(editor: vscode.TextEditor, budget: number): Promise<ContextPart | undefined> {
	const api = await getGraphApi();
	if (typeof api === 'string') {
		return undefined;
	}
	const graph = await withinTime(api.getGraph(), GRAPH_PATIENCE_MS);
	if (!graph) {
		return undefined;
	}

	const relative = vscode.workspace.asRelativePath(editor.document.uri, false).replace(/\\/g, '/');
	const self = graph.nodes.find(node => node.id === relative || node.id.endsWith(`/${relative}`) || relative.endsWith(node.id));
	if (!self) {
		return undefined;
	}

	const imports = graph.edges.filter(edge => edge.source === self.id).map(edge => edge.target);
	const importedBy = graph.edges.filter(edge => edge.target === self.id).map(edge => edge.source);
	return {
		title: 'workspace',
		body: describeNeighbourhood({ file: self.id, imports, importedBy }, budget),
	};
}

/**
 * The files the question named, read from the workspace rather than from whatever is open. This is
 * what makes "in src/checkout.ts, do X" work with nothing open at all: naming a file is the
 * plainest way to say which one you mean, and it was being ignored.
 *
 * A name that matches nothing contributes nothing, which is the same failure everything else here
 * has. What was read is named on the message afterwards, as always.
 */
async function mentionedParts(question: string, picked: readonly string[], budget: number): Promise<{ parts: ContextPart[]; searched: number }> {
	const names = namesToRead(question, picked);
	if (names.length === 0 || !vscode.workspace.workspaceFolders?.length) {
		return { parts: [], searched: 0 };
	}

	const parts: ContextPart[] = [];
	const seen = new Set<string>();
	for (const name of names) {
		const pattern = name.includes('/') ? `**/${name}` : `**/${name}`;
		const found = await withinTime(
			Promise.resolve(vscode.workspace.findFiles(pattern, NEVER, MOST_MATCHES + 1)),
			GRAPH_PATIENCE_MS) ?? [];
		if (found.length === 0 || found.length > MOST_MATCHES) {
			continue;
		}
		for (const uri of found) {
			const relative = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/');
			if (seen.has(relative)) {
				continue;
			}
			seen.add(relative);
			try {
				const document = await vscode.workspace.openTextDocument(uri);
				parts.push({
					title: relative,
					body: describeCode(relative, document.languageId, document.getText(), budget),
				});
			} catch {
				// Unreadable, binary, or gone since the search. Nothing to say about it.
			}
		}
	}
	return { parts, searched: names.length };
}

/**
 * Files to offer while somebody is typing `@`. The same exclusions the gatherer uses, because a
 * name that could never be read is not worth offering, and the shortest path first: the one nearest
 * the root of the workspace is the one people mean when several files share a name.
 */
/**
 * What a whole-workspace search found, read back off disk rather than out of the index.
 *
 * The index keeps coordinates and never content, so this is where a passage becomes text again -
 * from the file as it is now, not as it was when it was indexed. A snippet can therefore never
 * disagree with the file the reader is looking at, and the `path:line` beside it is a real citation
 * rather than a claim about a stale copy.
 *
 * Pre-trimmed to its share rather than handed over whole: the assembler drops a part *entirely*
 * when it will not fit, so one oversized block would vanish and the only trace would be the word
 * "codebase" in the list of what did not fit.
 */
async function searchPart(question: string, budget: number, search: CodebaseSearch): Promise<{ part?: ContextPart; hits: string[]; rung: Rung }> {
	const most = vscode.workspace.getConfiguration('nexusAi').get<number>('index.hits', 8);
	const found = await search.search(question, most);
	if (found.hits.length === 0) {
		return { hits: [], rung: found.rung };
	}

	const passages: Passage[] = [];
	for (const hit of found.hits) {
		const uri = await resolveHit(hit.path);
		if (!uri) {
			continue;
		}
		try {
			const document = await vscode.workspace.openTextDocument(uri);
			const last = Math.max(0, Math.min(hit.endLine, document.lineCount) - 1);
			const range = new vscode.Range(Math.max(0, hit.startLine - 1), 0, last, document.lineAt(last).text.length);
			passages.push({ hit, text: document.getText(range) });
		} catch {
			// Deleted, unreadable, or binary since it was indexed. A hit nobody can read is not one.
		}
	}

	const body = describePassages(passages, budget, found.literal);
	return {
		part: body ? { title: 'codebase', body } : undefined,
		hits: passages.map(one => citationOf(one.hit)),
		rung: found.rung,
	};
}

async function resolveHit(path: string): Promise<vscode.Uri | undefined> {
	const found = await withinTime(Promise.resolve(vscode.workspace.findFiles(path, undefined, 1)), GRAPH_PATIENCE_MS);
	return found?.[0];
}

export async function findMentionable(query: string, most = 12): Promise<{ path: string; name: string }[]> {
	if (!vscode.workspace.workspaceFolders?.length) {
		return [];
	}
	const cleaned = query.trim().replace(/^@/, '');
	const glob = cleaned ? `**/*${cleaned}*` : '**/*.*';
	const found = await withinTime(
		Promise.resolve(vscode.workspace.findFiles(glob, NEVER, most * 4)),
		GRAPH_PATIENCE_MS) ?? [];

	return found
		.map(uri => vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/'))
		.map(path => ({ path, name: path.split('/').pop() ?? path }))
		.sort((a, b) => startsFirst(a.name, b.name, cleaned) || a.path.length - b.path.length || a.path.localeCompare(b.path))
		.slice(0, most);
}

/** A name that begins with what was typed is what was meant, ahead of one that merely contains it. */
function startsFirst(left: string, right: string, query: string): number {
	if (!query) {
		return 0;
	}
	const lower = query.toLowerCase();
	const a = left.toLowerCase().startsWith(lower) ? 0 : 1;
	const b = right.toLowerCase().startsWith(lower) ? 0 : 1;
	return a - b;
}

/**
 * What the editor would hand over if a message were sent right now. Cheap enough to run on every
 * cursor move: it asks the same two extensions, but only for the names of things, so the panel can
 * show what is on offer before anything is sent instead of reporting it afterwards.
 */
export async function previewContext(): Promise<OfferedPart[]> {
	const editor = vscode.window.activeTextEditor;
	if (!editor) {
		return [];
	}
	const fileName = vscode.workspace.asRelativePath(editor.document.uri, false);
	// A file opened without a folder around it has no relative name, so asRelativePath hands back
	// the whole path - which on a chip in a 282px panel is a row of temp directories and no name.
	const shortName = fileName.length > 40 ? fileName.split(/[\\/]/).pop() ?? fileName : fileName;
	const parts: OfferedPart[] = [];

	if (!editor.selection.isEmpty) {
		const lines = editor.selection.end.line - editor.selection.start.line + 1;
		parts.push({ id: 'selection', label: 'selection', detail: `${lines} selected line${lines === 1 ? '' : 's'} of ${fileName}` });
	}

	const fn = await functionName(editor);
	if (fn) {
		parts.push({ id: 'function', label: `${fn}()`, detail: 'the steps of the function the cursor is in' });
	}
	parts.push({ id: 'workspace', label: 'workspace', detail: 'which files this one reaches, and which reach it' });
	if (editor.selection.isEmpty) {
		parts.push({ id: 'file', label: shortName, detail: `the source of ${fileName}` });
	}
	return parts;
}

/** The name of the function the cursor is in, or nothing where the drawing is not available. */
async function functionName(editor: vscode.TextEditor): Promise<string | undefined> {
	const api = await getBlueprintApi();
	if (typeof api === 'string') {
		return undefined;
	}
	const blueprints = await withinTime(api.read(editor.document.uri.toString()), GRAPH_PATIENCE_MS);
	const line = editor.selection.active.line + 1;
	return blueprints
		?.filter(blueprint => blueprint.startLine <= line && line <= blueprint.endLine)
		.sort((a, b) => (a.endLine - a.startLine) - (b.endLine - b.startLine))[0]?.name;
}

/**
 * Everything worth telling the assistant about what is on screen, in the order it is worth having:
 * the shape of the function first, then where the file sits, then the source itself. The source is
 * last because it is the part the model can least afford and most easily half-reads.
 *
 * `wanted` is the set of parts the reader left attached. A part they dropped is not gathered at
 * all, rather than gathered and discarded, so dropping the file is also what makes the message fast.
 */
export async function gatherContext(budget: number, wanted?: readonly string[], question?: string, picked?: readonly string[], search?: CodebaseSearch, terminal?: string, searchFor?: string): Promise<GatheredContext | undefined> {
	const editor = vscode.window.activeTextEditor;
	const asked = (id: string) => !wanted || wanted.includes(id);

	// First, because it is the file the question is about. It is not one of the chips: a chip is
	// something the editor offered, and this is something the reader wrote. Nothing to opt into.
	const mentioned = question || picked?.length
		? await mentionedParts(question ?? '', picked ?? [], Math.floor(budget * MENTION_SHARE))
		: { parts: [], searched: 0 };
	const named = mentioned.parts;

	// What a terminal has been doing, where the reader asked for it - `@terminal` in the composer,
	// or one of the two commands that ask about a command that failed. Built by the caller and
	// merely placed here, so this module goes on knowing nothing about shell integration.
	const terminalPart: ContextPart | undefined = terminal ? { title: 'terminal', body: terminal } : undefined;

	// Only where the reader put @codebase in the message. Nothing here searches the workspace on its
	// own: reading the file somebody has open is one thing, and reading every file they have is
	// another, and the second is theirs to ask for.
	// `searchFor` is what the reader typed after a command's name. The question itself is then a page
	// of the command's own prompt, which would swamp a search with the words of the instructions
	// rather than the words of the thing being asked about.
	const query = searchFor ?? question;
	const found = search && query
		? await searchPart(query, Math.floor(budget * SEARCH_SHARE), search)
		: undefined;

	// Nothing open, nothing named and nothing found: there is no context, which is different from
	// an empty one.
	if (!editor) {
		const alone = [...named, ...(terminalPart ? [terminalPart] : []), ...(found?.part ? [found.part] : [])];
		if (alone.length === 0) {
			return undefined;
		}
		const only = assembleContext(alone, budget);
		return only.text === '' ? undefined : {
			text: `Context:\n${only.text}`, included: only.included, dropped: only.dropped,
			searched: mentioned.searched, hits: found?.hits, rung: found?.rung,
		};
	}

	const selection = editor.selection;
	const usingSelection = !selection.isEmpty && asked('selection');
	const fileName = vscode.workspace.asRelativePath(editor.document.uri, false);
	// What this part is called on the message afterwards. A file opened with no folder around it
	// has no relative name, and a line of temp directories tells the reader nothing.
	const shortName = fileName.length > 40 ? fileName.split(/[\\/]/).pop() ?? fileName : fileName;

	const parts: ContextPart[] = [...named];
	// Above the search and above everything the editor offered. Somebody who asked for the terminal
	// is asking *about* the terminal - it is the subject of the question, not background for it -
	// and a stack trace pushed out by the file that happens to be open answers nothing.
	if (terminalPart) {
		parts.push(terminalPart);
	}
	// After the files the question named and before everything the editor offered: a passage the
	// reader went looking for outranks the file that happens to be open behind the panel.
	if (found?.part) {
		parts.push(found.part);
	}
	// A selection is a deliberate act: the reader is pointing at something, so it goes first and
	// the structure around it only fills whatever room is left.
	if (usingSelection) {
		parts.push({
			title: 'selection',
			body: describeCode(`selection from ${fileName}`, editor.document.languageId, editor.document.getText(selection), Math.floor(budget * 0.5)),
		});
	}

	const structural = await Promise.all([
		asked('function') ? functionPart(editor, Math.floor(budget * FUNCTION_SHARE)) : undefined,
		asked('workspace') ? workspacePart(editor, Math.floor(budget * WORKSPACE_SHARE)) : undefined,
	]);
	for (const part of structural) {
		if (part) {
			parts.push(part);
		}
	}

	if (!usingSelection && asked('file')) {
		parts.push({
			title: shortName,
			body: describeCode(fileName, editor.document.languageId, editor.document.getText(), budget),
		});
	}

	const assembled = assembleContext(parts, budget);
	if (assembled.text === '') {
		return undefined;
	}
	return {
		text: `Context:\n${assembled.text}`, included: assembled.included, dropped: assembled.dropped,
		searched: mentioned.searched, hits: found?.hits, rung: found?.rung,
	};
}
