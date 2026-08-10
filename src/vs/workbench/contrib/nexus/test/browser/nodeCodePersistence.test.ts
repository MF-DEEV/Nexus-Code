/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { Range } from '../../../../../editor/common/core/range.js';
import { ITextModel } from '../../../../../editor/common/model.js';
import { ITestCodeEditor, instantiateTestCodeEditor } from '../../../../../editor/test/browser/testCodeEditor.js';
import { instantiateTextModel } from '../../../../../editor/test/common/testTextModel.js';
import { TestInstantiationService } from '../../../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { IStorageService, StorageScope } from '../../../../../platform/storage/common/storage.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { INodeCode } from '../../common/nodeCode.js';
import { NodeCodeController } from '../../browser/nodeCodeController.js';

const RESOURCE = URI.parse('file:///workspace/sample.ts');
const SOURCE = [
	'const source = load();',
	'',
	'function work(input) {',
	'\treturn transform(input);',
	'}',
	'',
	'export const result = work(source);',
].join('\n');

suite('Nexus - Node-Code persistence', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	let instantiationService: TestInstantiationService;
	let model: ITextModel;
	let editor: ITestCodeEditor;

	setup(() => {
		instantiationService = workbenchInstantiationService(undefined, store);
		model = store.add(instantiateTextModel(instantiationService, SOURCE, null, {}, RESOURCE));
		editor = store.add(instantiateTestCodeEditor(instantiationService, model));
	});

	function storedNodes(): INodeCode[] {
		const raw = instantiationService.get(IStorageService).get(`nexus.nodeCode:${RESOURCE.toString()}`, StorageScope.WORKSPACE);
		return raw ? JSON.parse(raw) as INodeCode[] : [];
	}

	function createNodeOverFunction(): NodeCodeController {
		const controller = store.add(instantiationService.createInstance(NodeCodeController, editor));
		editor.setSelection(new Range(3, 1, 5, 2));
		controller.createFromSelection();
		return controller;
	}

	test('a node is stored with the lines it was made from', () => {
		createNodeOverFunction();

		assert.deepStrictEqual(storedNodes().map(node => [node.startLineNumber, node.endLineNumber]), [[3, 5]]);
	});

	test('inserting lines above a node moves what is stored with it', () => {
		const controller = createNodeOverFunction();

		// Three lines land above the node, so it now covers 6-8 rather than 3-5.
		model.applyEdits([{ range: new Range(1, 1, 1, 1), text: 'const a = 1;\nconst b = 2;\nconst c = 3;\n' }]);
		controller.dispose();

		assert.deepStrictEqual(storedNodes().map(node => [node.startLineNumber, node.endLineNumber]), [[6, 8]]);
	});

	test('collapsing a node after an edit stores where the node actually is', () => {
		const controller = createNodeOverFunction();

		model.applyEdits([{ range: new Range(1, 1, 1, 1), text: 'const a = 1;\n' }]);
		controller.toggleAtLine(4); // the node moved down by one, so it now covers 4-6

		assert.deepStrictEqual(storedNodes().map(node => [node.startLineNumber, node.endLineNumber]), [[4, 6]]);
	});

	test('a node whose lines are deleted does not survive in storage', () => {
		const controller = createNodeOverFunction();

		model.applyEdits([{ range: new Range(3, 1, 6, 1), text: '' }]);
		controller.dispose();

		assert.deepStrictEqual(storedNodes(), []);
	});
});
