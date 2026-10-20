/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What declares, reads and writes a name in each language Node-Code parses, in terms of the node
// types and fields of its tree-sitter grammar. Node types are the grammars' own names; when a
// grammar is upgraded, the tests in test/node/nodeCodeScope.test.ts are what says a rule broke.

import { Access, BindingKind, IRole, IScopeRules, ISyntaxNode, ScopeKind } from './nodeCodeScope.js';

/** Which tree-sitter grammar reads which editor language. */
export const GRAMMAR_BY_LANGUAGE: Readonly<Record<string, string>> = {
	typescript: 'typescript',
	typescriptreact: 'tsx',
	javascript: 'javascript',
	javascriptreact: 'javascript',
	python: 'python',
	go: 'go',
	rust: 'rust',
	java: 'java',
};

function child(node: ISyntaxNode, field: string): ISyntaxNode | undefined {
	return node.children.find(candidate => candidate.field === field);
}

function hasToken(node: ISyntaxNode, tokens: readonly string[]): string | undefined {
	return node.children.find(candidate => !candidate.named && tokens.includes(candidate.type))?.type;
}

function declare(kind: BindingKind, target: 'current' | 'function' | 'outside' = 'current', extra?: { shadow?: boolean; visibleFrom?: number }): IRole {
	return { declare: { kind, target, ...extra } };
}

const IGNORE: IRole = { ignore: true };
const READ_WRITE: IRole = { access: Access.ReadWrite };

/** A plain write by `assignment`, which happens once its value has been read. */
function write(assignment: ISyntaxNode): IRole {
	return { access: Access.Write, writtenAt: assignment.end };
}

/** Compound assignments read the old value: `+=`, `||=` and the like. */
function assignmentAccess(node: ISyntaxNode): IRole {
	return hasToken(node, ['=']) ? write(node) : READ_WRITE;
}

function scopes(map: Record<string, ScopeKind>): (node: ISyntaxNode) => ScopeKind | undefined {
	return node => map[node.type];
}

// --- JavaScript and TypeScript ------------------------------------------------------------------

const JS_FUNCTION_LITERALS = new Set(['arrow_function', 'function_expression', 'function', 'generator_function', 'class']);
const JS_TYPE_NODES = new Set([
	'type_annotation', 'type_arguments', 'type_parameters', 'interface_declaration', 'type_alias_declaration',
	'type_query', 'implements_clause', 'ambient_declaration', 'abstract_method_signature', 'index_signature',
	// Overloads and interface members declare parameters that no code ever reads.
	'function_signature', 'method_signature', 'call_signature', 'construct_signature',
]);
const JS_PATTERN_FIELDS: Record<string, string | true> = {
	array_pattern: true,
	object_pattern: true,
	rest_pattern: true,
	pair_pattern: 'value',
	assignment_pattern: 'left',
	object_assignment_pattern: 'left',
};

