/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The other files the model gets to see.
//
// The file being edited is most of the answer, but not all of it: a completion that calls a
// function defined next door needs to have seen next door. These models were trained on whole
// repositories laid out with file separators between the files, so the shape to hand them is not a
// clever summary but simply some neighbouring code.
//
// Which neighbours, and at what cost, is the whole question. This runs between a keystroke and a
// suggestion, so it may do no work that is not already done: files are read from what the editor
// already has open, and the dependency graph is consulted only if the extension that owns it is
// already running. Anything that would need building is not built here.

import * as vscode from 'vscode';
import { NeighbourFile } from './pure/fim';
import { NexusGraphApi } from './api/nexusGraph';

/** How much of a neighbouring file to show. Enough to see what it exports, not the whole thing. */
const CHARS_PER_NEIGHBOUR = 800;

/** How many documents to remember having looked at. */
const RECENT_LIMIT = 20;

const GRAPH_EXTENSION_ID = 'nexus-code.nexus-graph';

/** How each language writes a line comment, for the models with no file-separator token. */
const LINE_COMMENT: Record<string, string> = {
	python: '#', ruby: '#', shellscript: '#', yaml: '#', perl: '#', r: '#', makefile: '#',
	dockerfile: '#', powershell: '#', toml: '#', ini: '#',
	lua: '--', sql: '--', haskell: '--',
	clojure: ';;', lisp: ';;',
};

export function commentPrefixFor(languageId: string): string {
	return LINE_COMMENT[languageId] ?? '//';
}

export class CompletionContext {

	/** Documents recently looked at, most recent first. Their own order is the ranking. */
	private readonly recent: vscode.Uri[] = [];

	/**
	 * Who the current file depends on, from the last time the graph was asked. Refreshed when the
	 * active editor changes and never on the path of a keystroke - see `refresh`.
	 */
	private neighboursByFile = new Map<string, string[]>();
	/** The graph that named them, kept to tell which open document each neighbour is. */
	private graph: NexusGraphApi | undefined;

	register(): vscode.Disposable[] {
		return [
			vscode.window.onDidChangeActiveTextEditor(editor => {
				if (editor) {
					this.remember(editor.document.uri);
					void this.refresh(editor.document.uri);
				}
			}),
		];
	}

	private remember(uri: vscode.Uri): void {
		const key = uri.toString();
		const at = this.recent.findIndex(one => one.toString() === key);
		if (at >= 0) {
			this.recent.splice(at, 1);
		}
		this.recent.unshift(uri);
		if (this.recent.length > RECENT_LIMIT) {
			this.recent.length = RECENT_LIMIT;
		}
	}

	/**
	 * Files near this one in the dependency graph, asked for outside the hot path.
	 *
	 * Only if the graph extension is already running. Reaching it through its API would activate
	 * it, and its activation is an import scan of the whole workspace - a thing to have done, not a
	 * thing to start because somebody typed a bracket. If it is not running there are no graph
	 * neighbours and the recently-opened files carry the context on their own.
	 */
	private async refresh(uri: vscode.Uri): Promise<void> {
		const extension = vscode.extensions.getExtension<{ getAPI(version: 1): NexusGraphApi }>(GRAPH_EXTENSION_ID);
		if (!extension?.isActive) {
			return;
		}
		try {
			const api = extension.exports.getAPI(1);
			this.graph = api;
			const graph = await api.getGraph();
			const id = api.nodeIdOf(uri);
			if (id === undefined) {
				return;
			}
			const related = graph.edges
				.filter(edge => edge.source === id || edge.target === id)
				.map(edge => (edge.source === id ? edge.target : edge.source));
			this.neighboursByFile.set(uri.toString(), [...new Set(related)]);
		} catch {
			// A graph that cannot be read contributes nothing. It is context, not correctness.
		}
	}

	/**
	 * Up to `count` files worth showing alongside this one.
	 *
	 * Graph neighbours first where there are any - a file this one imports is more likely to hold
	 * the name being typed than a file that merely happens to be open - then recently visited
	 * documents. Only documents the editor already has in memory are read, so this costs no disk.
	 */
	async neighbours(current: vscode.TextDocument, count: number): Promise<NeighbourFile[]> {
		if (count <= 0) {
			return [];
		}
		const currentKey = current.uri.toString();
		const open = new Map(vscode.workspace.textDocuments.map(document => [document.uri.toString(), document]));

		const ordered: vscode.TextDocument[] = [];
		const seen = new Set<string>([currentKey]);

		// A neighbour is a graph node, which is not always one file (a Go package is its directory),
		// so each open document is asked which node it is rather than matched by its path.
		const neighbourIds = this.neighboursByFile.get(currentKey) ?? [];
		if (neighbourIds.length > 0 && this.graph) {
			const nodeOf = new Map([...open].map(([key, document]) => [key, this.graph!.nodeIdOf(document.uri)]));
			for (const id of neighbourIds) {
				for (const [key, document] of open) {
					if (!seen.has(key) && nodeOf.get(key) === id) {
						seen.add(key);
						ordered.push(document);
					}
				}
			}
		}
		for (const uri of this.recent) {
			const document = open.get(uri.toString());
			if (document && !seen.has(uri.toString())) {
				seen.add(uri.toString());
				ordered.push(document);
			}
		}

		return ordered
			.filter(document => document.uri.scheme === 'file' && document.languageId === current.languageId)
			.slice(0, count)
			.map(document => ({
				path: vscode.workspace.asRelativePath(document.uri, false).replace(/\\/g, '/'),
				text: document.getText().slice(0, CHARS_PER_NEIGHBOUR),
			}));
	}

	/** Test seam and startup: the first active editor never fires the change event. */
	seed(uri: vscode.Uri): void {
		this.remember(uri);
		void this.refresh(uri);
	}
}
