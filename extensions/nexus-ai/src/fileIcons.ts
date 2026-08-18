/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { FileIcon, iconFor, IconTheme, IconThemeFile, LanguageRegistry, themeFrom } from './pure/icons';

const SETI = 'vscode.vscode-theme-seti';
const THEME_PATH = ['icons', 'vs-seti-icon-theme.json'];

export class FileIcons {

	private theme: IconTheme | undefined;
	private languages: LanguageRegistry | undefined;
	private light = false;

	constructor(private readonly onChanged: () => void) { }

	watch(): vscode.Disposable {
		return vscode.window.onDidChangeActiveColorTheme(() => {
			if (this.light !== isLight()) {
				this.theme = undefined;
				this.onChanged();
			}
		});
	}

	get fontUri(): vscode.Uri | undefined {
		const seti = vscode.extensions.getExtension(SETI);
		const theme = this.load();
		if (!seti || !theme?.fontPath) {
			return undefined;
		}
		return vscode.Uri.joinPath(seti.extensionUri, 'icons', theme.fontPath.replace(/^\.\//, ''));
	}

	get root(): vscode.Uri | undefined {
		const seti = vscode.extensions.getExtension(SETI);
		return seti ? vscode.Uri.joinPath(seti.extensionUri, 'icons') : undefined;
	}

	of(path: string): FileIcon | undefined {
		const theme = this.load();
		return theme ? iconFor(path, theme, this.registry()) : undefined;
	}

	private load(): IconTheme | undefined {
		if (this.theme) {
			return this.theme;
		}
		const seti = vscode.extensions.getExtension(SETI);
		if (!seti) {
			return undefined;
		}
		try {
			const file = vscode.Uri.joinPath(seti.extensionUri, ...THEME_PATH).fsPath;
			const parsed = JSON.parse(require('fs').readFileSync(file, 'utf8') as string) as IconThemeFile;
			this.light = isLight();
			this.theme = themeFrom(parsed, this.light);
		} catch {
			// No icon theme to read. The panel falls back to the file's own extension in letters.
		}
		return this.theme;
	}

	/**
	 * Which language a file is, built the way the workbench builds it: from what every installed
	 * extension says it contributes. Seti maps `.ts` through `typescript` rather than through the
	 * extension, so without this the most common file in this repo gets the blank default icon.
	 */
	private registry(): LanguageRegistry {
		if (this.languages) {
			return this.languages;
		}
		const byExtension: Record<string, string> = {};
		const byFileName: Record<string, string> = {};
		for (const one of vscode.extensions.all) {
			const contributed = (one.packageJSON as { contributes?: { languages?: { id?: string; extensions?: string[]; filenames?: string[] }[] } })
				.contributes?.languages ?? [];
			for (const language of contributed) {
				if (!language.id) {
					continue;
				}
				for (const extension of language.extensions ?? []) {
					byExtension[extension.toLowerCase()] = language.id;
				}
				for (const name of language.filenames ?? []) {
					byFileName[name.toLowerCase()] = language.id;
				}
			}
		}
		this.languages = { byExtension, byFileName };
		return this.languages;
	}
}

function isLight(): boolean {
	const kind = vscode.window.activeColorTheme.kind;
	return kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight;
}