function jsRole(top: ISyntaxNode): IRole | undefined {
	const parent = top.parent;
	if (!parent) {
		return undefined;
	}
	switch (parent.type) {
		case 'variable_declarator': {
			if (top.field !== 'name') {
				return undefined;
			}
			const value = child(parent, 'value');
			const kind = value && JS_FUNCTION_LITERALS.has(value.type) ? BindingKind.Function : BindingKind.Variable;
			return declare(kind, parent.parent?.type === 'variable_declaration' ? 'function' : 'current');
		}
		case 'required_parameter':
		case 'optional_parameter':
			return top.field === 'pattern' ? declare(BindingKind.Parameter) : undefined;
		case 'formal_parameters':
			return declare(BindingKind.Parameter);
		case 'arrow_function':
			return top.field === 'parameter' ? declare(BindingKind.Parameter) : undefined;
		case 'catch_clause':
			return top.field === 'parameter' ? declare(BindingKind.Variable) : undefined;
		case 'function_declaration':
		case 'generator_function_declaration':
			return top.field === 'name' ? declare(BindingKind.Function, 'outside') : undefined;
		case 'function_expression':
		case 'function':
		case 'generator_function':
			return top.field === 'name' ? declare(BindingKind.Function) : undefined;
		case 'class_declaration':
		case 'abstract_class_declaration':
		case 'enum_declaration':
			return top.field === 'name' ? declare(BindingKind.Class) : undefined;
		case 'class':
			return top.field === 'name' ? IGNORE : undefined;
		case 'import_specifier':
			// `import { a as b }` binds b; with no alias the name binds itself.
			return top.field === 'alias' || !child(parent, 'alias') ? declare(BindingKind.Import) : IGNORE;
		case 'import_clause':
		case 'namespace_import':
			return declare(BindingKind.Import);
		case 'export_specifier':
			return top.field === 'alias' ? IGNORE : undefined;
		case 'for_in_statement': {
			if (top.field !== 'left') {
				return undefined;
			}
			const keyword = hasToken(parent, ['var', 'let', 'const']);
			return keyword ? declare(BindingKind.Variable, keyword === 'var' ? 'function' : 'current') : { access: Access.Write };
		}
		case 'assignment_expression':
			return top.field === 'left' ? write(parent) : undefined;
		case 'augmented_assignment_expression':
			return top.field === 'left' ? READ_WRITE : undefined;
		case 'update_expression':
			return READ_WRITE;
	}
	return undefined;
}

const JS_RULES: IScopeRules = {
	scopeOf: scopes({
		statement_block: 'block',
		for_statement: 'block',
		for_in_statement: 'block',
		catch_clause: 'block',
		switch_body: 'block',
		class_static_block: 'function',
		function_declaration: 'function',
		generator_function_declaration: 'function',
		function_expression: 'function',
		function: 'function',
		generator_function: 'function',
		arrow_function: 'function',
		method_definition: 'function',
	}),
	isName: node => node.type === 'identifier'
		|| node.type === 'shorthand_property_identifier'
		|| node.type === 'shorthand_property_identifier_pattern'
		// A TypeScript class is named by a type identifier, and is still a value.
		|| (node.type === 'type_identifier' && node.field === 'name' && (node.parent?.type === 'class_declaration' || node.parent?.type === 'abstract_class_declaration')),
	skips: node => JS_TYPE_NODES.has(node.type) || node.field === 'type' || node.field === 'return_type' || node.field === 'source',
	inPattern: node => {
		const fields = node.parent && JS_PATTERN_FIELDS[node.parent.type];
		return fields === true || (typeof fields === 'string' && node.field === fields);
	},
	roleOf: top => jsRole(top),
};

// --- Python -------------------------------------------------------------------------------------

const PYTHON_PATTERNS = new Set(['pattern_list', 'tuple_pattern', 'list_pattern', 'list_splat_pattern', 'dictionary_splat_pattern', 'as_pattern_target', 'typed_parameter']);

function pythonRole(top: ISyntaxNode, name: ISyntaxNode): IRole | undefined {
	const parent = top.parent;
	if (!parent) {
		return undefined;
	}
	switch (parent.type) {
		case 'parameters':
		case 'lambda_parameters':
			return declare(BindingKind.Parameter);
		case 'default_parameter':
		case 'typed_default_parameter':
			return top.field === 'name' && (parent.parent?.type === 'parameters' || parent.parent?.type === 'lambda_parameters') ? declare(BindingKind.Parameter) : undefined;
		case 'assignment':
			if (top.field !== 'left') {
				return undefined;
			}
			return { ...declare(child(parent, 'right')?.type === 'lambda' ? BindingKind.Function : BindingKind.Variable, 'function'), writtenAt: parent.end };
		case 'augmented_assignment':
			return top.field === 'left' ? { ...declare(BindingKind.Variable, 'function'), access: Access.ReadWrite } : undefined;
		case 'for_statement':
			return top.field === 'left' ? declare(BindingKind.Variable, 'function') : undefined;
		case 'for_in_clause':
			return top.field === 'left' ? declare(BindingKind.Variable) : undefined;
		case 'as_pattern':
			return top.field === 'alias' ? declare(BindingKind.Variable, 'function') : undefined;
		case 'named_expression':
			return top.field === 'name' ? declare(BindingKind.Variable, 'function') : undefined;
		case 'function_definition':
			return top.field === 'name' ? declare(BindingKind.Function, 'outside') : undefined;
		case 'class_definition':
			return top.field === 'name' ? declare(BindingKind.Class, 'outside') : undefined;
		case 'aliased_import':
			return top.field === 'alias' ? declare(BindingKind.Import, 'function') : IGNORE;
		case 'dotted_name': {
			// `import os.path` binds `os`; `from a import b` binds `b`; anything else is a path.
			const statement = parent.parent;
			if (statement?.type === 'import_statement' && parent.field === 'name') {
				return parent.children.find(candidate => candidate.named) === name ? declare(BindingKind.Import, 'function') : IGNORE;
			}
			if (statement?.type === 'import_from_statement' && parent.field === 'name') {
				return declare(BindingKind.Import, 'function');
			}
			return IGNORE;
		}
		case 'global_statement':
			return { redirect: 'global' };
		case 'nonlocal_statement':
			return { redirect: 'nonlocal' };
	}
	return undefined;
}

