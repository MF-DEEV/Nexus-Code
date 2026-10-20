/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Parser } from '@vscode/tree-sitter-wasm';
import { Disposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { Range } from '../../../../editor/common/core/range.js';
import { ITextModel } from '../../../../editor/common/model.js';
import { ITreeSitterLibraryService } from '../../../../editor/common/services/treeSitter/treeSitterLibraryService.js';
import { analyzePorts, INodeCodeLines, INodeCodePorts } from '../common/nodeCode.js';
import { analyzeScopes, IScopeAnalysis, portsFromScopes, readSyntaxTree } from '../common/nodeCodeScope.js';
import { GRAMMAR_BY_LANGUAGE, scopeRulesFor } from '../common/nodeCodeScopeRules.js';

/**
 * Past this a file is not parsed on every pause in typing, and its ports are guessed instead: a
 * parse runs on the UI thread, and half a megabyte of TypeScript already takes some 200ms.
 */
export const MAX_PARSED_LENGTH = 512 * 1024;

export interface INodeCodePortsResult {
	readonly ports: INodeCodePorts[];
	/** `parsed` when the file's language is one Node-Code reads, `guessed` when it fell back to text. */
	readonly source: 'parsed' | 'guessed';
}

/**
 * Works out the ports of a file's nodes. Languages with a tree-sitter grammar and scope rules are
 * parsed and every name resolved; any other language, or a grammar that fails to load, falls back
 * to the text heuristic, and says so.
 */
export class NodeCodePortAnalyzer extends Disposable {

	private parser: Promise<Parser | undefined> | undefined;
	private cache: { readonly model: ITextModel; readonly versionId: number; readonly languageId: string; readonly analysis: IScopeAnalysis } | undefined;

	constructor(private readonly treeSitterLibraryService: ITreeSitterLibraryService) {
		super();
		this._register(toDisposable(() => {
			this.cache = undefined;
			void this.parser?.then(parser => parser?.delete());
		}));
	}

	/** Whether the model's language is parsed rather than guessed at. */
	parses(model: ITextModel): boolean {
		const grammar = GRAMMAR_BY_LANGUAGE[model.getLanguageId()];
		return !!grammar && !!scopeRulesFor(grammar);
	}

	async analyze(model: ITextModel, ranges: readonly INodeCodeLines[]): Promise<INodeCodePortsResult> {
		const analysis = await this.scopes(model);
		if (model.isDisposed()) {
			// The editor moved on during the parse; whoever asked checks that and drops this.
			return { ports: ranges.map(() => ({ inputs: [], outputs: [] })), source: 'guessed' };
		}
		if (!analysis) {
			return { ports: ranges.map(range => guessPorts(model, range)), source: 'guessed' };
		}
		return {
			ports: ranges.map(range => portsFromScopes(
				analysis,
				model.getOffsetAt({ lineNumber: range.startLineNumber, column: 1 }),
				model.getOffsetAt({ lineNumber: range.endLineNumber, column: model.getLineMaxColumn(range.endLineNumber) }),
			)),
			source: 'parsed',
		};
	}

	private async scopes(model: ITextModel): Promise<IScopeAnalysis | undefined> {
		const grammar = GRAMMAR_BY_LANGUAGE[model.getLanguageId()];
		const rules = grammar ? scopeRulesFor(grammar) : undefined;
		if (!grammar || !rules || model.getValueLength() > MAX_PARSED_LENGTH) {
			return undefined;
		}

		const parser = await this.loadParser();
		const language = parser && await this.treeSitterLibraryService.getLanguagePromise(grammar).catch(() => undefined);
		if (!parser || !language || model.isDisposed() || GRAMMAR_BY_LANGUAGE[model.getLanguageId()] !== grammar) {
			return undefined;
		}

		// Whatever the awaits let happen, what is parsed is the text as it is now.
		const versionId = model.getVersionId();
		if (this.cache?.model === model && this.cache.versionId === versionId && this.cache.languageId === model.getLanguageId()) {
			return this.cache.analysis;
		}
		const source = model.getValue();
		parser.setLanguage(language);
		const tree = parser.parse(source);
		if (!tree) {
			return undefined;
		}
		const cursor = tree.walk();
		try {
			const analysis = analyzeScopes(readSyntaxTree(cursor), source, rules);
			this.cache = { model, versionId, languageId: model.getLanguageId(), analysis };
			return analysis;
		} finally {
			cursor.delete();
			tree.delete();
		}
	}

	private loadParser(): Promise<Parser | undefined> {
		this.parser ??= (async () => {
			try {
				const ParserClass = await this.treeSitterLibraryService.getParserClass();
				return new ParserClass();
			} catch {
				return undefined; // no tree-sitter here: every port is guessed
			}
		})();
		return this.parser;
	}
}

/** The text heuristic over a model: what the range uses from above and leaves to below. */
export function guessPorts(model: ITextModel, range: INodeCodeLines): INodeCodePorts {
	const { startLineNumber, endLineNumber } = range;
	const lastLine = model.getLineCount();
	return analyzePorts(
		startLineNumber > 1 ? model.getValueInRange(new Range(1, 1, startLineNumber - 1, model.getLineMaxColumn(startLineNumber - 1))) : '',
		model.getValueInRange(new Range(startLineNumber, 1, endLineNumber, model.getLineMaxColumn(endLineNumber))),
		endLineNumber < lastLine ? model.getValueInRange(new Range(endLineNumber + 1, 1, lastLine, model.getLineMaxColumn(lastLine))) : '',
		model.getLanguageId(),
	);
}
