/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

export interface FileIcon {
	readonly char: string;
	readonly color?: string;
}

export interface IconThemeFile {
	readonly fonts?: ReadonlyArray<{ readonly id?: string; readonly src?: ReadonlyArray<{ readonly path?: string; readonly format?: string }> }>;
	readonly iconDefinitions?: Record<string, { readonly fontCharacter?: string; readonly fontColor?: string }>;
	readonly file?: string;
	readonly fileExtensions?: Record<string, string>;
	readonly fileNames?: Record<string, string>;
	readonly languageIds?: Record<string, string>;
	readonly light?: {
		readonly file?: string;
		readonly fileExtensions?: Record<string, string>;
		readonly fileNames?: Record<string, string>;
		readonly languageIds?: Record<string, string>;
	};
}

export interface IconTheme {
	readonly definitions: Record<string, FileIcon>;
	readonly fileNames: Record<string, string>;
	readonly fileExtensions: Record<string, string>;
	readonly languageIds: Record<string, string>;
	readonly fallback?: string;
	readonly fontPath?: string;
}

export interface LanguageRegistry {
	readonly byExtension: Record<string, string>;
	readonly byFileName: Record<string, string>;
}

export function themeFrom(parsed: IconThemeFile, light = false): IconTheme {
	const definitions: Record<string, FileIcon> = {};
	for (const [id, one] of Object.entries(parsed.iconDefinitions ?? {})) {
		const char = characterOf(one.fontCharacter);
		if (char) {
			definitions[id] = { char, color: one.fontColor };
		}
	}
	const chosen = light && parsed.light ? parsed.light : {};
	return {
		definitions,
		fileNames: lowerKeys(chosen.fileNames ?? parsed.fileNames ?? {}),
		fileExtensions: lowerKeys(chosen.fileExtensions ?? parsed.fileExtensions ?? {}),
		languageIds: chosen.languageIds ?? parsed.languageIds ?? {},
		fallback: chosen.file ?? parsed.file,
		fontPath: parsed.fonts?.[0]?.src?.[0]?.path,
	};
}

export function iconFor(path: string, theme: IconTheme, languages?: LanguageRegistry): FileIcon | undefined {
	const name = (path.split(/[\\/]/).pop() ?? path).toLowerCase();
	const found = theme.definitions[theme.fileNames[name]]
		?? byExtension(name, theme)
		?? theme.definitions[theme.languageIds[languageOf(name, languages)] ?? '']
		?? theme.definitions[theme.fallback ?? ''];
	return found;
}

function byExtension(name: string, theme: IconTheme): FileIcon | undefined {
	const parts = name.split('.');
	for (let from = 1; from < parts.length; from++) {
		const found = theme.definitions[theme.fileExtensions[parts.slice(from).join('.')] ?? ''];
		if (found) {
			return found;
		}
	}
	return undefined;
}

function languageOf(name: string, languages?: LanguageRegistry): string {
	if (!languages) {
		return '';
	}
	const byName = languages.byFileName[name];
	if (byName) {
		return byName;
	}
	const parts = name.split('.');
	for (let from = 1; from < parts.length; from++) {
		const found = languages.byExtension[`.${parts.slice(from).join('.')}`];
		if (found) {
			return found;
		}
	}
	return '';
}

function characterOf(written: string | undefined): string | undefined {
	const found = /^\\([0-9a-fA-F]{1,6})$/.exec(written ?? '');
	return found ? String.fromCodePoint(parseInt(found[1], 16)) : (written || undefined);
}

function lowerKeys(table: Record<string, string>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(table)) {
		out[key.toLowerCase()] = value;
	}
	return out;
}