const PYTHON_RULES: IScopeRules = {
	scopeOf: scopes({
		function_definition: 'function',
		lambda: 'function',
		class_definition: 'class',
		list_comprehension: 'block',
		set_comprehension: 'block',
		dictionary_comprehension: 'block',
		generator_expression: 'block',
	}),
	isName: node => node.type === 'identifier',
	skips: node => node.type === 'type'
		|| node.field === 'return_type'
		|| node.field === 'module_name'
		|| (node.field === 'attribute' && node.parent?.type === 'attribute')
		|| (node.field === 'name' && node.parent?.type === 'keyword_argument'),
	inPattern: node => !!node.parent && PYTHON_PATTERNS.has(node.parent.type) && node.field !== 'type',
	roleOf: (top, name) => pythonRole(top, name),
	classScopesHidden: true,
	// A default is evaluated where the function is defined, so it reads the names around it.
	evaluatedOutside: node => node.field === 'value'
		&& (node.parent?.type === 'default_parameter' || node.parent?.type === 'typed_default_parameter')
		&& node.parent.parent?.type === 'parameters',
};

// --- Go -----------------------------------------------------------------------------------------

const GO_FUNCTIONS = new Set(['function_declaration', 'method_declaration', 'func_literal']);

/**
 * The field names of a struct literal, `S{Name: x}`, which are not variables; the keys of a map
 * literal, `map[string]int{key: v}`, are. A literal nested in another takes its outer one's type.
 */
function isStructKey(node: ISyntaxNode): boolean {
	if (node.field !== 'key' || node.type !== 'literal_element') {
		return false;
	}
	let literal = node.parent?.parent;
	while (literal && literal.type !== 'composite_literal') {
		literal = literal.parent;
	}
	return child(literal ?? node, 'type')?.type !== 'map_type';
}

function goRole(top: ISyntaxNode): IRole | undefined {
	const parent = top.parent;
	if (!parent) {
		return undefined;
	}
	switch (parent.type) {
		case 'short_var_declaration': {
			if (top.field !== 'left') {
				return undefined;
			}
			const values = child(parent, 'right')?.children.filter(candidate => candidate.named);
			return { ...declare(values?.length === 1 && values[0].type === 'func_literal' ? BindingKind.Function : BindingKind.Variable), writtenAt: parent.end };
		}
		case 'var_spec':
		case 'const_spec':
			return top.field === 'name' ? declare(BindingKind.Variable) : undefined;
		case 'parameter_declaration':
		case 'variadic_parameter_declaration':
			// A parameter list also spells out function types, which declare nothing.
			return top.field === 'name' && parent.parent?.parent && GO_FUNCTIONS.has(parent.parent.parent.type) ? declare(BindingKind.Parameter) : IGNORE;
		case 'range_clause':
		case 'receive_statement':
			if (top.field !== 'left') {
				return undefined;
			}
			return hasToken(parent, [':=']) ? declare(BindingKind.Variable) : write(parent);
		case 'assignment_statement':
			return top.field === 'left' ? assignmentAccess(parent) : undefined;
		case 'inc_statement':
		case 'dec_statement':
			return READ_WRITE;
		case 'function_declaration':
			return top.field === 'name' ? declare(BindingKind.Function, 'outside') : undefined;
		case 'type_switch_statement':
			return top.field === 'alias' ? declare(BindingKind.Variable) : undefined;
	}
	return undefined;
}

