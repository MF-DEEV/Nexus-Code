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
import { BlueprintChangeDto, BlueprintDto, BlueprintNodeDto, ChangeVerdictDto, NexusBlueprintApi } from './api/nexusBlueprint';
import { CanvasPanel } from './canvasPanel';
import { blueprintsFromSource } from './pure/fromSource';
import { blueprintKey, findByKey, nodeKey } from './pure/identity';
import { Blueprint, isValueNode } from './pure/model';
import { applyEdits, BlueprintEdit, planEdit } from './pure/toEdits';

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
	return { document, blueprints: blueprintsFromSource(document.fileName, document.getText()) };
}

/**
 * The function a caller means. Keys are what `read` hands out and what everything since should be
 * saying; a bare name is still understood, and where a file holds several of that name it can only
 * mean the first, which is what it meant before keys existed.
 */
function lookUp(blueprints: readonly Blueprint[], fn: string): Blueprint | undefined {
	return blueprints.find(candidate => blueprintKey(blueprints, candidate) === fn)
		?? blueprints.find(candidate => candidate.name === fn);
}

function toDto(blueprint: Blueprint, blueprints: readonly Blueprint[]): BlueprintDto {
	return {
		name: blueprint.name,
		key: blueprintKey(blueprints, blueprint),
		startLine: blueprint.span.startLine,
		endLine: blueprint.span.endLine,
		coverage: blueprint.coverage,
		nodes: blueprint.nodes.map((node): BlueprintNodeDto => ({
			id: node.id,
			kind: node.kind,
			title: node.title,
			startLine: node.span.startLine,
			endLine: node.span.endLine,
			value: isValueNode(node),
			note: node.note?.text,
			values: node.inputs
				.filter(pin => pin.kind === 'data' && pin.span && typeof pin.text === 'string')
				.map(pin => ({ pin: pin.id, name: pin.name, text: pin.text! })),
			produces: node.outputs.filter(pin => pin.kind === 'data' && pin.name).map(pin => pin.name),
		})),
	};
}

function toEdit(change: BlueprintChangeDto): BlueprintEdit {
	switch (change.op) {
		case 'setValue':
			return { op: 'setPin', node: change.node, pin: change.pin, text: change.text };
		case 'insertAfter':
			return { op: 'insertAfter', node: change.node, text: change.text };
		case 'remove':
			return { op: 'remove', node: change.node };
		case 'move':
			return { op: 'move', node: change.node, after: change.after };
		case 'setNote':
			return { op: 'setNote', node: change.node, text: change.text };
	}
}

function judge(blueprint: Blueprint, text: string, change: BlueprintChangeDto): ChangeVerdictDto {
	const plan = planEdit(blueprint, text, toEdit(change));
	if (!plan.ok) {
		return refuse(change, plan.reason);
	}
	const applied = applyEdits(text, plan.edits);
	if (!applied.ok) {
		return refuse(change, applied.reason);
	}
	const at = plan.edits[0]?.start ?? 0;
	return { change, accepted: true, before: lineAt(text, at), after: lineAt(applied.text, at) };
}

function refuse(change: BlueprintChangeDto, reason: string): ChangeVerdictDto {
	return { change, accepted: false, reason };
}

/** The line an offset falls on, trimmed, so a verdict can show what changes without the indent. */
function lineAt(text: string, offset: number): string {
	const start = text.lastIndexOf('\n', Math.max(0, offset - 1)) + 1;
	const end = text.indexOf('\n', start);
	return text.slice(start, end < 0 ? text.length : end).trim();
}

/** Every node a change names, held by something that outlives the change before it. */
function keysOf(blueprint: Blueprint, change: BlueprintChangeDto): { node?: string; after?: string } {
	const key = (id: string) => {
		const node = blueprint.nodes.find(candidate => candidate.id === id);
		return node ? nodeKey(blueprint, node) : undefined;
	};
	return { node: key(change.node), after: change.op === 'move' ? key(change.after) : undefined };
}

function rebind(blueprint: Blueprint, change: BlueprintChangeDto, keys: { node?: string; after?: string }): BlueprintChangeDto | undefined {
	const node = keys.node && findByKey(blueprint, keys.node);
	if (!node) {
		return undefined;
	}
	if (change.op !== 'move') {
		return { ...change, node: node.id };
	}
	const after = keys.after && findByKey(blueprint, keys.after);
	return after ? { ...change, node: node.id, after: after.id } : undefined;
}
