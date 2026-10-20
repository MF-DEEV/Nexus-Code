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
import { assembleContext, ContextPart, describeCode, describeFolder, describeFunction, describeNeighbourhood, ReadFile } from './pure/context';
import { citationOf, describePassages, Hit, Passage, Rung } from './pure/index/retrieval';
import { namesToRead, normalName } from './pure/mentions';
import { baseName, chooseFolderFiles, coversName, foldersMatching, linesOfSelection, Pinned, pinnedLabel } from './pure/picked';
import { Declared, FoundSymbol, nearestSymbol, rankSymbols, WORTH_PINNING } from './pure/symbols';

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
 * The least room worth sending the open file into. Below it the file is left to the assembler,
 * which drops it and says so on the trail, rather than sent as its copyright header.
 */
const LEAST_FILE_ROOM = 2000;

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

/**
 * How many of a folder's files are worth naming. A folder is context for a question, not the
 * subject of one - the subject is what `@codebase` and the agent's own search are for.
 */
const MOST_FOLDER_FILES = 12;

/**
 * How long a file's outline may take before a declaration somebody chose is reported unread. Longer
 * than the graph's patience: the reader pointed at this one thing, and a language server that has
 * only just started - a retry after a reload - takes seconds to answer its first outline.
 */
const SYMBOL_PATIENCE_MS = 5000;

/** Bigger than this and a folder's file is named rather than read. A bundle is not source. */
const MOST_FOLDER_FILE_BYTES = 65536;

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
	/** Where the documentation search landed, as `package/path:line`, apart from the workspace's. */
	readonly docHits?: readonly string[];
	/** The addresses a web search handed over, where `@web` was asked and what it found was sent. */
	readonly webSources?: readonly string[];
	/**
	 * What the reader pointed at and could not be read at all - gone since the pill was made, or
	 * binary, or a range that no longer exists. Apart from `dropped` because "did not fit" is a
	 * different thing to say and one of them would be a lie. A pill somebody placed on purpose that
	 * contributes nothing has to say so; a name merely scraped out of a sentence does not.
	 */
	readonly unread: readonly string[];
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

/**
 * The documentation search, as this module needs it: a search whose hits are not in the workspace,
 * so each is found again through the index it came from rather than by a workspace search.
 */
export interface DocsSearch extends CodebaseSearch {
	resolve(path: string): Promise<vscode.Uri | undefined>;
}

/**
 * What the caller read for the scopes that are not a search and not a file, each already fitted to
 * its share. A record rather than one more position, because this function has eight of those.
 */
export interface MoreContext {
	/** `@problems`: the report of what the editor is showing as wrong. */
	readonly problems?: string;
	/** `@docs`: the documentation of the installed dependencies, searched with the question. */
	readonly docs?: DocsSearch;
	/** `@git`: what has changed since the last commit, as a diff fitted to its share. */
	readonly git?: string;
	/** `@web`: what a search through the connected engine found, and the addresses it came from. */
	readonly web?: { readonly text: string; readonly sources: readonly string[] };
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

	const self = api.nodeIdOf(editor.document.uri);
	if (self === undefined) {
		return undefined;
	}