const GO_RULES: IScopeRules = {
	scopeOf: scopes({
		function_declaration: 'function',
		method_declaration: 'function',
		func_literal: 'function',
		block: 'block',
		if_statement: 'block',
		for_statement: 'block',
		expression_switch_statement: 'block',
		type_switch_statement: 'block',
		select_statement: 'block',
		expression_case: 'block',
		default_case: 'block',
		type_case: 'block',
		communication_case: 'block',
	}),
	isName: node => node.type === 'identifier',
	skips: node => node.field === 'type'
		// A bare result type names nothing; a list of named results declares them.
		|| (node.field === 'result' && node.type !== 'parameter_list')
		|| node.type === 'package_clause'
		|| node.type === 'import_declaration'
		|| isStructKey(node),
	inPattern: node => node.parent?.type === 'expression_list',
	roleOf: top => goRole(top),
};

// --- Rust ---------------------------------------------------------------------------------------

const RUST_PATTERNS = new Set([
	'tuple_pattern', 'mut_pattern', 'ref_pattern', 'reference_pattern', 'slice_pattern', 'tuple_struct_pattern',
	'struct_pattern', 'field_pattern', 'or_pattern', 'match_pattern', 'captured_pattern',
]);

function rustRole(top: ISyntaxNode, name: ISyntaxNode, source: string): IRole | undefined {
	const parent = top.parent;
	if (!parent) {
		return undefined;
	}
	// In a pattern an upper-case name is a constant or a variant (`None`), never a new binding.
	const inPattern = top !== name;
	if (inPattern && /^[A-Z]/.test(source.slice(name.start, name.end))) {
		return IGNORE;
	}
	switch (parent.type) {
		case 'let_declaration': {
			if (top.field !== 'pattern') {
				return undefined;
			}
			const kind = child(parent, 'value')?.type === 'closure_expression' ? BindingKind.Function : BindingKind.Variable;
			return declare(kind, 'current', { shadow: true, visibleFrom: parent.end });
		}
		case 'parameter':
			return top.field === 'pattern' ? declare(BindingKind.Parameter) : undefined;
		case 'closure_parameters':
			return declare(BindingKind.Parameter);
		// The value a pattern is matched against is read before the pattern binds anything, which
		// is what makes `if let Some(x) = x` and `for x in x.iter()` read the outer `x`.
		case 'let_condition':
			return top.field === 'pattern' ? declare(BindingKind.Variable, 'current', { shadow: true, visibleFrom: parent.end }) : undefined;
		case 'for_expression':
			return top.field === 'pattern' ? declare(BindingKind.Variable, 'current', { shadow: true, visibleFrom: child(parent, 'body')?.start ?? parent.end }) : undefined;
		case 'match_arm':
			return top.field === 'pattern' ? declare(BindingKind.Variable, 'current', { shadow: true, visibleFrom: top.end }) : undefined;
		case 'function_item':
			return top.field === 'name' ? declare(BindingKind.Function, 'outside') : undefined;
		case 'const_item':
		case 'static_item':
			return top.field === 'name' ? declare(BindingKind.Variable) : undefined;
		case 'assignment_expression':
			return top.field === 'left' ? write(parent) : undefined;
		case 'compound_assignment_expr':
			return top.field === 'left' ? READ_WRITE : undefined;
	}
	return undefined;
}

