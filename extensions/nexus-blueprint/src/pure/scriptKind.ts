/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Which language a file name means.
//
// There were three copies of this and they disagreed, which is worse than any one of them being
// wrong. Measured on `function host(total) { return <div className={total}>{total}</div>; }` in a
// `.jsx` file: read as TS it has 4 parse errors, read as JSX it has none. The drawing was built from
// the TS reading, so the return statement came apart into three nodes - `return <div className`,
// `total`, `>{total}</div>;` - none of which stand for anything a reader wrote. The parse guard in
// toEdits then read the same file as JSX, saw 0 errors before and 0 after, and accepted a `remove`
// that left `className={}` behind. One answer, used everywhere, is what makes that impossible.

import * as ts from 'typescript';

/**
 * The language a file name stands for. Saying it rather than letting TypeScript infer it means a
 * caller passing text with no real file behind it still gets the language it meant.
 */
export function scriptKindOf(fileName: string): ts.ScriptKind {
	if (/\.tsx$/i.test(fileName)) { return ts.ScriptKind.TSX; }
	if (/\.jsx$/i.test(fileName)) { return ts.ScriptKind.JSX; }
	if (/\.[mc]?js$/i.test(fileName)) { return ts.ScriptKind.JS; }
	return ts.ScriptKind.TS;
}
