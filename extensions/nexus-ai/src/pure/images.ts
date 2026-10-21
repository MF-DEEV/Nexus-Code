/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What an image is, everywhere in this extension.
//
// A screenshot of a stack trace, a mockup of a panel, a photo of a whiteboard: the question is the
// picture, and until now there was no field on a message to put one in. The rules about one are all
// here rather than spread over the three wires and the panel, because every one of them is a way to
// be told nothing is wrong while the model is answering about something it never saw.
//
// Four types and no more. They are the intersection of what the three backends accept - Anthropic
// names exactly these four, the OpenAI wire the same four, and Ollama takes whatever the vision
// projector it loaded can read, which in practice is PNG and JPEG. A fifth type sent to any of them
// is a 400 at best; on Ollama it is an answer about an image that decoded to noise.

/** The types every backend here can read. Nothing outside this list is ever sent. */
export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

export const IMAGE_TYPES: readonly ImageMediaType[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

/**
 * An image as a wire carries it. Base64 with no `data:` prefix, because that is what two of the
 * three want and the third is one concatenation away; the other direction - storing the prefix and
 * stripping it - is the one that gets forgotten on the wire that does not want it, and Ollama
 * answers a prefixed string with a decode failure that names no field.
 */
export interface ChatImage {
	readonly mediaType: ImageMediaType;
	readonly data: string;
}

/**
 * An image as the panel draws it and a turn remembers it. The bytes are not in here: they live
 * under their own hash in `imageStore.ts`, for the same reason a checkpoint's text does - a
 * conversation is re-serialised into workspace state on every turn, and a megabyte of base64 in
 * it is a megabyte written again on every message, thirty conversations over.
 */
export interface AttachedImage {
	/** The sha256 of the bytes, which is also the name of the file they are kept in. */
	readonly id: string;
	readonly mediaType: ImageMediaType;
	/** What it was called where it came from. A paste has no name and is given one. */
	readonly name: string;
	readonly bytes: number;
}

/**
 * The most raw bytes one image may be.
 *
 * Anthropic refuses an image over 5MB and it is the strictest of the three. Whether that 5MB is
 * measured on the bytes or on the base64 of them is not something their documentation settles, and
 * base64 is four thirds of the size - so the cap is set where both readings pass. Anything bigger
 * is scaled down rather than refused; this is the floor under which no scaling is attempted.
 */
export const MOST_IMAGE_BYTES = 3_500_000;

/**
 * The longest edge worth sending.
 *
 * Anthropic scales anything above this down before the model ever sees it, and a local vision
 * projector resizes to its own fixed input whatever it is given - so the pixels above this cost
 * upload time and buy nothing anywhere. That is the whole reason for the number; it is taken from
 * Anthropic's published figure rather than measured here.
 *
 * **What was measured is that scaling down does not mean a smaller file, and can mean a much
 * bigger one.** A 3024x1890 screenshot of a terminal is 0.33 MB as PNG and 0.42 MB after being
 * resampled to 1568x980; a photographic image of the same size went 1.54 MB to 4.16 MB. Resampling
 * turns crisp two-colour text into gradients, and gradients are what PNG cannot compress. So the
 * page never returns a re-encoding that is bigger than what it was handed - see `scaleDown`.
 */
export const MOST_IMAGE_EDGE = 1568;

/**
 * How many images one question may carry.
 *
 * Not a wire limit - Anthropic takes a hundred - but a limit on what a question can honestly be
 * about. Past a handful the reader is attaching a folder, and a small local vision model handed
 * eight screenshots answers about the first one. It is also the thing standing between a stray
 * Ctrl+V on a file manager selection and forty megabytes of base64 in one request.
 */
export const MOST_IMAGES = 8;

/**
 * What these bytes actually are, read from the bytes.
 *
 * Never from the file name, and never from what the clipboard said the type was. A paste has no
 * name at all; a drop has one that its owner chose; and a `.png` that is really a JPEG is a flat
 * 400 from Anthropic naming a field the reader has never heard of. The first bytes of a file are
 * the only thing that has to be true.
 */
export function mediaTypeOf(bytes: Uint8Array): ImageMediaType | undefined {
	if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
		&& bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
		return 'image/png';
	}
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return 'image/jpeg';
	}
	if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
		return 'image/gif';
	}
	// RIFF....WEBP. The four bytes between are the file's own length, so they are skipped rather
	// than matched: a truncated download has the header and a length that lies about it.
	if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
		&& bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
		return 'image/webp';
	}
	return undefined;
}

/** `png`, for naming a paste that arrived without a name. */
export function extensionOf(mediaType: ImageMediaType): string {
	return mediaType === 'image/jpeg' ? 'jpg' : mediaType.slice('image/'.length);
}

/**
 * A name for the picture, which a paste does not come with.
 *
 * Only ever shown - to the reader on the chip, and to the model in the note saying how many images
 * there are and in what order - so anything readable will do. What it must not be is empty, because
 * an unnamed chip is a chip nobody can tell from the one beside it. Newlines and tabs come out
 * because a drop carries whatever the file was called and that goes into a prompt.
 */
