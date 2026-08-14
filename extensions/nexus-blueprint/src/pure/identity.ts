/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Naming a node in a way that survives the file changing.
//
// Node ids are counted out as the function is read, so adding a statement near the top renames
// everything below it. Anything that outlives a single reading - a remembered position, a change
// waiting to be applied after the one before it - has to hold on to something steadier: what the
// node is, what it is called, and which of the ones like it it is.

import { Blueprint, BlueprintNode } from './model';

export function nodeKey(blueprint: Blueprint, node: BlueprintNode): string {
	const alike = blueprint.nodes.filter(candidate => candidate.kind === node.kind && candidate.title === node.title);
	return `${node.kind}:${node.title}:${alike.indexOf(node)}`;
}

/**
 * The node that key names in this reading of the file, if it is still there. A change whose node
 * has gone - because an earlier change removed it, or because someone edited the text meanwhile -
 * finds nothing here, which is the answer rather than a problem.
 */
export function findByKey(blueprint: Blueprint, key: string): BlueprintNode | undefined {
	return blueprint.nodes.find(node => nodeKey(blueprint, node) === key);
}
