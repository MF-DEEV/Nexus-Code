/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The wire shape between Node-Code, which must live in the renderer because view zones and
// hidden areas are not in the extension API, and an extension that wants to read or create
// nodes. Everything here is plain JSON: a Set survives JSON.stringify as {}, so the internal
// model's relation set must never cross this boundary.

import { crossesLines, INodeCode } from './nodeCode.js';

export const NODE_CODE_API_VERSION = 1;

export interface INodeCodeDto {
	readonly id: string;
	readonly name: string;
	readonly startLineNumber: number;
	readonly endLineNumber: number;
	readonly inputs: readonly string[];
	readonly outputs: readonly string[];
	readonly collapsed: boolean;
}

export interface INodeCodeCreateSpec {
	readonly startLineNumber: number;
	readonly endLineNumber: number;
	readonly name?: string;
	/** Omitted ports are inferred from the code, which beats a hallucinated list. */
	readonly inputs?: readonly string[];
	readonly outputs?: readonly string[];
	readonly collapsed?: boolean;
}

export interface INodeCodeRejection {
	readonly index: number;
	readonly reason: string;
}

export interface INodeCodeCreateResult {
	readonly created: readonly string[];
	readonly rejected: readonly INodeCodeRejection[];
}

/** The fewest lines worth collapsing: a one-line node hides less than the block that replaces it. */
export const MIN_NODE_LINES = 2;

export function toDto(node: INodeCode): INodeCodeDto {
	return {
		id: node.id,
		name: node.name,
		startLineNumber: node.startLineNumber,
		endLineNumber: node.endLineNumber,
		inputs: [...node.inputs],
		outputs: [...node.outputs],
		collapsed: node.collapsed,
	};
}

/**
 * Checks a batch of requested nodes against the file and against each other. Returns one
 * rejection per unusable spec; an empty array means the whole batch is safe to create.
 *
 * Creation is all-or-nothing, so this runs before anything is applied: half a batch of nodes
 * over a file is worse than none.
 */
export function validateCreateSpecs(
	lineCount: number,
	existing: readonly INodeCodeDto[],
	specs: readonly INodeCodeCreateSpec[],
): INodeCodeRejection[] {
	const rejections: INodeCodeRejection[] = [];
	const accepted: { startLineNumber: number; endLineNumber: number }[] = [];

	for (let index = 0; index < specs.length; index++) {
		const spec = specs[index];
		const start = spec?.startLineNumber;
		const end = spec?.endLineNumber;

		if (!Number.isInteger(start) || !Number.isInteger(end)) {
			rejections.push({ index, reason: 'line numbers must be integers' });
			continue;
		}
		if (spec.name !== undefined && typeof spec.name !== 'string') {
			rejections.push({ index, reason: 'a name must be a string' });
			continue;
		}
		if ([spec.inputs, spec.outputs].some(names => names !== undefined && !(Array.isArray(names) && names.every(name => typeof name === 'string')))) {
			rejections.push({ index, reason: 'inputs and outputs must be lists of names' });
			continue;
		}
		if (start < 1 || end > lineCount) {
			rejections.push({ index, reason: `lines ${start}-${end} are outside the file (1-${lineCount})` });
			continue;
		}
		if (end < start) {
			rejections.push({ index, reason: `line ${end} is before line ${start}` });
			continue;
		}
		if (end - start + 1 < MIN_NODE_LINES) {
			rejections.push({ index, reason: `a node needs at least ${MIN_NODE_LINES} lines` });
			continue;
		}

		// A node can sit inside another, or hold others, but never take half of one.
		const lines = { startLineNumber: start, endLineNumber: end };
		const same = existing.find(node => node.startLineNumber === start && node.endLineNumber === end);
		if (same) {
			rejections.push({ index, reason: `the existing node "${same.name}" already covers these lines` });
			continue;
		}
		const clash = existing.find(node => crossesLines(node, lines));
		if (clash) {
			rejections.push({ index, reason: `crosses the existing node "${clash.name}"` });
			continue;
		}
		if (accepted.some(other => crossesLines(other, lines))) {
			rejections.push({ index, reason: 'crosses another node in the same request' });
			continue;
		}

		accepted.push(lines);
	}

	return rejections;
}
