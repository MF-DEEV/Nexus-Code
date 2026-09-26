/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// How things move is decided once, in src/vs/base/common/nexusMotion.ts, from Animate UI's values.
// Stylesheets cannot import TypeScript, and webviews cannot reach the workbench's stylesheets, so
// the values are written into each stylesheet that needs them, and a webview's helpers are copied
// into every extension that draws one. Run with no arguments to write; `--check` fails on drift.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { nexusMotionCssVariables } from '../../src/vs/base/common/nexusMotion.ts';

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Stylesheets that carry the token block between the two marker comments. */
const TOKEN_FILES: readonly string[] = [
	'src/vs/base/browser/ui/nexusMotion/nexusMotion.css',
	'extensions/nexus-ai/media/nexusMotion.css',
];

/** Files a webview needs that are the same in every extension, from the one that is edited. */
const COPIES: readonly { readonly source: string; readonly copy: string }[] = [
	{ source: 'extensions/nexus-ai/media/nexusMotion.css', copy: 'extensions/nexus-graph/media/nexusMotion.css' },
	{ source: 'extensions/nexus-ai/media/nexusMotion.css', copy: 'extensions/nexus-blueprint/media/nexusMotion.css' },
	{ source: 'extensions/nexus-ai/media/nexusMotion.js', copy: 'extensions/nexus-graph/media/nexusMotion.js' },
	{ source: 'extensions/nexus-ai/media/nexusMotion.js', copy: 'extensions/nexus-blueprint/media/nexusMotion.js' },
];

const START = '/* nexus-motion tokens: written by build/nexus/motion-tokens.ts from src/vs/base/common/nexusMotion.ts */';
const END = '/* end nexus-motion tokens */';

function tokenBlock(eol: string): string {
	const lines = [START, ':root {'];
	for (const [name, value] of nexusMotionCssVariables()) {
		lines.push(`\t${name}: ${value};`);
	}
	lines.push('}', END);
	return lines.join(eol);
}

const check = process.argv.includes('--check');
const problems: string[] = [];

for (const file of TOKEN_FILES) {
	const full = path.join(REPO_ROOT, file);
	const text = fs.readFileSync(full, 'utf8');
	const eol = text.includes('\r\n') ? '\r\n' : '\n';
	const start = text.indexOf(START);
	const end = text.indexOf(END);
	if (start === -1 || end === -1 || end < start) {
		problems.push(`${file}: the token markers are missing — put the two marker comments back`);
		continue;
	}
	const written = text.slice(0, start) + tokenBlock(eol) + text.slice(end + END.length);
	if (written === text) {
		continue;
	}
	if (check) {
		problems.push(`${file}: tokens are out of date — run node build/nexus/motion-tokens.ts`);
	} else {
		fs.writeFileSync(full, written);
		console.log(`wrote ${file}`);
	}
}

// Stylelint fails a `var()` whose name it has never heard of, so every token is also a known name.
const KNOWN_VARIABLES = 'build/lib/stylelint/vscode-known-variables.json';
{
	const full = path.join(REPO_ROOT, KNOWN_VARIABLES);
	const text = fs.readFileSync(full, 'utf8');
	const known = JSON.parse(text) as { others: string[] };
	const missing = nexusMotionCssVariables().map(([name]) => name).filter(name => !known.others.includes(name));
	if (missing.length > 0) {
		if (check) {
			problems.push(`${KNOWN_VARIABLES}: ${missing.join(', ')} unknown to stylelint — run node build/nexus/motion-tokens.ts`);
		} else {
			// Appended as text, not re-serialised, so the rest of the file keeps its shape.
			const eol = text.includes('\r\n') ? '\r\n' : '\n';
			const start = text.indexOf('"others": [');
			const end = text.indexOf(`${eol}\t]`, start);
			const added = missing.map(name => `,${eol}\t\t"${name}"`).join('');
			fs.writeFileSync(full, text.slice(0, end) + added + text.slice(end));
			console.log(`added ${missing.length} names to ${KNOWN_VARIABLES}`);
		}
	}
}

for (const { source, copy } of COPIES) {
	const sourceText = fs.readFileSync(path.join(REPO_ROOT, source), 'utf8').replace(/\r\n/g, '\n');
	const copyPath = path.join(REPO_ROOT, copy);
	const copyText = fs.existsSync(copyPath) ? fs.readFileSync(copyPath, 'utf8').replace(/\r\n/g, '\n') : undefined;
	if (copyText === sourceText) {
		continue;
	}
	if (check) {
		problems.push(`${copy} has drifted from ${source} — run node build/nexus/motion-tokens.ts`);
	} else {
		fs.writeFileSync(copyPath, sourceText);
		console.log(`copied ${source} to ${copy}`);
	}
}

if (problems.length > 0) {
	console.error('Motion token check failed:');
	for (const problem of problems) {
		console.error(`  - ${problem}`);
	}
	process.exit(1);
}

console.log(`Motion tokens in sync (${TOKEN_FILES.length} stylesheets, ${COPIES.length} copies).`);
