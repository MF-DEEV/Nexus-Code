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

/** How the structure is divided up when there is room for all of it. */
const FUNCTION_SHARE = 0.35;
const WORKSPACE_SHARE = 0.15;

/**
 * Long enough for an answer that is already computed, short enough that nobody waits on it. The
 * graph analyses the whole workspace the first time it is asked; a chat message is not the moment
 * to block on that, so a slow answer is simply left out of this message and ready for the next.
 */
const GRAPH_PATIENCE_MS = 1500;

export interface GatheredContext {
	readonly text: string;
	/** What was attached, for showing the reader rather than leaving them to guess. */
	readonly included: readonly string[];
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
 * Everything worth telling the assistant about what is on screen, in the order it is worth having:
 * the shape of the function first, then where the file sits, then the source itself. The source is
 * last because it is the part the model can least afford and most easily half-reads.
 */
export async function gatherContext(budget: number): Promise<GatheredContext | undefined> {
	const editor = vscode.window.activeTextEditor;
	if (!editor) {
		return undefined;
	}

	const selection = editor.selection;
	const usingSelection = !selection.isEmpty;
	const fileName = vscode.workspace.asRelativePath(editor.document.uri, false);

	const parts: ContextPart[] = [];
	// A selection is a deliberate act: the reader is pointing at something, so it goes first and
	// the structure around it only fills whatever room is left.
	if (usingSelection) {
		parts.push({
			title: 'selection',
			body: describeCode(`selection from ${fileName}`, editor.document.languageId, editor.document.getText(selection), Math.floor(budget * 0.5)),
		});
	}

	const structural = await Promise.all([
		functionPart(editor, Math.floor(budget * FUNCTION_SHARE)),
		workspacePart(editor, Math.floor(budget * WORKSPACE_SHARE)),
	]);
	for (const part of structural) {
		if (part) {
			parts.push(part);
		}
	}

	if (!usingSelection) {
		parts.push({
			title: fileName,
			body: describeCode(fileName, editor.document.languageId, editor.document.getText(), budget),
		});
	}

	const assembled = assembleContext(parts, budget);
	if (assembled.text === '') {
		return undefined;
	}
	return { text: `Context:\n${assembled.text}`, included: assembled.included };
}