	const imports = graph.edges.filter(edge => edge.source === self).map(edge => edge.target);
	const importedBy = graph.edges.filter(edge => edge.target === self).map(edge => edge.source);
	return {
		title: 'workspace',
		body: describeNeighbourhood({ file: self, imports, importedBy }, budget),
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
async function mentionedParts(question: string, picked: readonly string[], pinned: readonly Pinned[], budget: number, opened?: string): Promise<{ parts: ContextPart[]; searched: number; unread: string[] }> {
	// A name the *sentence* used that something pinned already covers is dropped, or a question
	// reading `cart.ts:12-48` - which is what a pinned range's own pill puts there - would have
	// `cart.ts` scraped back out of it and the whole file read beside the range.
	//
	// Only the sentence. A path the reader picked off the `@` list is left alone: pinning forty lines
	// and then picking the file is two deliberate acts, and dropping the second was silent at both
	// ends - the name never reached `parts`, so it was in neither `included` nor `dropped`, while the
	// pill went on sitting in the box claiming the file had gone.
	const chosen = new Set((picked ?? []).map(normalName));
	const names = namesToRead(question, picked).filter(one => chosen.has(one) || !coversName(pinned, one));
	const parts: ContextPart[] = [];
	const unread: string[] = [];
	// Divided between the things pointed at, with the names keeping one share between them - which is
	// what they always had. Handing every part the whole share is survivable for a file a sentence
	// named and not for ten things somebody pointed at one after another; dividing it by the names as
	// well would have quietly narrowed a path that has nothing to do with this feature.
	const share = Math.max(1, Math.floor(budget / Math.max(1, pinned.length + (names.length ? 1 : 0))));

	// First, because they are the most deliberate thing in the message: somebody pointed at these.
	for (const one of pinned) {
		const part = one.folder ? await folderPart(one, share) : one.symbol ? await symbolPart(one, one.symbol, share) : await pinnedPart(one, share);
		if (part) {
			parts.push(part);
		} else {
			unread.push(pinnedLabel(one));
		}
	}

	if (names.length === 0 || !vscode.workspace.workspaceFolders?.length) {
		return { parts, searched: 0, unread };
	}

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
			// The file that is open, which the editor is sending whole and fitted to all the room
			// left. Read here as well it went twice, and kept here instead it went cut to the share
			// of a name - the first 11915 characters of a 49865-character file - which is the
			// failure this budget exists to end. Compared by URI: two roots can share a path.
			if (seen.has(relative) || uri.toString() === opened) {
				continue;
			}
			seen.add(relative);
			try {
				const document = await vscode.workspace.openTextDocument(uri);
				parts.push({
					title: relative,
					body: describeCode(relative, document.languageId, document.getText(), share),
				});
			} catch {
				// Unreadable, binary, or gone since the search. Nothing to say about it.
			}
		}
	}
	return { parts, searched: names.length, unread };
}

/**
 * One thing the reader pointed at, read by opening it.
 *
 * `Uri.parse` and not `findFiles`: a name in a sentence has to be searched for, and a resource
 * somebody right-clicked does not. That is the whole difference, and it is what makes this work
 * for a file in `dist`, a file with a namesake in another root of the workspace, an untitled
 * buffer and a file over a remote - all four of which the search gives up on.
 *
 * Nothing is remembered from when the pill was made. The lines are taken from the file as it is
 * now and the part is titled with the range that was actually read, because a range the reader
 * pinned yesterday may point at the middle of a different function today, and a snippet that
 * disagrees with the file on screen is worse than no snippet - the same rule the codebase index
 * follows. Where it cannot be read at all the caller says so out loud.
 */
async function pinnedPart(one: Pinned, budget: number): Promise<ContextPart | undefined> {
	let document: vscode.TextDocument;
	try {
		document = await vscode.workspace.openTextDocument(vscode.Uri.parse(one.uri));
	} catch {
		// Gone since the pill was made, or binary, or a scheme nothing can open.
		return undefined;
	}
	if (one.start === undefined) {
		return { title: one.path, body: describeCode(one.path, document.languageId, document.getText(), budget) };
	}
	// Clamped, and guarded against a number that is not one: a range is carried through a webview
	// draft and back, and `lineAt` of a NaN throws where nothing catches it.
	const asked = Number.isInteger(one.start) ? one.start : 1;
	const upto = Number.isInteger(one.end) ? one.end as number : asked;
	const start = Math.min(Math.max(1, asked), document.lineCount);
	const end = Math.min(Math.max(start, upto), document.lineCount);
	const text = document.getText(new vscode.Range(start - 1, 0, end - 1, document.lineAt(end - 1).text.length));
	if (text.trim() === '') {
		return undefined;
	}
	const label = pinnedLabel({ ...one, start, end });
	return { title: label, body: describeCode(label, document.languageId, text, budget) };
}

