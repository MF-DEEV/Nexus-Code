/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { fileURLToPath } from 'url';

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MASTER = 'resources/nexus/nexus-icon-1024.png';

const INK_BLACK_POINT = 32;
const INK_WHITE_POINT = 240;

/**
 * How far a downscaled cell is lifted towards the strongest ink in it, as an exponent on its own
 * coverage. The artwork is line work whose strokes run about 5px wide at 1024, which is a twelfth
 * of a pixel at 16: averaged, the whole mark came out below 145 of 255 with half its pixels under
 * 64, and a stroke that alternates between the two reads as a dashed line rather than a drawn one.
 * A cell that is solid already sits at its own peak and does not move; only the slivers come up.
 */
const INK_LIFT = 0.3;

/**
 * The mark the workbench paints where it has 16px to paint it in - the title bar. The one in
 * code-icon.svg is 256px, which is right for the 148px it is drawn at on the welcome page and wrong
 * for the title bar: the browser averages that artwork down to 16 the same way this script used to,
 * and the strokes come back at 147 of 255 with a mean of 22. Rendered here instead, through the
 * same ink lift the shell icons get, they come back at full ink. It is written at twice the size it
 * is drawn at so a display that asks for two device pixels per css pixel gets them; that downscale
 * costs a third of the ink and still leaves three times what the 256px artwork arrives with.
 */
const SMALL_MARK = 32;

const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
const ICNS_ENTRIES: [string, number][] = [
	['ic11', 32], ['ic12', 64], ['ic07', 128], ['ic13', 256],
	['ic08', 256], ['ic14', 512], ['ic09', 512], ['ic10', 1024],
];

export interface Coverage {
	readonly width: number;
	readonly height: number;
	readonly alpha: Uint8Array;
}

function readChunks(bytes: Buffer): { type: string; data: Buffer }[] {
	const chunks: { type: string; data: Buffer }[] = [];
	let at = 8;
	while (at + 8 <= bytes.length) {
		const length = bytes.readUInt32BE(at);
		chunks.push({ type: bytes.toString('ascii', at + 4, at + 8), data: bytes.subarray(at + 8, at + 8 + length) });
		at += 12 + length;
	}
	return chunks;
}

function unfilter(raw: Buffer, width: number, height: number, bytesPerPixel: number): Buffer {
	const stride = width * bytesPerPixel;
	const out = Buffer.alloc(height * stride);
	let at = 0;
	for (let y = 0; y < height; y++) {
		const filter = raw[at++];
		const line = raw.subarray(at, at + stride);
		at += stride;
		const target = out.subarray(y * stride, (y + 1) * stride);
		const previous = y > 0 ? out.subarray((y - 1) * stride, y * stride) : Buffer.alloc(stride);
		for (let x = 0; x < stride; x++) {
			const a = x >= bytesPerPixel ? target[x - bytesPerPixel] : 0;
			const b = previous[x];
			const c = x >= bytesPerPixel ? previous[x - bytesPerPixel] : 0;
			let value = line[x];
			if (filter === 1) { value += a; }
			else if (filter === 2) { value += b; }
			else if (filter === 3) { value += (a + b) >> 1; }
			else if (filter === 4) {
				const p = a + b - c;
				const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
				value += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
			}
			target[x] = value & 0xff;
		}
	}
	return out;
}

export interface Rgba {
	readonly width: number;
	readonly height: number;
	readonly pixels: Buffer;
}

export function decodeRgba(png: Buffer): Rgba {
	const chunks = readChunks(png);
	const header = chunks.find(chunk => chunk.type === 'IHDR')?.data;
	if (!header) {
		throw new Error('not a png (no IHDR)');
	}
	const width = header.readUInt32BE(0);
	const height = header.readUInt32BE(4);
	if (header[8] !== 8 || header[9] !== 6) {
		throw new Error(`expected an 8-bit RGBA png, got depth ${header[8]} colour type ${header[9]}`);
	}
	const pixels = unfilter(zlib.inflateSync(Buffer.concat(chunks.filter(chunk => chunk.type === 'IDAT').map(chunk => chunk.data))), width, height, 4);
	return { width, height, pixels };
}

