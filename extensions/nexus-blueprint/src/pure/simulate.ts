/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What the file would say if a set of proposals were carried out - worked out without carrying any
// of them out.
//
// This is the same loop `blueprintApi.apply` runs, with the text in a variable instead of in the
// editor. It has to be the same loop and not merely a similar one: what a person is shown before
// they say yes has to be what they get afterwards, and a second, simpler version of "apply" that
// planned everything against one reading would show a drawing that the real thing then fails to
// produce. Node ids are counted out as a function is read, so the first change applied renames the
// nodes the rest were written against; each change is pinned to a structural key before anything
// moves and looked up again against every fresh reading.

import { ChangeVerdictDto, BlueprintChangeDto } from '../api/nexusBlueprint';
import { carryOut, keysOf, lookUp, rebind, refuse } from './changes';
import { blueprintsFromSource } from './fromSource';

export interface Simulated {
	/** The file as it would stand once every accepted change had been carried out. */
	readonly text: string;
	/** One per change, in the order they were given, exactly as `apply` would answer. */
	readonly verdicts: readonly ChangeVerdictDto[];
	/** True where at least one change would land, so there is a difference worth drawing at all. */
	readonly changed: boolean;
}

export function simulateChanges(fileName: string, text: string, fn: string, changes: readonly BlueprintChangeDto[]): Simulated {
	const start = lookUp(blueprintsFromSource(fileName, text), fn);
	if (!start) {
		return {
			text,
			verdicts: changes.map(change => refuse(change, `there is no function called ${fn} in this file`)),
			changed: false,
		};
	}

	const pinned = changes.map(change => ({ change, keys: keysOf(start, change) }));
	const verdicts: ChangeVerdictDto[] = [];
	let current = text;

	for (const { change, keys } of pinned) {
		const blueprint = lookUp(blueprintsFromSource(fileName, current), fn);
		if (!blueprint) {
			verdicts.push(refuse(change, `${fn} is no longer in this file`));
			continue;
		}
		const rebound = rebind(blueprint, change, keys);
		if (!rebound) {
			verdicts.push(refuse(change, 'the statement it was written against is no longer there'));
			continue;
		}
		// The change is rebound, so the verdict has to be reported against the change as it was asked
		// for. Anything else names a node id the caller has never seen.
		const done = carryOut(blueprint, current, rebound);
		verdicts.push({ ...done.verdict, change });
		if (done.text !== undefined) {
			current = done.text;
		}
	}

	return { text: current, verdicts, changed: current !== text };
}