/**
 * A declaration named with `@`, read from the file as it is now.
 *
 * Found again by its name in the file's own outline rather than by the lines it had when it was
 * chosen: the file may have changed since, and a question about `checkout` answered from whatever
 * moved into its old lines is worse than no answer. The outline's range is the whole declaration -
 * body, decorators and all - where a workspace search's location may be the name alone. A name that
 * is no longer in the file is `undefined`, which the caller says out loud; nothing is read in its
 * place.
 */
async function symbolPart(one: Pinned, symbol: string, budget: number): Promise<ContextPart | undefined> {
	let document: vscode.TextDocument;
	try {
		document = await vscode.workspace.openTextDocument(vscode.Uri.parse(one.uri));
	} catch {
		return undefined;
	}
	const outline = await outlineOf(document.uri, SYMBOL_PATIENCE_MS);
	const found = nearestSymbol(declaredIn(outline), symbol, one.container, one.line ?? 1);
	if (!found) {
		return undefined;
	}
	const start = Math.min(Math.max(1, found.start), document.lineCount);
	const end = Math.min(Math.max(start, found.end), document.lineCount);
	const text = document.getText(new vscode.Range(start - 1, 0, end - 1, document.lineAt(end - 1).text.length));
	if (text.trim() === '') {
		return undefined;
	}
	// Titled with where it was actually read, so the model can cite it as it cites any other lines.
	const label = `${pinnedLabel(one)}:${start === end ? start : `${start}-${end}`}`;
	return { title: label, body: describeCode(label, document.languageId, text, budget) };
}

/**
 * One row of a file's outline as the command hands it back: a server answers with a tree of
 * `DocumentSymbol`s or, older ones, a flat list of `SymbolInformation`s, and the command passes on
 * whichever it got - so every field either one has is optional here and both are read.
 */
export type OutlineRow = { readonly name: string; readonly kind?: vscode.SymbolKind; readonly range?: vscode.Range; readonly location?: vscode.Location; readonly containerName?: string; readonly children?: readonly OutlineRow[] };

/**
 * A file's outline from its language server, or nothing where the server has not answered in time.
 * Nothing is not an error to anybody who asks: a file with no server, and a server still starting,
 * both leave the caller with the code it would have had anyway.
 */
export async function outlineOf(uri: vscode.Uri, patienceMs: number): Promise<readonly OutlineRow[]> {
	const outline = await withinTime(
		Promise.resolve(vscode.commands.executeCommand<readonly OutlineRow[] | undefined>('vscode.executeDocumentSymbolProvider', uri)),
		patienceMs);
	return outline ?? [];
}

/** Every declaration in a file's outline, flattened, with what each is declared inside. */
function declaredIn(outline: readonly OutlineRow[], container?: string): Declared[] {
	const declared: Declared[] = [];
	for (const one of outline) {
		const range = one.range ?? one.location?.range;
		if (!range) {
			continue;
		}
		const inside = one.containerName || container;
		declared.push({ name: one.name, ...(inside ? { container: inside } : {}), start: range.start.line + 1, end: range.end.line + 1 });
		if (one.children?.length) {
			declared.push(...declaredIn(one.children, one.name));
		}
	}
	return declared;
}

