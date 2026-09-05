/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The five files the index lives in, and the rules for writing and trusting them.
//
// This is the first thing in this extension to put anything on disk. Everything else it remembers -
// the chosen model, the conversations, the catalogue - is a Memento, which is the right home for a
// few kilobytes and the wrong one for twenty megabytes of floats.
//
// Writing is a rename, always. Each file is written beside itself and moved into place, and the
// manifest is moved last, because until the manifest names them the other three are bytes nobody
// will read. A window killed mid-write therefore leaves the previous index intact rather than a
// half-written one that loads, searches, and answers from a truncated posting list.

import * as vscode from 'vscode';
import { createHash } from 'crypto';
import { Bm25Index, parseBm25, serializeBm25 } from '../pure/index/bm25';
import { CHUNKER_VERSION } from '../pure/index/chunk';
import { Manifest, StoredChunk, validateChunks, validateManifest } from '../pure/index/manifest';
import { TextStore } from '../pure/index/textStore';

const FOLDER = 'retrieval';
const MANIFEST = 'manifest.json';
const CHUNKS = 'chunks.json';
const VECTORS = 'vectors.bin';
const LEXICAL = 'lexical.bin';
const TEXTS = 'texts.bin';

export interface LoadedIndex {
	readonly manifest: Manifest;
	readonly chunks: readonly StoredChunk[];
	/** `chunkCount` rows of `dims`, of which the first `embedded` are real. Empty where dims is 0. */
	readonly vectors: Float32Array;
	readonly lexical: Bm25Index;
}

export function sha256(bytes: Uint8Array): string {
	return createHash('sha256').update(bytes).digest('hex');
}

export class IndexStore {

	private readonly folder: vscode.Uri | undefined;

	constructor(storage: vscode.Uri | undefined) {
		this.folder = storage ? vscode.Uri.joinPath(storage, FOLDER) : undefined;
	}

	/** False where there is nowhere to keep an index - a window with no folder open. */
	get available(): boolean {
		return this.folder !== undefined;
	}

	/**
	 * Everything on disk, or nothing.
	 *
	 * Nothing covers every disagreement between the four files, and the caller's only correct
	 * response is to build again. There is no repairing a half-index: a vector row misaligned by one
	 * is a search that is confidently and permanently wrong about which passage is which.
	 */
	async load(embedModel: string, folders: readonly string[]): Promise<LoadedIndex | undefined> {
		if (!this.folder) {
			return undefined;
		}
		try {
			const [manifestBytes, chunkBytes, vectorBytes, lexicalBytes] = await Promise.all([
				this.read(MANIFEST), this.read(CHUNKS), this.read(VECTORS), this.read(LEXICAL),
			]);
			const chunks = validateChunks(JSON.parse(new TextDecoder().decode(chunkBytes)));
			if (!chunks) {
				return undefined;
			}
			const manifest = validateManifest(JSON.parse(new TextDecoder().decode(manifestBytes)), {
				chunkCount: chunks.length,
				vectorBytes: vectorBytes.byteLength,
				embedModel,
				chunkerVersion: CHUNKER_VERSION,
				folders,
				// Only checked where the build got as far as sealing it; see the manifest module.
				vectorsSha256: sha256(vectorBytes),
			});
			if (!manifest) {
				return undefined;
			}
			const lexical = parseBm25(lexicalBytes);
			if (!lexical || lexical.documents !== manifest.chunkCount) {
				return undefined;
			}
			return { manifest, chunks, vectors: floatsOf(vectorBytes), lexical };
		} catch {
			// A missing file, a truncated one, or JSON that is not JSON. All of them mean the same
			// thing to a caller, and none of them is worth a different code path.
			return undefined;
		}
	}

	/**
	 * What the lexical index was built from, so that one file changing does not mean reading the
	 * whole workspace again. Never quoted - a passage handed to the model is read from the file as
	 * it is now - and read separately from the rest because an index missing only this is still an
	 * index that can answer, it just cannot be updated.
	 */
	async loadTexts(): Promise<TextStore | undefined> {
		if (!this.folder) {
			return undefined;
		}
		try {
			return TextStore.parse(await this.read(TEXTS));
		} catch {
			return undefined;
		}
	}

	async save(manifest: Manifest, chunks: readonly StoredChunk[], vectors: Float32Array, lexical: Bm25Index, texts: TextStore): Promise<void> {
		if (!this.folder) {
			return;
		}
		await vscode.workspace.fs.createDirectory(this.folder);
		const encoder = new TextEncoder();
		await this.write(CHUNKS, encoder.encode(JSON.stringify(chunks)));
		await this.write(VECTORS, bytesOf(vectors));
		await this.write(LEXICAL, serializeBm25(lexical));
		await this.write(TEXTS, texts.serialize());
		// Last, and that ordering is the whole of the atomicity.
		await this.write(MANIFEST, encoder.encode(JSON.stringify(manifest)));
	}

	/** Throws the index away, after a mismatch or when the reader asks for it to be rebuilt. */
	async clear(): Promise<void> {
		if (!this.folder) {
			return;
		}
		try {
			await vscode.workspace.fs.delete(this.folder, { recursive: true, useTrash: false });
		} catch {
			// Never there in the first place is the same outcome.
		}
	}

	private async read(name: string): Promise<Uint8Array> {
		return vscode.workspace.fs.readFile(vscode.Uri.joinPath(this.folder!, name));
	}

	private async write(name: string, bytes: Uint8Array): Promise<void> {
		const target = vscode.Uri.joinPath(this.folder!, name);
		const temporary = vscode.Uri.joinPath(this.folder!, `${name}.writing`);
		await vscode.workspace.fs.writeFile(temporary, bytes);
		await vscode.workspace.fs.rename(temporary, target, { overwrite: true });
	}
}

/** The float view of a file's bytes, copied where the buffer is not aligned to sit on one. */
export function floatsOf(bytes: Uint8Array): Float32Array {
	if (bytes.byteLength === 0) {
		return new Float32Array(0);
	}
	// Copied rather than viewed. A view onto a buffer the file system handed over keeps that whole
	// buffer alive - and a pooled read can be far larger than the slice that was wanted - besides
	// which the alignment a float view needs is not something a read promises.
	const floats = new Float32Array(Math.floor(bytes.byteLength / 4));
	new Uint8Array(floats.buffer).set(bytes.subarray(0, floats.byteLength));
	return floats;
}

export function bytesOf(vectors: Float32Array): Uint8Array {
	return new Uint8Array(vectors.buffer, vectors.byteOffset, vectors.byteLength);
}