const RUST_RULES: IScopeRules = {
	scopeOf: scopes({
		function_item: 'function',
		closure_expression: 'function',
		block: 'block',
		for_expression: 'block',
		match_arm: 'block',
		if_expression: 'block',
		while_expression: 'block',
	}),
	isName: node => node.type === 'identifier' || node.type === 'shorthand_field_identifier',
	skips: node => node.field === 'type'
		|| node.field === 'return_type'
		|| node.field === 'macro'
		|| node.type === 'type_arguments'
		|| node.type === 'type_parameters'
		|| node.type === 'scoped_identifier'
		|| node.type === 'use_declaration'
		|| node.type === 'attribute_item'
		|| node.type === 'inner_attribute_item',
	inPattern: node => !!node.parent && RUST_PATTERNS.has(node.parent.type) && (node.parent.type !== 'field_pattern' || node.field === 'pattern' || node.type === 'shorthand_field_identifier'),
	roleOf: (top, name, source) => rustRole(top, name, source),
};

// --- Java ---------------------------------------------------------------------------------------

const JAVA_NAMED_DECLARATIONS = new Set([
	'method_declaration', 'constructor_declaration', 'class_declaration', 'interface_declaration', 'enum_declaration',
	'record_declaration', 'annotation_type_declaration', 'enum_constant', 'method_invocation',
]);

function javaRole(top: ISyntaxNode): IRole | undefined {
	const parent = top.parent;
	if (!parent) {
		return undefined;
	}
	switch (parent.type) {
		case 'variable_declarator': {
			if (top.field !== 'name') {
				return undefined;
			}
			const holder = parent.parent?.type;
			if (holder === 'field_declaration' || holder === 'constant_declaration') {
				return declare(BindingKind.Member);
			}
			if (holder === 'spread_parameter') {
				return declare(BindingKind.Parameter);
			}
			const kind = child(parent, 'value')?.type === 'lambda_expression' ? BindingKind.Function : BindingKind.Variable;
			return declare(kind, 'current', { visibleFrom: parent.start });
		}
		case 'formal_parameter':
			return top.field === 'name' ? declare(BindingKind.Parameter) : undefined;
		case 'inferred_parameters':
			return declare(BindingKind.Parameter);
		case 'lambda_expression':
			return top.field === 'parameters' ? declare(BindingKind.Parameter) : undefined;
		case 'catch_formal_parameter':
		case 'enhanced_for_statement':
		case 'resource':
		case 'instanceof_expression':
			return top.field === 'name' ? declare(BindingKind.Variable) : undefined;
		case 'assignment_expression':
			return top.field === 'left' ? assignmentAccess(parent) : undefined;
		case 'update_expression':
			return READ_WRITE;
		case 'labeled_statement':
		case 'break_statement':
		case 'continue_statement':
			return IGNORE;
	}
	return undefined;
}

const JAVA_RULES: IScopeRules = {
	scopeOf: scopes({
		class_body: 'class',
		interface_body: 'class',
		enum_body: 'class',
		method_declaration: 'function',
		constructor_declaration: 'function',
		lambda_expression: 'function',
		block: 'block',
		for_statement: 'block',
		enhanced_for_statement: 'block',
		try_with_resources_statement: 'block',
		catch_clause: 'block',
		switch_block: 'block',
	}),
	isName: node => node.type === 'identifier',
	skips: node => node.field === 'type'
		|| node.type === 'import_declaration'
		|| node.type === 'package_declaration'
		|| node.type === 'scoped_identifier'
		|| node.type === 'marker_annotation'
		|| node.type === 'annotation'
		|| node.type === 'type_arguments'
		|| node.type === 'type_parameters'
		|| (node.field === 'field' && node.parent?.type === 'field_access')
		|| (node.field === 'name' && !!node.parent && JAVA_NAMED_DECLARATIONS.has(node.parent.type)),
	inPattern: () => false,
	roleOf: top => javaRole(top),
};

const RULES_BY_GRAMMAR: Readonly<Record<string, IScopeRules>> = {
	typescript: JS_RULES,
	tsx: JS_RULES,
	javascript: JS_RULES,
	python: PYTHON_RULES,
	go: GO_RULES,
	rust: RUST_RULES,
	java: JAVA_RULES,
};

export function scopeRulesFor(grammar: string): IScopeRules | undefined {
	return RULES_BY_GRAMMAR[grammar];
}
