/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { createPythonResolver, extractPython } from '../languages/python';
import { Project } from '../languages/types';

function imports(source: string): string[] {
	return extractPython(source).imports.map(raw => `${raw.specifier}${raw.names ? ` [${raw.names.join(',')}]` : ''}${raw.typeOnly ? ' (types)' : ''}`);
}

suite('Nexus Graph - Python imports', () => {

	test('reads import and from-import in every shape, and nothing in a comment or a string', () => {
		const source = [
			'import os, app.models as models',
			'from . import views',
			'from ..core.db import (',
			'    Session,  # the session',
			'    engine as eng,',
			')',
			'from app.services import *',
			'import a; import b',
			'from x \\',
			'    import y',
			'from.sibling import z',
			'fromage = 1',
			'# import commented',
			's = "import in_string"',
			'doc = """',
			'from fake import thing',
			'"""',
			'def f():',
			'    import inside_function',
		].join('\n');

		assert.deepStrictEqual(imports(source), [
			'os',
			'app.models',
			'. [views]',
			'..core.db [Session,engine]',
			'app.services []',
			'a',
			'b',
			'x [y]',
			'.sibling [z]',
			'inside_function',
		]);
	});

	test('imports under if TYPE_CHECKING are for types alone, until the block ends', () => {
		const source = [
			'from typing import TYPE_CHECKING',
			'if TYPE_CHECKING:',
			'    from app.models import User',
			'',
			'    import app.schemas',
			'else:',
			'    import runtime_fallback',
			'import after',
			'if typing.TYPE_CHECKING: import one_liner',
		].join('\n');

		assert.deepStrictEqual(imports(source), [
			'typing [TYPE_CHECKING]',
			'app.models [User] (types)',
			'app.schemas (types)',
			'runtime_fallback',
			'after',
			'one_liner (types)',
		]);
	});

	test('resolves relative imports, packages, submodules named in a from-import, and a src layout', () => {
		const files = [
			'service/pyproject.toml',
			'service/src/app/__init__.py',
			'service/src/app/main.py',
			'service/src/app/models.py',
			'service/src/app/core/__init__.py',
			'service/src/app/core/db.py',
			'service/src/app/views/__init__.py',
			'service/src/app/views/home.py',
			'service/tests/test_main.py',
			'scripts/run.py',
			'scripts/helpers.py',
		];
		const project: Project = {
			files: new Set(files.filter(file => file.endsWith('.py'))),
			configs: new Map([['service/pyproject.toml', '[project]\nname = "app"\n']]),
			extracted: new Map(),
		};
		const resolve = createPythonResolver(project);
		const targets = (from: string, source: string) => extractPython(source).imports.flatMap(raw => resolve(from, raw));

		assert.deepStrictEqual({
			relativeModule: targets('service/src/app/views/home.py', 'from ..core.db import Session'),
			relativeSubmodule: targets('service/src/app/main.py', 'from . import models, missing'),
			parentPackage: targets('service/src/app/core/db.py', 'from .. import models'),
			absoluteFromTests: targets('service/tests/test_main.py', 'from app.views import home\nimport app.core'),
			nameNotSubmodule: targets('service/tests/test_main.py', 'from app.models import User'),
			scriptSibling: targets('scripts/run.py', 'import helpers'),
			standardLibrary: targets('scripts/run.py', 'import os, json'),
			tooManyDots: targets('scripts/run.py', 'from ... import x'),
		}, {
			relativeModule: ['service/src/app/core/db.py'],
			relativeSubmodule: ['service/src/app/models.py', 'service/src/app/__init__.py'],
			parentPackage: ['service/src/app/models.py'],
			absoluteFromTests: ['service/src/app/views/home.py', 'service/src/app/core/__init__.py'],
			nameNotSubmodule: ['service/src/app/models.py'],
			scriptSibling: ['scripts/helpers.py'],
			standardLibrary: [],
			tooManyDots: [],
		});
	});

	test('a star import is an edge to the module it empties', () => {
		const project: Project = {
			files: new Set(['app/__init__.py', 'app/main.py', 'app/models.py', 'pkg/__init__.py', 'pkg/util.py', 'main.py']),
			configs: new Map(),
			extracted: new Map(),
		};
		const resolve = createPythonResolver(project);
		const targets = (from: string, source: string) => extractPython(source).imports.flatMap(raw => resolve(from, raw));

		assert.deepStrictEqual({
			relative: targets('app/main.py', 'from .models import *'),
			absolute: targets('main.py', 'from pkg.util import *'),
			package: targets('app/main.py', 'from . import *'),
		}, {
			relative: ['app/models.py'],
			absolute: ['pkg/util.py'],
			package: ['app/__init__.py'],
		});
	});
});
