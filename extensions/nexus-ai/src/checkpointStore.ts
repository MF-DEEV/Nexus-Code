/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'crypto';
import * as vscode from 'vscode';
import {
	Checkpoint, Collapsed, FileSnapshot, Ledger, LEDGER_FORMAT, MOST_SNAPSHOT_BYTES, Omission, PRUNE,
	collapse, countChange, fromCheckpoint, inConversation, isEmpty, keyOf, ledgerFrom, newCheckpoint,
	omissionFor, prune, reachable, turnsIn, withAfter, withFirstTouch, withRenamed, withUndone,
} from './pure/checkpoints';

// Where the copies live.
//
// Not in workspace state. That store holds the last thirty conversations and is read whole on every
// write; putting the text of a file in it would make saving a conversation cost as much as the file
// is big, thirty times over. So the ledger - which is nothing but hashes, and stays in the tens of
// kilobytes - lives beside it, and the text lives in files named after their own hash.
//
// Content addressing is what stops this growing without bound: ten turns that touch the same
// unchanged file keep one copy of it between them, and a turn that changes a file back to what it
// was writes nothing at all.
//
// Two things here are ordering rather than logic, and both are the whole point of the feature.
// A copy is taken *before* the change and only on the first touch of a turn, or what gets put back
// is the middle of the turn rather than the start of it. And what the turn left behind is recorded
// *after* it lands, because that is what tells a file this turn wrote from one somebody has typed
// in since - which is the difference between an undo and losing an afternoon.

const FOLDER = 'checkpoints';
const INDEX = 'index.json';
const BLOBS = 'blobs';

/** How long the ledger waits after a change before it is written. One turn is many touches. */
const WRITE_AFTER_MS = 250;

/**
 * How long to keep watching a file after a change landed.
 *
 * `applyEdit` resolving does not mean the buffer has settled: a formatter, or another extension,
 * may write straight after us. Reading once would record a state the file is not in a moment later,
 * and every later restore would hold that file back for a reason that is not true. Anything slower
 * than this still ends in a hold, which is the safe direction.
 */
const SETTLE_MS = 150;

/** One checkpoint as the panel and the window list it. Hashes stay in here. */
export interface CheckpointFace {
	readonly turn: string;
	readonly title: string;
	readonly takenAt: number;
	readonly undoes?: string;
	readonly files: readonly { readonly path: string; readonly created?: boolean; readonly omitted?: Omission }[];
}

export class CheckpointStore {