/** A folder, as one part: what is in it, and as many of those files as the share pays for. */
async function folderPart(one: Pinned, budget: number): Promise<ContextPart | undefined> {
	const base = vscode.Uri.parse(one.uri);
	const found = await withinTime(
		Promise.resolve(vscode.workspace.findFiles(new vscode.RelativePattern(base, '**/*'), NEVER, MOST_FOLDER_FILES * 8)),
		GRAPH_PATIENCE_MS) ?? [];
	const where = new Map<string, vscode.Uri>();
	for (const uri of found) {
		where.set(vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/'), uri);
	}
	// Everything the folder holds that is worth reading at all, before the cap - so the listing can
	// say how big the folder really is rather than how much of it fitted.
	const worth = chooseFolderFiles([...where.keys()], Number.MAX_SAFE_INTEGER);
	const chosen = worth.slice(0, MOST_FOLDER_FILES);
	if (chosen.length === 0) {
		return undefined;
	}
	// Sized before being read, so a folder holding one minified bundle is not decoded whole in order
	// to be thrown away by the truncation two lines later.
	const read: ReadFile[] = [];
	for (const path of chosen) {
		const uri = where.get(path);
		if (!uri) {
			continue;
		}
		try {
			if ((await vscode.workspace.fs.stat(uri)).size > MOST_FOLDER_FILE_BYTES) {
				continue;
			}
			const document = await vscode.workspace.openTextDocument(uri);
			read.push({ path, language: document.languageId, text: document.getText() });
		} catch {
			// Named in the listing either way, which is what the listing is for.
		}
	}
	const label = pinnedLabel(one);
	return { title: label, body: describeFolder(label, chosen, read, budget, worth.length) };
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
async function searchPart(question: string, budget: number, search: CodebaseSearch, from: PassageSource = WORKSPACE_PASSAGES): Promise<{ part?: ContextPart; hits: string[]; rung: Rung }> {
	const most = vscode.workspace.getConfiguration('nexusAi').get<number>('index.hits', 8);
	const found = await search.search(question, most);
	if (found.hits.length === 0) {
		return { hits: [], rung: found.rung };
	}

	const passages: Passage[] = [];
	for (const hit of found.hits) {
		const uri = await from.resolve(hit.path);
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

	const body = describePassages(passages, budget, found.literal, from.heading);
	return {
		part: body ? { title: from.title, body } : undefined,
		hits: passages.map(one => citationOf(one.hit)),
		rung: found.rung,
	};
}

/** Where a search's passages are found again, what the part is titled, and what it says it is. */
interface PassageSource {
	readonly title: string;
	readonly resolve: (path: string) => Promise<vscode.Uri | undefined>;
	readonly heading?: string;
}

const WORKSPACE_PASSAGES: PassageSource = { title: 'codebase', resolve: resolveHit };

/**
 * What the documentation passages say they are. Told apart from the workspace's, because a model
 * handed both has to know which is the project's code and which is a library's promise about itself.
 */
const DOCS_HEADING = 'Passages from the documentation of the packages this project has installed - their READMEs and type declarations, as the installed versions have them - most relevant first. Cite anything you use as package/path:line.';

async function resolveHit(path: string): Promise<vscode.Uri | undefined> {
	const found = await withinTime(Promise.resolve(vscode.workspace.findFiles(path, undefined, 1)), GRAPH_PATIENCE_MS);
	return found?.[0];
}

export async function findMentionable(query: string, most = 12): Promise<{ path: string; name: string }[]> {
	if (!vscode.workspace.workspaceFolders?.length) {
		return [];
	}
	const cleaned = query.trim().replace(/^@/, '');
	const glob = cleaned ? `**/*${caseless(cleaned)}*` : '**/*.*';
	const found = await withinTime(
		Promise.resolve(vscode.workspace.findFiles(glob, NEVER, most * 4)),
		GRAPH_PATIENCE_MS) ?? [];

	return found
		.map(uri => vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/'))
		.map(path => ({ path, name: path.split('/').pop() ?? path }))
		.sort((a, b) => startsFirst(a.name, b.name, cleaned) || a.path.length - b.path.length || a.path.localeCompare(b.path))
		.slice(0, most);
}

/** A folder offered while somebody is typing `@`, with the resource it is read from if chosen. */
export interface MentionableFolder {
	readonly folder: true;
	readonly path: string;
	readonly name: string;
	readonly uri: string;
}

/**
 * Folders to offer while somebody is typing `@`, so a folder can be named the way a file is.
 *
 * Found as the parents of files, because that is all a workspace search answers with. Each carries
 * its resource, so choosing one puts exactly the pill Add to Chat puts there and it is read by the
 * same code: resolved by opening rather than by searching, which a name shared by two roots of the
 * workspace would defeat. None for an empty query - with nothing typed, every folder matches.
 */
export async function findFolders(query: string, most = 3): Promise<MentionableFolder[]> {
	const cleaned = query.trim().replace(/^@/, '').replace(/[\\/]+$/, '');
	if (!cleaned || !vscode.workspace.workspaceFolders?.length) {
		return [];
	}
	const found = await withinTime(
		Promise.resolve(vscode.workspace.findFiles(`**/*${caseless(cleaned)}*/**`, NEVER, MOST_FOLDER_FILES * 16)),
		GRAPH_PATIENCE_MS) ?? [];
	// Where each relative path lives, so a folder found under one root is opened under that root.
	const roots = new Map<string, vscode.Uri>();
	const paths: string[] = [];
	for (const uri of found) {
		const root = vscode.workspace.getWorkspaceFolder(uri);
		if (!root) {
			continue;
		}
		const path = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/');
		paths.push(path);
		roots.set(path, root.uri);
	}
	const folders: MentionableFolder[] = [];
	for (const folder of foldersMatching(paths, cleaned, most)) {
		const under = paths.find(path => path.startsWith(`${folder}/`));
		const root = under ? roots.get(under) : undefined;
		if (root) {
			folders.push({ folder: true, path: folder, name: baseName(folder), uri: vscode.Uri.joinPath(root, folder).toString() });
		}
	}
	return folders;
}

/** A declaration offered while somebody is typing `@`, with the resource it is read from if chosen. */
export interface MentionableSymbol {
	readonly symbol: string;
	/** What it is, in a word: `class`, `function`, `method`. Not `kind`, which a draft part already is. */
	readonly what: string;
	readonly container?: string;
	readonly path: string;
	readonly uri: string;
	/** Where it is declared now, counting from 1. A tie-break later, never lines to read. */
	readonly line: number;
}

/**
 * Functions, classes and methods to offer while somebody is typing `@`, from the language servers
 * that already know every declaration in the workspace - the same answer "Go to Symbol in
 * Workspace" draws. Not asked below two characters: every server answers a single letter with
 * everything it has, and the file rows are waiting on nothing but the search that is already done.
 */
export async function findSymbols(query: string, most = 5): Promise<MentionableSymbol[]> {
	const cleaned = query.trim().replace(/^@/, '');
	if (cleaned.length < 2 || !vscode.workspace.workspaceFolders?.length) {
		return [];
	}
	const answered = await withinTime(
		Promise.resolve(vscode.commands.executeCommand<readonly vscode.SymbolInformation[] | undefined>('vscode.executeWorkspaceSymbolProvider', cleaned)),
		GRAPH_PATIENCE_MS) ?? [];
	const where = new Map<string, vscode.Uri>();
	const found: FoundSymbol[] = [];
	for (const one of answered) {
		const uri = one.location?.uri;
		// Only what is in the workspace: a server also knows its own library's declarations. And only
		// with a range: a provider may hand back locations without one and fill them in on
		// `resolveWorkspaceSymbol`, which this command never calls - one such row threw and took
		// every symbol with it.
		if (!uri || !one.location.range || !vscode.workspace.getWorkspaceFolder(uri)) {
			continue;
		}
		// Named with its folder where there are several, so the same `src/cart.ts` in two roots is
		// two rows rather than one that opens whichever was seen last.
		const path = vscode.workspace.asRelativePath(uri, (vscode.workspace.workspaceFolders?.length ?? 0) > 1).replace(/\\/g, '/');
		const line = one.location.range.start.line + 1;
		// Keyed by more than the path: two roots of one workspace can hold the same relative path.
		where.set(`${path}\0${line}\0${one.name}`, uri);
		found.push({ name: one.name, kind: one.kind, path, line, ...(one.containerName ? { container: one.containerName } : {}) });
	}
	return rankSymbols(cleaned, found, most).map(one => ({
		symbol: one.name,
		what: WORTH_PINNING[one.kind],
		...(one.container ? { container: one.container } : {}),
		path: one.path,
		uri: where.get(`${one.path}\0${one.line}\0${one.name}`)!.toString(),
		line: one.line,
	}));
}

/**
 * What was typed, as a glob that matches it in any case. `findFiles` matches case for case, so
 * `@Car` found neither `cart.ts` nor `src/cart/` - and somebody typing a class name capitalises it.
 */
function caseless(query: string): string {
	return query.replace(/[a-z]/gi, letter => `[${letter.toLowerCase()}${letter.toUpperCase()}]`);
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
export async function gatherContext(budget: number, wanted?: readonly string[], question?: string, picked?: readonly string[], search?: CodebaseSearch, terminal?: string, searchFor?: string, pinned?: readonly Pinned[], more?: MoreContext): Promise<GatheredContext | undefined> {
	const editor = vscode.window.activeTextEditor;
	const asked = (id: string) => !wanted || wanted.includes(id);

	// What the editor is about to offer, where somebody has already pointed at exactly that.
	//
	// Measured rather than reasoned about: Ctrl+L with nothing selected pins the file that is open,
	// and the editor then offered the same file again as the part it always offers - so the commonest
	// press of this key sent the whole file twice and the trail named it twice. The pinned copy is the
	// one that survives the cursor moving, so it is the one that stays, and the trail is where the
	// reader sees which of the two actually went.
	const here = editor?.document.uri.toString();
	// A declaration has no `start` either, and is still not the whole file.
	const pinnedWhole = here !== undefined && (pinned?.some(one => !one.folder && !one.symbol && one.start === undefined && one.uri === here) ?? false);
	// Two flags and not one: a selection means "do not send the whole file", and that goes on holding
	// when the selection itself is dropped for being pinned already - otherwise suppressing the
	// selection would quietly put the entire file back in its place.
	const hasSelection = editor !== undefined && !editor.selection.isEmpty && asked('selection');
	const sendsFile = editor !== undefined && !hasSelection && asked('file') && !pinnedWhole;

	// First, because it is the file the question is about. It is not one of the chips: a chip is
	// something the editor offered, and this is something the reader wrote. Nothing to opt into.
	const mentioned = question || picked?.length || pinned?.length
		? await mentionedParts(question ?? '', picked ?? [], pinned ?? [], Math.floor(budget * MENTION_SHARE), sendsFile ? here : undefined)
		: { parts: [], searched: 0, unread: [] };
	const named = mentioned.parts;

	// What a terminal has been doing, where the reader asked for it - `@terminal` in the composer,
	// or one of the two commands that ask about a command that failed. Built by the caller and
	// merely placed here, so this module goes on knowing nothing about shell integration.
	const terminalPart: ContextPart | undefined = terminal ? { title: 'terminal', body: terminal } : undefined;
	// What the editor is showing as wrong, where the reader put `@problems` in the message. Built by
	// the caller for the terminal's reason, and placed beside it for the same one: it is what the
	// question is about.
	const problemsPart: ContextPart | undefined = more?.problems ? { title: 'problems', body: more.problems } : undefined;
	// What the reader has changed since the last commit, where they put `@git` in the message or
	// asked for a review. Built by the caller, which is where git is, and first of the three: a
	// question about somebody's changes is about the changes before it is about anything on screen.
	const gitPart: ContextPart | undefined = more?.git ? { title: 'git', body: more.git } : undefined;
	// What the web said, where the reader put `@web` in the message and a search engine is connected.
	// Searched by the caller, which is where the connection is; placed with the other things the
	// question is about, and after them, because it is about somewhere else.
	const webPart: ContextPart | undefined = more?.web?.text ? { title: 'web', body: more.web.text } : undefined;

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
	// `@docs`: the same search over the documentation of the installed packages, with a share of its
	// own, since a question naming both wants both.
	const docs = more?.docs && query
		? await searchPart(query, Math.floor(budget * SEARCH_SHARE), more.docs, { title: 'docs', resolve: path => more.docs!.resolve(path), heading: DOCS_HEADING })
		: undefined;
	// A pill somebody placed that contributed nothing says so, the rule every pinned thing follows.
	const unread = more?.docs && !docs?.part ? [...mentioned.unread, 'the docs'] : mentioned.unread;

	// Nothing open, nothing named and nothing found: there is no context, which is different from
	// an empty one.
	if (!editor) {
		const alone = [...named, ...(gitPart ? [gitPart] : []), ...(terminalPart ? [terminalPart] : []), ...(problemsPart ? [problemsPart] : []), ...(found?.part ? [found.part] : []), ...(docs?.part ? [docs.part] : []), ...(webPart ? [webPart] : [])];
		if (alone.length === 0) {
			// Nothing read - but something pointed at that could not be read is still worth saying,
			// and with no editor open there is nothing else in this message to say it beside.
			return unread.length === 0 ? undefined : {
				text: '', included: [], dropped: [], searched: mentioned.searched, unread,
			};
		}
		const only = assembleContext(alone, budget);
		return only.text === '' ? undefined : {
			text: `Context:\n${only.text}`, included: only.included, dropped: only.dropped,
			searched: mentioned.searched, ...sent(only.included, found, docs, more?.web), unread,
		};
	}

	const selection = editor.selection;
	const lines = linesOfSelection(selection.start.line, selection.end.line, selection.end.character);
	const pinnedTheseLines = pinned?.some(one =>
		!one.folder && one.uri === here && one.start === lines.start && one.end === lines.end) ?? false;
	const usingSelection = hasSelection && !pinnedTheseLines;
	const fileName = vscode.workspace.asRelativePath(editor.document.uri, false);
	// What this part is called on the message afterwards. A file opened with no folder around it
	// has no relative name, and a line of temp directories tells the reader nothing.
	const shortName = fileName.length > 40 ? fileName.split(/[\\/]/).pop() ?? fileName : fileName;

	const parts: ContextPart[] = [...named];
	if (gitPart) {
		parts.push(gitPart);
	}
	// Above the search and above everything the editor offered. Somebody who asked for the terminal
	// is asking *about* the terminal - it is the subject of the question, not background for it -
	// and a stack trace pushed out by the file that happens to be open answers nothing.
	if (terminalPart) {
		parts.push(terminalPart);
	}
	if (problemsPart) {
		parts.push(problemsPart);
	}
	// After the files the question named and before everything the editor offered: a passage the
	// reader went looking for outranks the file that happens to be open behind the panel.
	if (found?.part) {
		parts.push(found.part);
	}
	if (docs?.part) {
		parts.push(docs.part);
	}
	if (webPart) {
		parts.push(webPart);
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

	if (sendsFile) {
		// Fitted to what the parts above it left, rather than handed the whole budget: the assembler
		// drops a part that will not fit *whole*, so a file worth more than the half the function and
		// the neighbourhood leave went as nothing at all rather than as its first screens.
		const room = budget - assembleContext(parts, budget).text.length - 2;
		parts.push({
			title: shortName,
			body: describeCode(fileName, editor.document.languageId, editor.document.getText(), room > LEAST_FILE_ROOM ? room : budget),
		});
	}

	const assembled = assembleContext(parts, budget);
	if (assembled.text === '' && unread.length === 0) {
		return undefined;
	}
	return {
		text: assembled.text === '' ? '' : `Context:\n${assembled.text}`,
		included: assembled.included, dropped: assembled.dropped,
		searched: mentioned.searched, ...sent(assembled.included, found, docs, more?.web), unread,
	};
}

/**
 * The passages to name on the trail and in the history - only where the part holding them was
 * actually sent. The assembler drops a part whole when it will not fit, and naming its passages
 * anyway had the trail say "8 passages from the docs" and "docs did not fit" in the same breath,
 * and the history remember passages the model was never shown.
 */
function sent(included: readonly string[], found: { hits: string[]; rung: Rung } | undefined, docs: { hits: string[] } | undefined, web?: MoreContext['web']): { hits?: string[]; rung?: Rung; docHits?: string[]; webSources?: readonly string[] } {
	return {
		...(found && included.includes('codebase') ? { hits: found.hits, rung: found.rung } : found ? { rung: found.rung } : {}),
		...(docs && included.includes('docs') ? { docHits: docs.hits } : {}),
		...(web && included.includes('web') ? { webSources: web.sources } : {}),
	};
}
