/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'crypto';
import * as vscode from 'vscode';
import { AttachedImage, ChatImage, nameFor } from './pure/images';

// Where a picture that was asked about lives.
//
// Not in workspace state, and the reason is the one `checkpointStore.ts` gives about file text: that
// store holds the last thirty conversations and is read and written whole on every turn, so a
// megabyte of base64 in it is a megabyte re-serialised on every message after the one that carried
// it. So the conversation keeps a name, a type and a hash, and the bytes live in a file named after
// their own hash - which also means a reader who pastes the same screenshot into three questions
// has one copy of it on disk.
//
// It is the same shape as the checkpoint blobs and deliberately not the same folder: an image
// belongs to a question and a checkpoint belongs to a change, and the two are pruned by different
// rules. Sharing the folder would have `prune` deleting the picture out from under a conversation
// somebody can still scroll back to.

const FOLDER = 'images';

/**
 * Kept until nothing refers to them.
 *
 * A conversation dropped from the remembered thirty takes its pictures with it, and that sweep is
 * what stops this growing for the life of the install. It is run on activation rather than on every
 * write, because it costs a directory listing and there is no hurry: the cost of a stale blob is
 * disk, and the cost of deleting a live one is a question whose picture is gone.
 */
export class ImageStore {

	/** The hashes really on disk, so the panel can say "that copy is gone" rather than draw nothing. */
	private readonly kept = new Set<string>();
	private loaded = false;

	constructor(private readonly context: vscode.ExtensionContext) { }

	get keeping(): boolean {
		return !!this.home();
	}

	/** Read once, at activation. Everything after is answered from memory. */
	async load(): Promise<void> {
		const home = this.home();
		this.loaded = true;
		this.kept.clear();
		if (!home) {
			return;
		}
		try {
			for (const [name, kind] of await vscode.workspace.fs.readDirectory(home)) {
				if (kind === vscode.FileType.File) {
					this.kept.add(name);
				}
			}
		} catch {
			// Nothing kept yet, which is what a fresh workspace looks like.
		}
	}

	has(id: string): boolean {
		return this.kept.has(id);
	}

	/**
	 * Puts an image away and answers with what a turn should remember about it.
	 *
	 * The id is the hash of the bytes, so the same screenshot pasted twice is one file. The name is
	 * only ever shown to a person and to the model; nothing is ever looked up by it, which is what
	 * makes it safe to accept whatever a drag from a file manager brought along.
	 */
	/**
	 * What this picture would be filed as, written nowhere.
	 *
	 * Split out of `keep` so a caller can settle whether it already has this picture, and whether it
	 * is allowed another one at all, *before* anything reaches the disk - otherwise every image that
	 * is then refused for being too big or one too many has already left a blob behind, and the
	 * sweep that would collect it has already run for this session.
	 */
	idFor(image: ChatImage): string {
		return createHash('sha256').update(Buffer.from(image.data, 'base64')).digest('hex');
	}

	async keep(image: ChatImage, name: string): Promise<AttachedImage> {
		const bytes = Buffer.from(image.data, 'base64');
		const id = this.idFor(image);
		const home = this.home();
		if (home && !this.kept.has(id)) {
			try {
				await vscode.workspace.fs.createDirectory(home);
				await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(home, id), bytes);
				this.kept.add(id);
			} catch {
				// It could not be kept. The question still goes out with the picture on it - the
				// bytes are in hand - and only a conversation reopened tomorrow is the poorer.
			}
		}
		return { id, mediaType: image.mediaType, name: nameFor(name, image.mediaType), bytes: bytes.length };
	}

	/** The bytes back, for sending the question again or for drawing the thumbnail on it. */
	async read(image: AttachedImage): Promise<ChatImage | undefined> {
		const home = this.home();
		if (!home || !this.kept.has(image.id)) {
			return undefined;
		}
		try {
			const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(home, image.id));
			return { mediaType: image.mediaType, data: Buffer.from(bytes).toString('base64') };
		} catch {
			// Not forgotten. The folder is listed once per session, so nothing would ever put this
			// id back - and one locked file, one antivirus scan, one EMFILE would mark that picture
			// gone for the life of the window and short-circuit every later read before it tried.
			// The same rule `/api/show` keeps: a read that failed has not answered anything.
			return undefined;
		}
	}

	/**
	 * Everything the given conversations still refer to, and nothing else.
	 *
	 * Called with the ids of every image on every remembered turn. An empty set is taken at face
	 * value and clears the folder: there is exactly one caller, it walks the whole store of
	 * conversations, and a reader who cleared their history meant it.
	 */
	async sweep(held: ReadonlySet<string>): Promise<void> {
		const home = this.home();
		if (!home || !this.loaded) {
			return;
		}
		for (const id of [...this.kept]) {
			if (held.has(id)) {
				continue;
			}
			this.kept.delete(id);
			try {
				await vscode.workspace.fs.delete(vscode.Uri.joinPath(home, id));
			} catch {
				// Gone already, or unreachable. Either way it is not in `kept` any more.
			}
		}
	}

	private home(): vscode.Uri | undefined {
		return this.context.storageUri ? vscode.Uri.joinPath(this.context.storageUri, FOLDER) : undefined;
	}
}