	private ledger: Ledger = { version: LEDGER_FORMAT, root: '', checkpoints: [] };
	/** The hashes really on disk, so a restore can say "the copy is gone" instead of writing nothing. */
	private readonly blobs = new Set<string>();
	private writing: NodeJS.Timeout | undefined;
	private loaded = false;

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly rootOf: () => vscode.Uri | undefined = () => vscode.workspace.workspaceFolders?.[0]?.uri,
	) { }

	/** Whether anything can be kept at all. No folder, or no storage, and this is all off. */
	get keeping(): boolean {
		return this.loaded && !!this.context.storageUri && !!this.rootOf() && this.enabled;
	}

	private get enabled(): boolean {
		return vscode.workspace.getConfiguration('nexusAi').get<boolean>('checkpoints.enabled', true);
	}

	private get most(): number {
		return vscode.workspace.getConfiguration('nexusAi').get<number>('checkpoints.mostBytes', MOST_SNAPSHOT_BYTES);
	}

	/** Read once, at activation. Everything after this is answered from memory. */
	async load(): Promise<void> {
		const root = this.rootOf();
		const home = this.home();
		this.ledger = { version: LEDGER_FORMAT, root: root?.toString() ?? '', checkpoints: [] };
		this.loaded = true;
		if (!home || !root) {
			return;
		}
		try {
			const raw = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(home, INDEX));
			this.ledger = ledgerFrom(JSON.parse(Buffer.from(raw).toString('utf8')), root.toString());
		} catch {
			// No ledger, or one this version cannot read. Either way there is nothing to go back to,
			// which is exactly what an empty ledger says.
		}
		try {
			for (const [name] of await vscode.workspace.fs.readDirectory(vscode.Uri.joinPath(home, BLOBS))) {
				this.blobs.add(name);
			}
		} catch {
			// No copies yet.
		}
	}

	/**
	 * The header for a turn about to run. Nothing is written until a file is really touched: a
	 * question that changed nothing must not leave a checkpoint offering to put nothing back.
	 */
	begin(conversation: string, turn: string, title: string): void {
		if (!this.keeping || this.find(turn)) {
			return;
		}
		this.opening.set(turn, newCheckpoint(conversation, turn, title, Date.now()));
	}

	/** Checkpoints begun but not yet written down, because nothing has been touched in them. */
	private readonly opening = new Map<string, Checkpoint>();

	/**
	 * The text of this file as it is right now, kept where this turn has not kept it already.
	 *
	 * `text` is the read the caller has already done, so nothing is read twice; undefined means the
	 * file is not there, which is how a file the turn creates is recorded.
	 */
	async touch(turn: string, path: string, text: string | undefined): Promise<void> {
		if (!this.keeping) {
			return;
		}
		const held = this.find(turn) ?? this.opening.get(turn);
		if (!held || held.files.some(file => file.path === keyOf(path))) {
			return;
		}

		let snapshot: FileSnapshot = { path, created: true };
		if (text !== undefined) {
			const bytes = Buffer.byteLength(text, 'utf8');
			const omitted = omissionFor(text, bytes, this.most);
			snapshot = omitted ? { path, omitted, bytes } : { path, before: await this.keep(text), bytes };
		}
		this.put(withFirstTouch(held, snapshot));
	}

	/** What the turn left there. Asked for once the change has landed. */
	async settle(turn: string, path: string, uri: vscode.Uri): Promise<void> {
		if (!this.keeping || !this.find(turn)) {
			return;
		}
		await this.record(turn, path, uri);
		// Watched for a moment longer, because whoever formats on type has not run yet.
		const until = Date.now() + SETTLE_MS;
		const watching = vscode.workspace.onDidChangeTextDocument(event => {
			if (event.document.uri.toString() !== uri.toString()) {
				return;
			}
			if (Date.now() > until) {
				watching.dispose();
				return;
			}
			void this.record(turn, path, uri);
		});
		setTimeout(() => watching.dispose(), SETTLE_MS);
	}

	private async record(turn: string, path: string, uri: vscode.Uri): Promise<void> {
		const held = this.find(turn);
		if (!held) {
			return;
		}
		const file = held.files.find(one => one.path === keyOf(path));
		if (!file || file.omitted) {
			return;
		}
		const text = await this.textOf(uri);
		if (text === undefined) {
			// The change took the file away. Putting the turn back means writing it again.
			this.put({ ...held, files: held.files.map(one => one.path === keyOf(path) ? { ...one, after: undefined, wiped: true } : one) });
			return;
		}
		const before = file.before === undefined ? undefined : await this.textAt(file.before);
		this.put(withAfter(held, path, await this.keep(text), countChange(file.created ? undefined : before, text)));
	}

	/** A change the turn took back itself. There is nothing left for a restore to put back. */
	unsettle(turn: string, path: string): void {
		const held = this.find(turn);
		if (!held) {
			return;
		}
		const left = withUndone(held, path);
		if (isEmpty(left)) {
			this.forgetCheckpoint(turn);
			this.opening.set(turn, { ...left, files: [] });
			return;
		}
		this.put(left);
	}

	/** What may be gone back to in this conversation, oldest first. */
	list(conversation: string): readonly CheckpointFace[] {
		return inConversation(this.ledger, conversation).map(one => ({
			turn: one.turn,
			title: one.title,
			takenAt: one.takenAt,
			...(one.undoes ? { undoes: one.undoes } : {}),
			files: one.files.map(file => ({
				path: file.path,
				...(file.created ? { created: true } : {}),
				...(file.omitted ? { omitted: file.omitted } : {}),
			})),
		}));
	}

	/**
	 * One file taken out of every checkpoint of a conversation.
	 *
	 * This is Keep: not a revert of anything, but a decision that this file stays as it is. Without
	 * it, a file somebody has decided to keep goes on being offered for undo and goes on being
	 * refused, which reads as the feature being broken rather than as a decision being respected.
	 */
	keepFile(conversation: string, path: string): void {
		const wanted = keyOf(path);
		this.ledger = {
			...this.ledger,
			checkpoints: this.ledger.checkpoints
				.map(one => one.conversation === conversation ? { ...one, files: one.files.filter(file => file.path !== wanted) } : one)
				.filter(one => one.conversation !== conversation || !isEmpty(one)),
		};
		this.later();
	}

	/** Whether this turn has a checkpoint at all. */
	knows(turn: string): boolean {
		return !!this.find(turn);
	}

	/** This turn and everything after it, as one file list. */
	chainTo(conversation: string, turn: string): readonly Collapsed[] {
		return collapse(fromCheckpoint(this.ledger, conversation, turn));
	}

	/** The whole conversation, as one file list. The ways back are not questions and are not counted. */
	chainAll(conversation: string): readonly Collapsed[] {
		return collapse(turnsIn(this.ledger, conversation));
	}

	/** What one turn on its own did, for the row drawn on that answer. */
	chainOf(conversation: string, turn: string): readonly Collapsed[] {
		const found = inConversation(this.ledger, conversation).find(one => one.turn === turn);
		return found ? collapse([found]) : [];
	}

	/**
	 * Taken just before a restore, so the restore itself can be taken back.
	 *
	 * Redo is not a second mechanism: it is a checkpoint like any other, and going forward again is
	 * the same code as going back. `wanted` is what the restore is about to write, so this records
	 * the state it is about to leave behind as that checkpoint's `after`.
	 */
	async takeUndo(conversation: string, undoes: string, files: readonly { path: string; text: string | undefined; becomes: string | undefined }[]): Promise<string | undefined> {
		if (!this.keeping || files.length === 0) {
			return undefined;
		}
		const turn = `undo-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
		let held = newCheckpoint(conversation, turn, 'Before putting the files back', Date.now(), undoes);
		for (const file of files) {
			if (file.text === undefined) {
				// Not there before the restore either, so the restore made it: putting this back
				// means taking it away again.
				held = withFirstTouch(held, { path: file.path, created: true, after: file.becomes });
				continue;
			}
			const bytes = Buffer.byteLength(file.text, 'utf8');
			const omitted = omissionFor(file.text, bytes, this.most);
			held = withFirstTouch(held, omitted
				? { path: file.path, omitted, bytes }
				: {
					path: file.path,
					before: await this.keep(file.text),
					bytes,
					...(file.becomes === undefined ? { wiped: true } : { after: file.becomes }),
					...countChange(file.text, file.becomes === undefined ? undefined : await this.textAt(file.becomes)),
				});
		}
		if (isEmpty(held)) {
			return undefined;
		}
		this.put(held);
		return turn;
	}

	/** The text kept for one file, for a diff or for a restore. */
	async textAt(hash: string): Promise<string | undefined> {
		const home = this.home();
		if (!home || !this.blobs.has(hash)) {
			return undefined;
		}
		try {
			return Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(home, BLOBS, hash))).toString('utf8');
		} catch {
			this.blobs.delete(hash);
			return undefined;
		}
	}

	has(hash: string): boolean {
		return this.blobs.has(hash);
	}

	/** A file that has moved is still the file the checkpoint is about. */
	renamed(from: string, to: string): void {
		const moved = withRenamed(this.ledger, from, to);
		if (moved !== this.ledger) {
			this.ledger = moved;
			this.later();
		}
	}

	/** Everything a conversation kept, gone. */
	drop(conversation: string): void {
		this.ledger = { ...this.ledger, checkpoints: this.ledger.checkpoints.filter(one => one.conversation !== conversation) };
		this.later();
		void this.prune();
	}

	/** Caps applied, copies nobody refers to deleted. */
	async prune(): Promise<void> {
		if (!this.keeping) {
			return;
		}
		const { ledger, drop } = prune(this.ledger, PRUNE);
		this.ledger = ledger;
		const home = this.home();
		if (home) {
			for (const hash of drop) {
				this.blobs.delete(hash);
				try {
					await vscode.workspace.fs.delete(vscode.Uri.joinPath(home, BLOBS, hash));
				} catch {
					// Already gone, which is the state we were after.
				}
			}
			// A copy nothing in the ledger names is rubbish left by a turn that never landed.
			const held = reachable(this.ledger);
			for (const hash of [...this.blobs]) {
				if (!held.has(hash)) {
					this.blobs.delete(hash);
					try {
						await vscode.workspace.fs.delete(vscode.Uri.joinPath(home, BLOBS, hash));
					} catch {
						// As above.
					}
				}
			}
		}
		await this.flush();
	}

	/** The ledger written out. Debounced everywhere else; called outright on the way down. */
	async flush(): Promise<void> {
		if (this.writing) {
			clearTimeout(this.writing);
			this.writing = undefined;
		}
		const home = this.home();
		if (!home || !this.keeping) {
			return;
		}
		try {
			await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(home, BLOBS));
			// Written beside and moved into place, so a window that dies mid-write leaves the last
			// good ledger rather than half of a new one.
			const temporary = vscode.Uri.joinPath(home, `${INDEX}.tmp`);
			await vscode.workspace.fs.writeFile(temporary, Buffer.from(JSON.stringify(this.ledger), 'utf8'));
			await vscode.workspace.fs.rename(temporary, vscode.Uri.joinPath(home, INDEX), { overwrite: true });
		} catch {
			// Nothing can be kept. The feature goes quiet rather than interrupting the reader.
		}
	}

	dispose(): void {
		void this.flush();
	}

	// --- the parts nobody outside needs -------------------------------------------------------

	private home(): vscode.Uri | undefined {
		return this.context.storageUri ? vscode.Uri.joinPath(this.context.storageUri, FOLDER) : undefined;
	}

	private find(turn: string): Checkpoint | undefined {
		return this.ledger.checkpoints.find(one => one.turn === turn);
	}

	/**
	 * A checkpoint written down, whether it is new or being added to.
	 *
	 * Kept in the order they were taken, which is the order a restore walks and the order the list
	 * is read in. A checkpoint being added to keeps its place rather than moving to the end.
	 */
	private put(checkpoint: Checkpoint): void {
		this.opening.delete(checkpoint.turn);
		const at = this.ledger.checkpoints.findIndex(one => one.turn === checkpoint.turn);
		const checkpoints = [...this.ledger.checkpoints];
		if (at < 0) {
			checkpoints.push(checkpoint);
		} else {
			checkpoints[at] = checkpoint;
		}
		this.ledger = { ...this.ledger, checkpoints };
		this.later();
	}

	private forgetCheckpoint(turn: string): void {
		this.ledger = { ...this.ledger, checkpoints: this.ledger.checkpoints.filter(one => one.turn !== turn) };
		this.later();
	}

	private later(): void {
		if (this.writing) {
			clearTimeout(this.writing);
		}
		this.writing = setTimeout(() => {
			this.writing = undefined;
			void this.flush();
		}, WRITE_AFTER_MS);
	}

	/** The text put away under its own hash, and the hash. Writing it twice writes one file. */
	private async keep(text: string): Promise<string> {
		const hash = createHash('sha256').update(text, 'utf8').digest('hex');
		const home = this.home();
		if (!home || this.blobs.has(hash)) {
			return hash;
		}
		try {
			await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(home, BLOBS));
			await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(home, BLOBS, hash), Buffer.from(text, 'utf8'));
			this.blobs.add(hash);
		} catch {
			// The copy could not be kept. `has` will say so, and the restore will refuse rather
			// than write an empty file over somebody's work.
		}
		return hash;
	}

	/** The text as it is right now, unsaved changes included, or nothing for a file that is gone. */
	private async textOf(uri: vscode.Uri): Promise<string | undefined> {
		try {
			return (await vscode.workspace.openTextDocument(uri)).getText();
		} catch {
			return undefined;
		}
	}

	/** The hash of the text as it is right now, for deciding what a restore may touch. */
	async hashOf(uri: vscode.Uri): Promise<string | undefined> {
		const text = await this.textOf(uri);
		return text === undefined ? undefined : createHash('sha256').update(text, 'utf8').digest('hex');
	}

	/** The text as it is right now, for a checkpoint that has to be taken before a restore. */
	async currentText(uri: vscode.Uri): Promise<string | undefined> {
		return this.textOf(uri);
	}
}
