/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

/**
 * The name the file is parsed under. What kind of script it is comes from its extension, and an
 * untitled buffer has none: read as `.ts`, a `<div>` typed into an untitled React buffer drew as a
 * less-than and an object. Its language says what it is instead.
 */
export function sourceNameOf(document: vscode.TextDocument): string {
	if (!document.isUntitled) {
		return document.fileName;
	}
	const extension = { typescriptreact: '.tsx', javascriptreact: '.jsx', javascript: '.js' }[document.languageId as string] ?? '.ts';
	return `${document.fileName}${extension}`;
}
