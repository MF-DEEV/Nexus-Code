/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The root CLAUDE.md is read into every agent session, and once grew past Claude Code's limit for
// one file by taking in every feature's notes. The notes now live beside their extension; this keeps
// the root an index, keeps each note a size somebody reads, and keeps the links between them true.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const ROOT_LIMIT = 25_000;
const NOTE_LIMIT = 40_000;

function notes(): string[] {
	const found: string[] = [];
	const extensions = path.join(REPO_ROOT, 'extensions');
	for (const extension of fs.readdirSync(extensions)) {
		if (!extension.startsWith('nexus-')) {
			continue;
		}
		for (const name of ['CLAUDE.md', 'AGENTS.md']) {
			const file = path.join(extensions, extension, name);
			if (fs.existsSync(file)) {
				found.push(file);
			}
		}
		const folder = path.join(extensions, extension, 'notes');
		if (fs.existsSync(folder)) {
			for (const name of fs.readdirSync(folder)) {
				if (name.endsWith('.md')) {
					found.push(path.join(folder, name));
				}
			}
		}
	}
	return found;
}

const problems: string[] = [];
const rootFile = path.join(REPO_ROOT, 'CLAUDE.md');
const files = [rootFile, path.join(REPO_ROOT, 'AGENTS.md'), ...notes()];

for (const file of files) {
	const shown = path.relative(REPO_ROOT, file).replace(/\\/g, '/');
	const text = fs.readFileSync(file, 'utf8');
	const limit = file === rootFile ? ROOT_LIMIT : NOTE_LIMIT;
	// Characters as Claude Code counts them, not bytes: these files are full of em dashes.
	const length = [...text].length;
	if (length > limit) {
		problems.push(`${shown}: ${length} characters, over ${limit} — move the detail into the feature's note`);
	}
	for (const match of text.matchAll(/\]\((?<target>[^)#\s]+)(?:#[^)]*)?\)/g)) {
		const target = match.groups!['target'];
		if (/^[a-z]+:/i.test(target)) {
			continue;
		}
		if (!fs.existsSync(path.resolve(path.dirname(file), target))) {
			problems.push(`${shown}: link to ${target} does not resolve`);
		}
	}
}

if (problems.length > 0) {
	console.error('Agent notes check failed:');
	for (const problem of problems) {
		console.error(`  - ${problem}`);
	}
	process.exit(1);
}

console.log(`Agent notes in order (${files.length} checked).`);
