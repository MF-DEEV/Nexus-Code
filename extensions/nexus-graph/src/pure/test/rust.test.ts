/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { buildGraph } from '../buildGraph';
import { languageOf } from '../languages';
import { extractRust, readCargoToml } from '../languages/rust';
import { ExtractedFile } from '../languages/types';

suite('Nexus Graph - Rust modules and uses', () => {

	test('reads mod declarations, use trees, extern crate and crate paths, and nothing in comments or strings', () => {
		const source = [
			'mod parser;',
			'pub(crate) mod lexer;',
			'mod inline { fn f() {} }',
			'use std::io::{self, Write};',
			'use crate::{ast::{Node, Kind as K}, util::*};',
			'use super::shared as other;',
			'extern crate serde;',
			'fn f<\'a>(x: &\'a str) -> char { let c = \'"\'; crate::report::emit(x); \'x\' }',
			'// use crate::commented;',
			'/* outer /* nested */ use crate::still_comment; */',
			'const S: &str = "use crate::in_string;";',
			'const R: &str = r#"mod in_raw; "quoted" "#;',
			'use crate::r#type::Kind;',
		].join('\n');

		assert.deepStrictEqual(extractRust(source).imports.map(raw => `${raw.kind} ${raw.specifier}`), [
			'mod parser',
			'mod lexer',
			'use std::io',
			'use std::io::Write',
			'use crate::ast::Node',
			'use crate::ast::Kind',
			'use crate::util',
			'use super::shared',
			'use serde',
			'use crate::report::emit',
			'use crate::type::Kind',
		]);
	});

	test('a Cargo.toml gives the crate name, the lib name and the targets kept elsewhere', () => {
		assert.deepStrictEqual(readCargoToml([
			'[package]',
			'name = "my-tool"',
			'[lib]',
			'name = "mytool"',
			'[[bin]]',
			'name = "tool"',
			'path = "cli/main.rs"',
			'[dependencies]',
			'name = "not this"',
		].join('\n')), { name: 'my-tool', libName: 'mytool', targetPaths: ['cli/main.rs'] });
		assert.deepStrictEqual(readCargoToml(`[package]\nname = 'literal-name'\n`), { name: 'literal-name', targetPaths: [] });
	});

	test('use paths walk the module tree to the deepest module they name, across the workspace\'s crates', () => {
		const sources: Record<string, string> = {
			'app/src/main.rs': 'mod cli;\nmod commands;\nuse core_lib::model::User;\nuse crate::cli::Args;',
			'app/src/cli.rs': 'use super::commands::run::execute;\nuse serde::Deserialize;',
			'app/src/commands/mod.rs': 'pub mod run;\npub mod list;',
			'app/src/commands/run.rs': 'use super::list;\nuse crate::commands::list::Item;',
			'app/src/commands/list.rs': 'use core_lib::Error;',
			'app/tests/smoke.rs': 'use core_lib::model;',
			'core/src/lib.rs': 'pub mod model;\nmod error;\npub use error::Error;',
			'core/src/model.rs': 'use crate::error::Error;',
			'core/src/model/user.rs': '',
			'core/src/error.rs': '',
		};
		const extracted = new Map<string, ExtractedFile>(Object.entries(sources).map(([path, content]) => [path, languageOf(path)!.extract(content, path)]));
		const graph = buildGraph({
			files: new Set(Object.keys(sources)),
			configs: new Map([
				['Cargo.toml', '[workspace]\nmembers = ["app", "core"]\n'],
				['app/Cargo.toml', '[package]\nname = "app"\n'],
				['core/Cargo.toml', '[package]\nname = "core-lib"\n'],
			]),
			extracted,
		}, { truncated: false, skippedFiles: 0 });

		assert.deepStrictEqual(graph.edges.map(edge => `${edge.source} -${edge.kind}-> ${edge.target}`).sort(), [
			'app/src/cli.rs -use-> app/src/commands/run.rs',
			'app/src/commands/list.rs -use-> core/src/lib.rs',
			'app/src/commands/mod.rs -mod-> app/src/commands/list.rs',
			'app/src/commands/mod.rs -mod-> app/src/commands/run.rs',
			'app/src/commands/run.rs -use-> app/src/commands/list.rs',
			'app/src/main.rs -mod-> app/src/cli.rs',
			'app/src/main.rs -mod-> app/src/commands/mod.rs',
			'app/src/main.rs -use-> core/src/model.rs',
			'app/tests/smoke.rs -use-> core/src/model.rs',
			'core/src/lib.rs -mod-> core/src/error.rs',
			'core/src/lib.rs -mod-> core/src/model.rs',
			'core/src/model.rs -use-> core/src/error.rs',
		]);
	});
});
