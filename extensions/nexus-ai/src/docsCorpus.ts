/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// `@docs`: the documentation of the packages this project depends on, as `node_modules` holds it.
//
// Local and nothing else. A package that is installed already carries its README and the doc
// comments of its declarations, and those are the API as the installed version has it - which is
// what saves a small model from answering with the API of a version it half-remembers. Nothing is
// downloaded and nothing starts on its own: this is read the first time somebody asks `@docs`
// something, into an index of its own that the workspace search never sees.

import * as vscode from 'vscode';
import { CorpusFile, IndexCorpus } from './index/corpus';
import { dependencyNames, isDeclaration, MOST_PACKAGE_BYTES, MOST_PACKAGES, nothingToRead, PackageManifest, packageDocs, packageIdentity, packageOf } from './pure/index/docs';

/** How far into a package the walk looks, and how much of it, before giving up on the rest. */
const MOST_DEPTH = 6;
const MOST_ENTRIES = 3000;

interface Installed {
	readonly name: string;
	readonly root: vscode.Uri;
	readonly manifest: PackageManifest;
}

export class DocsCorpus implements IndexCorpus {

	readonly recheck = true;

	/** Where each installed package lives, as of the last time the manifests were read. */
	private roots = new Map<string, vscode.Uri>();
	private counted = { manifests: 0, dependencies: 0, installed: 0 };
	/** How many files the last listing found; unknown until one has been made in this window. */
	private listed: number | undefined;

	available(): boolean {
		return (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
	}

	async identity(): Promise<string[]> {
		return (await this.installed()).map(one => packageIdentity(one.name, one.manifest)).sort();
	}

	async list(token: vscode.CancellationToken): Promise<CorpusFile[]> {
		const files: CorpusFile[] = [];
		for (const one of await this.installed()) {
			if (token.isCancellationRequested) {
				break;
			}
			const listing = await walk(one.root);
			const chosen = await packageDocs(listing, one.manifest, path => readText(vscode.Uri.joinPath(one.root, path)));
			// Sized before anything is read in earnest, and a package stops at its share: one library
			// shipping a four-megabyte declaration of the DOM must not crowd out every other.
			let used = 0;
			for (const path of chosen) {
				const uri = vscode.Uri.joinPath(one.root, path);
				try {
					const size = (await vscode.workspace.fs.stat(uri)).size;
					if (used + size > MOST_PACKAGE_BYTES) {
						continue;
					}
					used += size;
					files.push({ uri, path: `${one.name}/${path}` });
				} catch {
					// Listed a moment ago and gone now. Nothing to index.
				}
			}
		}
		this.listed = files.length;
		return files.sort((left, right) => left.path.localeCompare(right.path));
	}

	accepts(_path: string, bytes: number, maxBytes: number): boolean {
		return bytes <= maxBytes;
	}

	async resolve(path: string): Promise<vscode.Uri | undefined> {
		if (this.roots.size === 0) {
			await this.installed();
		}
		const name = packageOf(path, [...this.roots.keys()]);
		const root = name ? this.roots.get(name) : undefined;
		return root ? vscode.Uri.joinPath(root, path.slice(name!.length + 1)) : undefined;
	}

	/**
	 * Why `@docs` had nothing to read, where it had nothing - or nothing, where it had something and
	 * the question simply matched none of it, which is a different sentence and not this one's.
	 */
	async why(): Promise<string | undefined> {
		const installed = await this.installed();
		return installed.length === 0 || this.listed === 0 ? nothingToRead(this.counted) : undefined;
	}

	/** The packages each workspace root depends on that are actually installed, runtime ones first. */
	private async installed(): Promise<Installed[]> {
		const found: Installed[] = [];
		const roots = new Map<string, vscode.Uri>();
		const counted = { manifests: 0, dependencies: 0, installed: 0 };
		for (const folder of vscode.workspace.workspaceFolders ?? []) {
			const manifest = await readManifest(vscode.Uri.joinPath(folder.uri, 'package.json'));
			if (!manifest) {
				continue;
			}
			counted.manifests++;
			const names = dependencyNames(manifest);
			counted.dependencies += names.length;
			for (const name of names) {
				if (roots.has(name) || found.length >= MOST_PACKAGES) {
					continue;
				}
				const root = vscode.Uri.joinPath(folder.uri, 'node_modules', ...name.split('/'));
				const own = await readManifest(vscode.Uri.joinPath(root, 'package.json'));
				if (!own) {
					continue;
				}
				roots.set(name, root);
				found.push({ name, root, manifest: own });
			}
		}
		counted.installed = found.length;
		this.roots = roots;
		this.counted = counted;
		return found;
	}
}

async function readText(uri: vscode.Uri): Promise<string | undefined> {
	try {
		return new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
	} catch {
		return undefined;
	}
}

async function readManifest(uri: vscode.Uri): Promise<PackageManifest | undefined> {
	const text = await readText(uri);
	if (text === undefined) {
		return undefined;
	}
	try {
		const parsed: unknown = JSON.parse(text);
		return parsed && typeof parsed === 'object' ? parsed as PackageManifest : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The files of one package that could be documentation, relative to it: prose and declarations,
 * never a nested `node_modules` (another package's documentation is that package's) and never a
 * hidden folder. Bounded, because some packages ship ten thousand files.
 */
async function walk(root: vscode.Uri): Promise<string[]> {
	const found: string[] = [];
	const queue: { readonly uri: vscode.Uri; readonly path: string; readonly depth: number }[] = [{ uri: root, path: '', depth: 0 }];
	let seen = 0;
	while (queue.length && seen < MOST_ENTRIES) {
		const here = queue.shift()!;
		let entries: [string, vscode.FileType][];
		try {
			entries = await vscode.workspace.fs.readDirectory(here.uri);
		} catch {
			continue;
		}
		for (const [name, type] of entries) {
			seen++;
			const path = here.path ? `${here.path}/${name}` : name;
			if (type & vscode.FileType.Directory) {
				if (name !== 'node_modules' && !name.startsWith('.') && here.depth < MOST_DEPTH) {
					queue.push({ uri: vscode.Uri.joinPath(here.uri, name), path, depth: here.depth + 1 });
				}
			} else if (isDeclaration(name) || /\.(?:md|markdown)$/i.test(name) || /^readme$/i.test(name)) {
				found.push(path);
			}
		}
	}
	return found;
}
