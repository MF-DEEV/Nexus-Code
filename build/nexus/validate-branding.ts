/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Guards the Nexus Code branding assets. Two failures already happened by hand: an .ico whose
// directory pointed past the end of the file (every entry silently empty), and an in-app icon
// carrying an opaque tile that clashed with the workbench background.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { decodeRgba } from './build-icons.ts';

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const EXPECTED_ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];

const MIN_TRANSPARENT_RATIO = 0.4;

const TRANSPARENT_ASSETS = [
	'resources/nexus/nexus-icon-1024.png',
	'resources/win32/code_70x70.png',
	'resources/win32/code_150x150.png',
	'resources/linux/code.png',
	'resources/server/code-192.png',
	'resources/server/code-512.png',
];

const REQUIRED_ASSETS = [
	'resources/win32/code.ico',
	'resources/win32/code_70x70.png',
	'resources/win32/code_150x150.png',
	'resources/linux/code.png',
	'resources/server/favicon.ico',
	'resources/server/code-192.png',
	'resources/server/code-512.png',
	'resources/darwin/code.icns',
	'resources/nexus/nexus-logo-source.png',
	'src/vs/workbench/browser/media/code-icon.svg',
];

export interface IIcoEntry {
	readonly width: number;
	readonly height: number;
	readonly length: number;
	readonly offset: number;
	readonly isPng: boolean;
}

/** Parses an .ico directory. Throws when the container is malformed or truncated. */
export function parseIco(bytes: Buffer): IIcoEntry[] {
	if (bytes.length < 6) {
		throw new Error('file is too short to hold an icon directory');
	}
	if (bytes.readUInt16LE(0) !== 0 || bytes.readUInt16LE(2) !== 1) {
		throw new Error('not an icon file (bad reserved/type header)');
	}

	const count = bytes.readUInt16LE(4);
	if (count === 0) {
		throw new Error('icon directory is empty');
	}

	const entries: IIcoEntry[] = [];
	for (let index = 0; index < count; index++) {
		const at = 6 + 16 * index;
		if (at + 16 > bytes.length) {
			throw new Error(`icon directory entry ${index} is outside the file`);
		}
		const length = bytes.readUInt32LE(at + 8);
		const offset = bytes.readUInt32LE(at + 12);
		if (length === 0) {
			throw new Error(`icon entry ${index} is empty`);
		}
		if (offset + length > bytes.length) {
			throw new Error(`icon entry ${index} runs past the end of the file (offset ${offset} + ${length} > ${bytes.length})`);
		}
		entries.push({
			width: bytes[at] === 0 ? 256 : bytes[at],
			height: bytes[at + 1] === 0 ? 256 : bytes[at + 1],
			length,
			offset,
			isPng: bytes[offset] === 0x89 && bytes[offset + 1] === 0x50,
		});
	}
	return entries;
}

/** The raster icons must not paint their own ground either: the shell composites them onto its own. */
export function findOpaqueTile(png: Buffer): string | undefined {
	const { width, height, pixels } = decodeRgba(png);
	const alphaAt = (x: number, y: number): number => pixels[(y * width + x) * 4 + 3];
	const corners = [alphaAt(0, 0), alphaAt(width - 1, 0), alphaAt(0, height - 1), alphaAt(width - 1, height - 1)];
	if (corners.some(alpha => alpha !== 0)) {
		return `corners are not transparent (alpha ${corners.join(', ')})`;
	}

	let clear = 0;
	for (let at = 3; at < pixels.length; at += 4) {
		if (pixels[at] === 0) {
			clear++;
		}
	}
	const ratio = clear / (width * height);
	if (ratio < MIN_TRANSPARENT_RATIO) {
		return `only ${(100 * ratio).toFixed(1)}% transparent, so it still carries a tile`;
	}
	return undefined;
}

/** The in-app icon must not paint its own ground: it sits on the workbench background. */
export function findOpaqueBackground(svg: string): string | undefined {
	const backgroundRect = /<rect\b[^>]*>/i.exec(svg);
	if (backgroundRect && !/fill\s*=\s*["']none["']/i.test(backgroundRect[0])) {
		return `opaque <rect> background: ${backgroundRect[0].slice(0, 80)}`;
	}
	const styledBackground = /style\s*=\s*["'][^"']*background(-color)?\s*:/i.exec(svg);
	if (styledBackground) {
		return 'inline background style';
	}
	return undefined;
}

function validate(): string[] {
	const problems: string[] = [];

	for (const asset of REQUIRED_ASSETS) {
		const file = path.join(REPO_ROOT, asset);
		if (!fs.existsSync(file)) {
			problems.push(`${asset}: missing`);
			continue;
		}
		if (fs.statSync(file).size === 0) {
			problems.push(`${asset}: empty`);
		}
	}

	for (const asset of ['resources/win32/code.ico', 'resources/server/favicon.ico']) {
		const file = path.join(REPO_ROOT, asset);
		if (!fs.existsSync(file)) {
			continue;
		}
		try {
			const entries = parseIco(fs.readFileSync(file));
			const sizes = entries.map(entry => entry.width).sort((a, b) => a - b);
			for (const expected of EXPECTED_ICO_SIZES) {
				if (!sizes.includes(expected)) {
					problems.push(`${asset}: missing the ${expected}px entry (has ${sizes.join(', ')})`);
				}
			}
		} catch (error) {
			problems.push(`${asset}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	for (const asset of TRANSPARENT_ASSETS) {
		const file = path.join(REPO_ROOT, asset);
		if (!fs.existsSync(file)) {
			continue;
		}
		try {
			const tile = findOpaqueTile(fs.readFileSync(file));
			if (tile) {
				problems.push(`${asset}: ${tile}`);
			}
		} catch (error) {
			problems.push(`${asset}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	for (const asset of ['resources/win32/code.ico', 'resources/server/favicon.ico']) {
		const file = path.join(REPO_ROOT, asset);
		if (!fs.existsSync(file)) {
			continue;
		}
		const bytes = fs.readFileSync(file);
		try {
			for (const entry of parseIco(bytes).filter(candidate => candidate.isPng && candidate.width >= 128)) {
				const tile = findOpaqueTile(bytes.subarray(entry.offset, entry.offset + entry.length));
				if (tile) {
					problems.push(`${asset}: the ${entry.width}px entry ${tile}`);
				}
			}
		} catch {
			// the container itself is already reported above
		}
	}

	const iconPath = path.join(REPO_ROOT, 'src/vs/workbench/browser/media/code-icon.svg');
	if (fs.existsSync(iconPath)) {
		const svg = fs.readFileSync(iconPath, 'utf8');
		const background = findOpaqueBackground(svg);
		if (background) {
			problems.push(`src/vs/workbench/browser/media/code-icon.svg: ${background}`);
		}
		if (/microsoft|visual studio code/i.test(svg)) {
			problems.push('src/vs/workbench/browser/media/code-icon.svg: still carries upstream branding');
		}
	}

	return problems;
}

const problems = validate();
if (problems.length > 0) {
	console.error('Branding validation failed:');
	for (const problem of problems) {
		console.error(`  - ${problem}`);
	}
	process.exit(1);
}
console.log(`Branding assets OK (${REQUIRED_ASSETS.length} checked).`);