/**
 * Where the ink is, as coverage.
 *
 * The artwork arrived as white line work on an opaque black tile, so the coverage has to be read
 * off the luminance. An image that already carries alpha has already been through that and its
 * alpha is the answer: reading its luminance a second time treats white-on-clear as ink at 107%,
 * which clips, and the strokes lose their antialiasing a little more on every run. This script
 * writes its own master, so that second run is just running it twice.
 */
export function inkCoverage(png: Buffer): Coverage {
	const { width, height, pixels } = decodeRgba(png);
	const alpha = new Uint8Array(width * height);

	for (let at = 3; at < pixels.length; at += 4) {
		if (pixels[at] !== 255) {
			for (let index = 0; index < alpha.length; index++) {
				alpha[index] = pixels[index * 4 + 3];
			}
			return { width, height, alpha };
		}
	}

	const span = INK_WHITE_POINT - INK_BLACK_POINT;
	for (let index = 0; index < alpha.length; index++) {
		const at = index * 4;
		const luma = 0.2126 * pixels[at] + 0.7152 * pixels[at + 1] + 0.0722 * pixels[at + 2];
		const level = ((luma - INK_BLACK_POINT) / span) * (pixels[at + 3] / 255);
		alpha[index] = Math.max(0, Math.min(255, Math.round(level * 255)));
	}
	return { width, height, alpha };
}

export function peakOf(coverage: Coverage): number {
	let peak = 0;
	for (const alpha of coverage.alpha) {
		if (alpha > peak) {
			peak = alpha;
		}
	}
	return peak;
}

function sample(source: Coverage, size: number, lift: number): Coverage {
	const alpha = new Uint8Array(size * size);
	const scaleX = source.width / size;
	const scaleY = source.height / size;
	for (let y = 0; y < size; y++) {
		const fromY = Math.floor(y * scaleY);
		const toY = Math.max(fromY + 1, Math.floor((y + 1) * scaleY));
		for (let x = 0; x < size; x++) {
			const fromX = Math.floor(x * scaleX);
			const toX = Math.max(fromX + 1, Math.floor((x + 1) * scaleX));
			let total = 0;
			let count = 0;
			let peak = 0;
			for (let sy = fromY; sy < toY && sy < source.height; sy++) {
				for (let sx = fromX; sx < toX && sx < source.width; sx++) {
					const here = source.alpha[sy * source.width + sx];
					total += here;
					count++;
					if (here > peak) {
						peak = here;
					}
				}
			}
			if (count === 0 || peak === 0) {
				continue;
			}
			const average = total / count;
			alpha[y * size + x] = lift === 1 ? Math.round(average) : Math.round(peak * Math.pow(average / peak, lift));
		}
	}
	return { width: size, height: size, alpha };
}

/**
 * Averaging is right while a stroke still covers a whole pixel, and is what washes the mark out
 * once it does not. Which of the two has happened is not guessed at from the size: it is read off
 * the averaged image, which keeps a fully opaque pixel for as long as the artwork survives being
 * averaged at all. Below that the cells are lifted and the result is scaled back up to full ink,
 * so every icon this writes has somewhere that is properly white rather than a grey approximation.
 */
export function resample(source: Coverage, size: number): Coverage {
	const averaged = sample(source, size, 1);
	if (peakOf(averaged) === 255) {
		return averaged;
	}

	const lifted = sample(source, size, INK_LIFT);
	const strongest = peakOf(lifted);
	if (strongest === 0) {
		return lifted;
	}

	const gain = 255 / strongest;
	for (let index = 0; index < lifted.alpha.length; index++) {
		lifted.alpha[index] = Math.min(255, Math.round(lifted.alpha[index] * gain));
	}
	return lifted;
}

function crc32(bytes: Buffer): number {
	let crc = 0xffffffff;
	for (const byte of bytes) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit++) {
			crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
		}
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length);
	const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
	const checksum = Buffer.alloc(4);
	checksum.writeUInt32BE(crc32(body));
	return Buffer.concat([length, body, checksum]);
}

