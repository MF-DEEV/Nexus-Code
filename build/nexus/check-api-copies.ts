/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// One extension's API contract is duplicated into its consumer so neither has to import across
// extension boundaries. Duplication only stays honest if drift breaks the build.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const PAIRS: { readonly source: string; readonly copy: string }[] = [
	{
		source: 'extensions/nexus-graph/src/api/nexusGraph.d.ts',
		copy: 'extensions/nexus-ai/src/api/nexusGraph.d.ts',
	},
	{
		source: 'extensions/nexus-blueprint/src/api/nexusBlueprint.d.ts',
		copy: 'extensions/nexus-ai/src/api/nexusBlueprint.d.ts',
	},
];

const problems: string[] = [];

for (const { source, copy } of PAIRS) {
	const sourcePath = path.join(REPO_ROOT, source);
	const copyPath = path.join(REPO_ROOT, copy);

	if (!fs.existsSync(sourcePath)) {
		problems.push(`${source}: missing`);
		continue;
	}
	if (!fs.existsSync(copyPath)) {
		problems.push(`${copy}: missing — copy it from ${source}`);
		continue;
	}
	// Line endings differ between checkouts; the contract is the content.
	const normalise = (file: string) => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
	if (normalise(sourcePath) !== normalise(copyPath)) {
		problems.push(`${copy} has drifted from ${source} — copy it across`);
	}
}

if (problems.length > 0) {
	console.error('API copy check failed:');
	for (const problem of problems) {
		console.error(`  - ${problem}`);
	}
	process.exit(1);
}

console.log(`API copies in sync (${PAIRS.length} checked).`);
