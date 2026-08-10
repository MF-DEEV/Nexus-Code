/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Mocha only *warns* when a glob matches nothing, and exits 0. A mistyped path would therefore
// turn the extension test lane green while running nothing at all. This asserts it ran.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPORT = path.join(REPO_ROOT, '.build', 'nexus-ext-tests.json');
const MINIMUM_TESTS = 5;

if (!fs.existsSync(REPORT)) {
	console.error(`Extension test report missing at ${REPORT} — the lane did not run.`);
	process.exit(1);
}

const report = JSON.parse(fs.readFileSync(REPORT, 'utf8')) as {
	stats?: { passes?: number; failures?: number; tests?: number };
};

const passes = report.stats?.passes ?? 0;
const failures = report.stats?.failures ?? 0;

if (failures > 0) {
	console.error(`Extension tests: ${failures} failing.`);
	process.exit(1);
}
if (passes < MINIMUM_TESTS) {
	console.error(`Extension tests: only ${passes} passed, expected at least ${MINIMUM_TESTS}. A glob probably matched nothing.`);
	process.exit(1);
}

console.log(`Extension tests: ${passes} passing.`);
