/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { buildGraph } from '../buildGraph';
import { languageOf } from '../languages';
import { extractJava } from '../languages/java';
import { ExtractedFile } from '../languages/types';

suite('Nexus Graph - Java imports', () => {

	test('reads the package and every import form, and nothing in comments, strings or text blocks', () => {
		const extracted = extractJava([
			'package com.acme.app;',
			'import java.util.List;',
			'import com.acme.core.*;',
			'import static com.acme.util.Strings.join;',
			'import static com.acme.util.Numbers.*;',
			'// import com.acme.Commented;',
			'/* import com.acme.Block; */',
			'class App {',
			'  String s = "import com.acme.InString;";',
			'  String t = """',
			'      import com.acme.InTextBlock;',
			'      """;',
			'  Helper h = new Helper();',
			'  char c = \'"\';',
			'}',
		].join('\n'));

		assert.deepStrictEqual({
			namespace: extracted.namespace,
			imports: extracted.imports.map(raw => raw.specifier || `(same package: ${raw.names?.join(',')})`),
		}, {
			namespace: 'com.acme.app',
			imports: [
				'java.util.List',
				'com.acme.core.*',
				'com.acme.util.Strings',
				'com.acme.util.Numbers',
				'(same package: App,String,Helper)',
			],
		});
	});

	test('classes are found by package wherever the source root is, with nested classes, wildcards and the same package', () => {
		const sources: Record<string, string> = {
			'app/src/main/java/com/acme/app/Main.java': 'package com.acme.app;\nimport com.acme.core.Service.Config;\nimport com.acme.model.*;\nclass Main { Helper h; }',
			'app/src/main/java/com/acme/app/Helper.java': 'package com.acme.app;\nclass Helper {}',
			'core/src/main/java/com/acme/core/Service.java': 'package com.acme.core;\nimport static com.acme.model.User.anonymous;\npublic class Service { public static class Config {} }',
			'model/src/main/java/com/acme/model/User.java': 'package com.acme.model;\npublic class User {}',
			'model/src/main/java/com/acme/model/Order.java': 'package com.acme.model;\nimport java.util.List;\npublic class Order { List<User> users; }',
		};
		const extracted = new Map<string, ExtractedFile>(Object.entries(sources).map(([path, content]) => [path, languageOf(path)!.extract(content, path)]));
		const graph = buildGraph({ files: new Set(Object.keys(sources)), configs: new Map(), extracted }, { truncated: false, skippedFiles: 0 });
		const short = (path: string) => path.split('/').pop();

		assert.deepStrictEqual(graph.edges.map(edge => `${short(edge.source)} -> ${short(edge.target)}`).sort(), [
			'Main.java -> Helper.java',
			'Main.java -> Order.java',
			'Main.java -> Service.java',
			'Main.java -> User.java',
			'Order.java -> User.java',
			'Service.java -> User.java',
		]);
	});
});
