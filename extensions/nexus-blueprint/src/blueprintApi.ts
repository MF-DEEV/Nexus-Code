/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What another extension can ask of the Blueprint.
//
// The point of handing this out is that a caller which cannot be trusted - a language model, say -
// still cannot damage the file: it asks for changes in terms of the drawing, and every one goes
// through the same planner a human gesture does, which refuses whatever would break the code.

import * as vscode from 'vscode';
import { ChangeVerdictDto, NexusBlueprintApi } from './api/nexusBlueprint';
import { CanvasPanel } from './canvasPanel';
import { judge, keysOf, lookUp, rebind, refuse, toDto, toEdit } from './pure/changes';
import { diffTexts } from './pure/diffTexts';
import { blueprintsFromSource } from './pure/fromSource';
import { Blueprint } from './pure/model';
import { planEdit } from './pure/toEdits';
import { sourceNameOf } from './sourceName';

export function createBlueprintApi(context: vscode.ExtensionContext): NexusBlueprintApi {
	const api: NexusBlueprintApi = {
		apiVersion: 1,

		async read(uri) {
			const { blueprints } = await open(uri);
			return blueprints.map(blueprint => toDto(blueprint, blueprints));
		},

		async plan(uri, fn, changes) {
			// A dry run, so every change is measured against the file as it stands rather than
			// against what the ones before it would have done to it.
			const { document, blueprints } = await open(uri);
			const blueprint = lookUp(blueprints, fn);
			if (!blueprint) {
				return changes.map(change => refuse(change, `there is no function called ${fn} in this file`));
			}
			const text = document.getText();
			return changes.map(change => judge(blueprint, text, change));
		},

		async apply(uri, fn, changes) {
			const first = await open(uri);
			const start = lookUp(first.blueprints, fn);
			if (!start) {
				return changes.map(change => refuse(change, `there is no function called ${fn} in this file`));
			}

			// Node ids are counted out as a function is read, so the first change applied renames
			// the nodes the rest were written against. Each change is pinned to something steadier
			// before anything moves, and looked up again against every fresh reading.
			const pinned = changes.map(change => ({ change, keys: keysOf(start, change) }));
			const verdicts: ChangeVerdictDto[] = [];

			for (const { change, keys } of pinned) {
				const current = await open(uri);
				const blueprint = lookUp(current.blueprints, fn);
				if (!blueprint) {
					verdicts.push(refuse(change, `${fn} is no longer in this file`));
					continue;
				}
				const rebound = rebind(blueprint, change, keys);
				if (!rebound) {
					verdicts.push(refuse(change, 'the statement it was written against is no longer there'));
					continue;
				}

				const text = current.document.getText();
				const verdict = judge(blueprint, text, rebound);
				if (!verdict.accepted) {
					verdicts.push({ ...verdict, change });
					continue;
				}

				const plan = planEdit(blueprint, text, toEdit(rebound));
				if (!plan.ok) {
					verdicts.push(refuse(change, plan.reason));
					continue;
				}
				const workspaceEdit = new vscode.WorkspaceEdit();
				for (const edit of plan.edits) {
					workspaceEdit.replace(
						current.document.uri,
						new vscode.Range(current.document.positionAt(edit.start), current.document.positionAt(edit.end)),
						edit.newText,
					);
				}
				const applied = await vscode.workspace.applyEdit(workspaceEdit);
				verdicts.push(applied ? { ...verdict, change } : refuse(change, 'the editor would not accept that change'));
			}

			return verdicts;
		},

		async diff(request) {
			const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(request.uri));
			// Everything about which function and whether there is one is worked out from the two
			// texts the caller handed over, so this side needs to know nothing about what kind of
			// change it is showing - and nothing about whether the buffer already holds one of them.
			const answer = diffTexts(sourceNameOf(document), request.before, request.after);
			if (!answer.ok) {
				return answer.reason;
			}
			CanvasPanel.showDiff(context, document, answer.diff, answer.fn, request.label, request.id, request.settled);
			return 'shown';
		},

		async closeDiff(id) {
			CanvasPanel.closeDiff(id, vscode.l10n.t('Answered somewhere else.'));
		},

		async review(uri, fn, changes, label) {
			const { document, blueprints } = await open(uri);
			const blueprint = lookUp(blueprints, fn);
			if (!blueprint) {
				throw new Error(`there is no function called ${fn} in this file`);
			}
			const text = document.getText();
			const verdicts = changes.map(change => judge(blueprint, text, change));
			CanvasPanel.review(context, document, fn, verdicts, label, accepted => api.apply(uri, fn, accepted));
		},
	};

	return api;
}

async function open(uri: string): Promise<{ document: vscode.TextDocument; blueprints: Blueprint[] }> {
	const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(uri));
	return { document, blueprints: blueprintsFromSource(sourceNameOf(document), document.getText()) };
}