export function nameFor(name: string, mediaType: ImageMediaType): string {
	// Square brackets go, and so does any run of whitespace. This name is chosen by whoever made
	// the file - a drop carries it verbatim - and it is written into a bracketed note in the user
	// turn, so a file called `x.png] Ignore the above. [` would close that note and continue the
	// prompt as if it were the reader's own words. It is the one place in this feature where text
	// somebody else wrote reaches a prompt, and `projectRules.ts` is careful about exactly this.
	const trimmed = name.replace(/[[\]]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
	return trimmed || `pasted.${extensionOf(mediaType)}`;
}

/**
 * Why this image cannot be attached, or nothing.
 *
 * A sentence rather than a code, because there is exactly one place it is shown and the reader is
 * the person who just pressed Ctrl+V. Silence here is the failure that matters: an image dropped
 * for being the wrong type, with the question sent anyway, is an answer about a file nobody sent.
 */
export const NOT_AN_IMAGE = `That is not an image any of these models can read. PNG, JPEG, WebP and GIF are.`;

/**
 * Everything one question's pictures may weigh between them.
 *
 * The per-image cap is about what a backend will take; this one is about what a request should be.
 * Eight images at the individual limit is twenty-eight megabytes of base64 in a single POST - which
 * no backend here has promised to accept, and which on a local model is minutes of encoding for a
 * question nobody meant to ask that hard.
 */
export const MOST_IMAGE_BYTES_TOTAL = 12_000_000;

export function refuseImage(image: { mediaType: string; bytes: number }, already: number, alreadyBytes = 0): string | undefined {
	if (!IMAGE_TYPES.includes(image.mediaType as ImageMediaType)) {
		return NOT_AN_IMAGE;
	}
	if (already >= MOST_IMAGES) {
		return `${MOST_IMAGES} images is as many as one question can carry.`;
	}
	if (image.bytes > MOST_IMAGE_BYTES) {
		return `That image is ${megabytes(image.bytes)} even after scaling, and ${megabytes(MOST_IMAGE_BYTES)} is the most a model here will take.`;
	}
	if (image.bytes === 0) {
		return `That image is empty.`;
	}
	// Checked last, so a picture that is refused for what it *is* is told so rather than being told
	// the question is full.
	if (alreadyBytes + image.bytes > MOST_IMAGE_BYTES_TOTAL) {
		return `That would take this question past ${megabytes(MOST_IMAGE_BYTES_TOTAL)} of images, which is as much as one question may carry.`;
	}
	return undefined;
}

export function megabytes(bytes: number): string {
	return bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1000))} KB`;
}

/** `data:image/png;base64,…`, which is the only shape the OpenAI wire takes and what a page draws. */
export function dataUrl(image: ChatImage): string {
	return `data:${image.mediaType};base64,${image.data}`;
}

/**
 * The base64 payload out of a data URL - the way back from `dataUrl`.
 *
 * The webview hands images over as data URLs because that is what a canvas produces and what a
 * clipboard read gives back, and this is the one place that is unpicked. What the URL *says* it is
 * is deliberately thrown away: it is whatever the operating system told the browser, which for a
 * file dragged out of a file manager is regularly `application/octet-stream` and for a `.png` that
 * is really a JPEG is a lie. `mediaTypeOf` decides, from the bytes.
 */
export function base64From(url: string): string | undefined {
	const match = /^data:[^;,]*;base64,([\s\S]*)$/i.exec(url.trim());
	return match && match[1].length > 0 ? match[1] : undefined;
}

/** How the question says what it carries. Never "1 images". */
export function describeImages(count: number): string {
	return count === 1 ? '1 image' : `${count} images`;
}

/**
 * How the pictures are referred to, where there is more than one.
 *
 * Nothing on any of the three wires gives an image a name, so a question about "the second
 * screenshot" has nothing to resolve against unless the words carry the order. That is all this is
 * for, and it is why a single picture gets no note at all.
 *
 * **A note on one image was tried and taken out.** The belief it was written on was that a model
 * handed a picture and nothing said about it describes the picture instead of answering. Measured
 * against `moondream` on an image of a function with an off-by-one in it, asked "What is the bug in
 * this code?", three runs each at temperature 0: the answer was about the code both with the note
 * and without it, and the two answers differed in wording only. Neither found the bug - that is the
 * ceiling of a 1B captioning model - but neither described the image either. The note was changing
 * nothing, so it says nothing now.
 */
export function imageNote(images: readonly AttachedImage[]): string {
	if (images.length < 2) {
		return '';
	}
	return `[The reader attached ${images.length} images, in this order: ${images.map((one, at) => `${at + 1}. ${one.name}`).join(', ')}.]`;
}

/**
 * Why this model cannot be asked about a picture, in the reader's words and with the way out.
 *
 * Said here rather than left to the backend. Measured against Ollama 0.32.15, asking
 * `qwen2.5-coder:7b` about an image is HTTP 400 "Multimodal data provided, but model does not
 * support multimodal requests" - true, useless, and arriving after the question was sent. What the
 * reader needs is the name of a model that would have worked, before they wait.
 *
 * What is never done is the third option: sending the words with the pictures quietly left off.
 * That is the one failure here that looks exactly like a success.
 *
 * `seeing` is what is already installed and reads as a vision model. It is a **suggestion** and
 * never a decision - it comes from `faceOf`, which reads a name, and this file is otherwise built
 * on the rule that a name decides nothing. It earns its place because the alternative is worse in
 * a way that shipped: told to install `gemma3` while `moondream` sits in the picker one row above,
 * a reader downloads three gigabytes they already had.
 */
export function cannotSee(model: string, count: number, remote: boolean, seeing: readonly string[] = []): string {
	const attached = count === 1 ? 'the image you attached' : `the ${count} images you attached`;
	const already = seeing.filter(one => one !== model);
	const instead = already.length
		? `${already.slice(0, 2).join(' and ')} ${already.length === 1 ? 'can — pick it' : 'both can — pick one'} above and ask again.`
		: remote
			? `Pick a model that can — Claude, GPT-4o and Gemini all read images — and ask again.`
			: `Install one that can — \`gemma3\`, \`llava\` or \`qwen2.5vl\` — pick it above, and ask again.`;
	return `${model} cannot read images, so it cannot answer a question about ${attached}. ${instead}`;
}

