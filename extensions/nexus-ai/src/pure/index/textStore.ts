/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The text of every chunk, kept so that changing one file does not mean reading the whole workspace
// again.
//
// This looks like it contradicts the rule that the index stores coordinates and never content, and
// it does not: nothing here is ever *quoted*. A passage handed to the model is read from the file as
// it is now, so it can never be stale. This is the input the lexical index was built from, kept
// because the alternative is worse in a way that shows.
//
// The alternative is re-reading. The inverted index is typed arrays and cannot have one document
// swapped out of it, so a file being saved means rebuilding it, and rebuilding it means having every
// chunk's text again. Without this, one keystroke's worth of change costs ten thousand file reads
// across the extension-host boundary. With it, it costs one.
//
// Bytes rather than strings, and that is the reason this is a class rather than a `string[]`. A
// JavaScript string is two bytes a character, so sixty megabytes of source held as strings is a
// hundred and twenty megabytes resident, next to the vectors and the postings. Held as UTF-8 it is
// sixty, and the only cost is decoding a chunk when something actually wants to read it.

const MAGIC = 0x3154584e; // 'NXT1', little-endian
const HEADER = 16;

export class TextStore {

	private readonly decoder = new TextDecoder();

	private constructor(
		private readonly bytes: Uint8Array,
		/** `count + 1` boundaries, so chunk `at` is `[offsets[at], offsets[at + 1])`. */
		private readonly offsets: Int32Array,
	) { }

	static of(texts: readonly string[]): TextStore {
		const encoder = new TextEncoder();
		const encoded = texts.map(one => encoder.encode(one));
		const offsets = new Int32Array(texts.length + 1);
		let total = 0;
		for (let at = 0; at < encoded.length; at++) {
			offsets[at] = total;
			total += encoded[at].length;
		}
		offsets[texts.length] = total;

		const bytes = new Uint8Array(total);
		for (let at = 0; at < encoded.length; at++) {
			bytes.set(encoded[at], offsets[at]);
		}
		return new TextStore(bytes, offsets);
	}

	get count(): number {
		return this.offsets.length - 1;
	}

	at(index: number): string {
		if (index < 0 || index >= this.count) {
			return '';
		}
		return this.decoder.decode(this.bytes.subarray(this.offsets[index], this.offsets[index + 1]));
	}

	all(): string[] {
		return Array.from({ length: this.count }, (_, at) => this.at(at));
	}

	serialize(): Uint8Array {
		const out = new Uint8Array(HEADER + this.offsets.byteLength + this.bytes.length);
		const view = new DataView(out.buffer);
		view.setUint32(0, MAGIC, true);
		view.setUint32(4, this.count, true);
		view.setUint32(8, this.bytes.length, true);
		view.setUint32(12, 0, true);
		new Int32Array(out.buffer, HEADER, this.offsets.length).set(this.offsets);
		out.set(this.bytes, HEADER + this.offsets.byteLength);
		return out;
	}

	/** Reads a store back, or says it could not. A truncated file is not a shorter store. */
	static parse(input: Uint8Array): TextStore | undefined {
		if (input.byteLength < HEADER) {
			return undefined;
		}
		const aligned = input.byteOffset % 4 === 0 ? input : new Uint8Array(input);
		const view = new DataView(aligned.buffer, aligned.byteOffset, aligned.byteLength);
		if (view.getUint32(0, true) !== MAGIC) {
			return undefined;
		}
		const count = view.getUint32(4, true);
		const length = view.getUint32(8, true);
		const offsetBytes = (count + 1) * 4;
		if (HEADER + offsetBytes + length !== aligned.byteLength) {
			return undefined;
		}
		const base = aligned.byteOffset + HEADER;
		const offsets = new Int32Array(aligned.buffer.slice(base, base + offsetBytes));
		if (offsets[count] !== length) {
			return undefined;
		}
		return new TextStore(aligned.subarray(HEADER + offsetBytes), offsets);
	}
}