export function encodePng(coverage: Coverage): Buffer {
	const { width, height, alpha } = coverage;
	const stride = width * 4;
	const raw = Buffer.alloc(height * (stride + 1));
	for (let y = 0; y < height; y++) {
		const rowAt = y * (stride + 1);
		raw[rowAt] = 1;
		for (let x = 0; x < width; x++) {
			const at = rowAt + 1 + x * 4;
			raw[at] = x === 0 ? 255 : 0;
			raw[at + 1] = x === 0 ? 255 : 0;
			raw[at + 2] = x === 0 ? 255 : 0;
			raw[at + 3] = (alpha[y * width + x] - (x === 0 ? 0 : alpha[y * width + x - 1])) & 0xff;
		}
	}

	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header[8] = 8;
	header[9] = 6;
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk('IHDR', header),
		pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
		pngChunk('IEND', Buffer.alloc(0)),
	]);
}

export function encodeIco(images: { size: number; png: Buffer }[]): Buffer {
	const header = Buffer.alloc(6);
	header.writeUInt16LE(0, 0);
	header.writeUInt16LE(1, 2);
	header.writeUInt16LE(images.length, 4);

	const directory = Buffer.alloc(16 * images.length);
	let offset = header.length + directory.length;
	images.forEach((image, index) => {
		const at = 16 * index;
		directory[at] = image.size >= 256 ? 0 : image.size;
		directory[at + 1] = image.size >= 256 ? 0 : image.size;
		directory.writeUInt16LE(1, at + 4);
		directory.writeUInt16LE(32, at + 6);
		directory.writeUInt32LE(image.png.length, at + 8);
		directory.writeUInt32LE(offset, at + 12);
		offset += image.png.length;
	});

	return Buffer.concat([header, directory, ...images.map(image => image.png)]);
}

export function encodeIcns(entries: { type: string; png: Buffer }[]): Buffer {
	const blocks = entries.map(entry => {
		const head = Buffer.alloc(8);
		head.write(entry.type, 0, 'ascii');
		head.writeUInt32BE(entry.png.length + 8, 4);
		return Buffer.concat([head, entry.png]);
	});
	const body = Buffer.concat(blocks);
	const head = Buffer.alloc(8);
	head.write('icns', 0, 'ascii');
	head.writeUInt32BE(body.length + 8, 4);
	return Buffer.concat([head, body]);
}

/**
 * The mark as one file the workbench can paint. It is wrapped in an svg rather than written as a
 * png because it is used as a css mask and the colour comes from a theme token, not from the file:
 * a watermark baked in one colour is a watermark that is invisible in one theme out of four.
 */
export function markAsSvg(size: number, png: Buffer): string {
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}"><title>Nexus Code</title><image width="${size}" height="${size}" href="data:image/png;base64,${png.toString('base64')}"/></svg>\n`;
}

function write(relativePath: string, bytes: Buffer): void {
	const file = path.join(REPO_ROOT, relativePath);
	fs.writeFileSync(file, bytes);
	console.log(`  ${relativePath} (${(bytes.length / 1024).toFixed(1)} kB)`);
}

function main(): void {
	const master = inkCoverage(fs.readFileSync(path.join(REPO_ROOT, MASTER)));
	const sized = new Map<number, Buffer>();
	const pngFor = (size: number): Buffer => {
		if (!sized.has(size)) {
			sized.set(size, encodePng(size === master.width ? master : resample(master, size)));
		}
		return sized.get(size)!;
	};

	console.log(`Building icons from ${MASTER} (${master.width}x${master.height}):`);
	write(MASTER, pngFor(master.width));
	write('resources/win32/code.ico', encodeIco(ICO_SIZES.map(size => ({ size, png: pngFor(size) }))));
	write('resources/server/favicon.ico', encodeIco(ICO_SIZES.map(size => ({ size, png: pngFor(size) }))));
	write('resources/win32/code_70x70.png', pngFor(70));
	write('resources/win32/code_150x150.png', pngFor(150));
	write('resources/linux/code.png', pngFor(256));
	write('resources/server/code-192.png', pngFor(192));
	write('resources/server/code-512.png', pngFor(512));
	write('resources/darwin/code.icns', encodeIcns(ICNS_ENTRIES.map(([type, size]) => ({ type, png: pngFor(size) }))));
	write('src/vs/workbench/browser/parts/editor/media/nexus-letterpress.svg', Buffer.from(markAsSvg(512, pngFor(512)), 'utf8'));
	write('src/vs/workbench/browser/media/code-icon-small.svg', Buffer.from(markAsSvg(SMALL_MARK, pngFor(SMALL_MARK)), 'utf8'));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
	main();
}