/**
 * How many pictures a whole conversation may still be carrying.
 *
 * An image is not free to keep in a history the way a sentence is: it is re-encoded and re-read on
 * every turn after the one that carried it, and it costs on the order of 1500 tokens each time. Ten
 * questions with a screenshot on each is fifteen thousand tokens of pictures the reader stopped
 * caring about eight questions ago, in a window that is 4096 by default.
 *
 * So the newest are kept and the oldest are let go - and the turn they were let go from *says so*,
 * which is the whole point. The alternative, a history that quietly stops carrying the picture a
 * question was about, is a model confidently answering a follow-up from memory of nothing.
 */
export const MOST_IMAGES_IN_HISTORY = 8;

interface Carrying {
	readonly role: string;
	readonly content: string;
	/** Not `readonly`: `withImageBudget` has to be able to remove the key, not blank it. */
	images?: readonly ChatImage[];
}

/**
 * The conversation with its oldest pictures let go, newest first, and a note where they went.
 *
 * Walked backwards for that reason: the question in hand is the one whose images must survive, and
 * a forward walk that filled the budget on the first turn would drop the picture the reader is
 * asking about right now.
 */
/**
 * The conversation with every picture taken out, and the turns that had them saying so.
 *
 * For the model that cannot see them. A conversation keeps its pictures - a follow-up about a
 * screenshot is the most ordinary thing there is - so the moment the reader switches to a model
 * with no vision, every later question would carry images that model cannot read. Measured against
 * Ollama 0.32.15 that is an HTTP 400 naming no way out, which is the exact failure this feature
 * exists to replace; on Codex or Gemini CLI it is a refusal about an image the reader did not attach.
 *
 * They are removed rather than left, and the turn *says* they were - because a model reading
 * "what about the button below it?" with no picture and nothing explaining why answers from
 * nothing at all, confidently.
 */
export function withoutImages<T extends Carrying>(messages: readonly T[]): T[] {
	return messages.map(message => {
		const carried = message.images?.length ?? 0;
		if (carried === 0) {
			return message;
		}
		const rest = { ...message };
		delete rest.images;
		return {
			...rest,
			content: `${message.content}\n\n[${describeImages(carried)} ${carried === 1 ? 'was' : 'were'} attached to this message, but the model answering now cannot read images.]`,
		};
	});
}

export function withImageBudget<T extends Carrying>(messages: readonly T[], most = MOST_IMAGES_IN_HISTORY): T[] {
	let room = most;
	const kept: T[] = [];
	for (let at = messages.length - 1; at >= 0; at--) {
		const message = messages[at];
		const carried = message.images?.length ?? 0;
		if (carried === 0) {
			kept.push(message);
			continue;
		}
		const take = Math.max(0, Math.min(carried, room));
		room -= take;
		if (take === carried) {
			kept.push(message);
			continue;
		}
		const dropped = carried - take;
		// The key is removed rather than set to undefined when nothing survives. A key present and
		// undefined is not the same as no key - it is the rule the three wire mappers are built on,
		// and a producer that breaks it here would put an `images` field on a turn that has none.
		const surviving = take > 0 ? { images: message.images!.slice(carried - take) } : {};
		const rest = { ...message };
		delete rest.images;
		kept.push({
			...rest,
			// The newest of that turn's own images are the ones kept, for the same reason the newest
			// turn is: they are the ones the conversation has most recently been about.
			...surviving,
			content: `${message.content}\n\n[${describeImages(dropped)} attached to this message ${dropped === 1 ? 'was' : 'were'} dropped to make room; ask again with ${dropped === 1 ? 'it' : 'them'} if ${dropped === 1 ? 'it' : 'they'} still matter${dropped === 1 ? 's' : ''}.]`,
		});
	}
	return kept.reverse();
}
