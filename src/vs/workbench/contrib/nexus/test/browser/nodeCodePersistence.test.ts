/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { Range } from '../../../../../editor/common/core/range.js';
import { ITextModel } from '../../../../../editor/common/model.js';
import { IModelService } from '../../../../../editor/common/services/model.js';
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

	async function createNodeOverFunction(): Promise<NodeCodeController> {
		const controller = store.add(instantiationService.createInstance(NodeCodeController, editor));
		editor.setSelection(new Range(3, 1, 5, 2));
		await controller.createFromSelection();
		return controller;
	}

	test('a node is stored with the lines it was made from', async () => {
		await createNodeOverFunction();

		assert.deepStrictEqual(storedNodes().map(node => [node.startLineNumber, node.endLineNumber]), [[3, 5]]);
	});

	test('inserting lines above a node moves what is stored with it', async () => {
		const controller = await createNodeOverFunction();

		// Three lines land above the node, so it now covers 6-8 rather than 3-5.
		model.applyEdits([{ range: new Range(1, 1, 1, 1), text: 'const a = 1;\nconst b = 2;\nconst c = 3;\n' }]);
		controller.dispose();

		assert.deepStrictEqual(storedNodes().map(node => [node.startLineNumber, node.endLineNumber]), [[6, 8]]);
	});

	test('collapsing a node after an edit stores where the node actually is', async () => {
		const controller = await createNodeOverFunction();

		model.applyEdits([{ range: new Range(1, 1, 1, 1), text: 'const a = 1;\n' }]);
		controller.toggleAtLine(4); // the node moved down by one, so it now covers 4-6

		assert.deepStrictEqual(storedNodes().map(node => [node.startLineNumber, node.endLineNumber]), [[4, 6]]);
	});

	test('a batch of nodes is created whole or not at all', async () => {
		const controller = store.add(instantiationService.createInstance(NodeCodeController, editor));

		const rejected = await controller.createNodes([
			{ startLineNumber: 1, endLineNumber: 2 },
			{ startLineNumber: 2, endLineNumber: 4 }, // overlaps the one above
		]);
		const nodesAfterRejection = controller.getNodes().length;
		const accepted = await controller.createNodes([
			{ startLineNumber: 1, endLineNumber: 2 },
			{ startLineNumber: 3, endLineNumber: 5 },
		]);

		assert.deepStrictEqual({
			rejectedCreated: rejected.created.length,
			rejectedReasons: rejected.rejected.map(entry => entry.reason),
			nodesAfterRejection, // nothing was left behind
			acceptedCount: accepted.created.length,
			ranges: controller.getNodes().map(node => [node.startLineNumber, node.endLineNumber]),
		}, {
			rejectedCreated: 0,
			rejectedReasons: ['crosses another node in the same request'],
			nodesAfterRejection: 0,
			acceptedCount: 2,
			ranges: [[1, 2], [3, 5]],
		});
	});

	test('listing nodes reports where they are now, not where they were made', async () => {
		const controller = await createNodeOverFunction();

		model.applyEdits([{ range: new Range(1, 1, 1, 1), text: 'const a = 1;\nconst b = 2;\n' }]);

		assert.deepStrictEqual(controller.getNodes().map(node => [node.startLineNumber, node.endLineNumber]), [[5, 7]]);
	});

	test('ports can be inferred for a range without creating anything', async () => {
		const controller = store.add(instantiationService.createInstance(NodeCodeController, editor));

		const ports = await controller.portsForRange(3, 5);

		assert.deepStrictEqual({ ...ports, nodes: controller.getNodes().length }, {
			inputs: [],
			outputs: ['work'],
			nodes: 0,
		});
	});

	test('a node keeps its code when the file is rewritten around it from outside', async () => {
		const controller = await createNodeOverFunction();

		// What a git checkout or an agent writing the file does to an open editor: the model service
		// replaces everything from the first changed line to the last in one edit, node included.
		instantiationService.get(IModelService).updateModel(model, [
			'// generated',
			'const source = load();',
			'',
			'function work(input) {',
			'\treturn transform(input);',
			'}',
			'',
			'export const result = work(source) ?? fallback;',
		].join('\n'));
		controller.dispose();

		assert.deepStrictEqual(storedNodes().map(node => [node.startLineNumber, node.endLineNumber]), [[4, 6]]);
	});

	test('a node finds its code again when the file changed while it was not open', async () => {
		(await createNodeOverFunction()).dispose();

		model.setValue(['import { load } from "./load";', '', SOURCE].join('\n'));
		const reopened = store.add(instantiationService.createInstance(NodeCodeController, editor));

		assert.deepStrictEqual(reopened.getNodes().map(node => [node.startLineNumber, node.endLineNumber]), [[5, 7]]);
	});

	test('nodes nest, never cross, and the cursor folds the innermost one it can see', async () => {
		const controller = store.add(instantiationService.createInstance(NodeCodeController, editor));
		await controller.createNodes([{ startLineNumber: 3, endLineNumber: 5, collapsed: false, name: 'work' }]);
		editor.setSelection(new Range(1, 1, 7, 1));
		await controller.createFromSelection();
		editor.setSelection(new Range(4, 1, 7, 5));
		await controller.createFromSelection(); // would cut both in half

		const states = [controller.getNodes().map(node => [node.startLineNumber, node.endLineNumber, node.collapsed])];
		controller.toggleAtLine(4); // only the outer node can be seen, so it opens
		states.push(controller.getNodes().map(node => [node.startLineNumber, node.endLineNumber, node.collapsed]));
		controller.toggleAtLine(4); // now the inner one is the innermost under the cursor
		states.push(controller.getNodes().map(node => [node.startLineNumber, node.endLineNumber, node.collapsed]));

		assert.deepStrictEqual(states, [
			[[1, 6, true], [3, 5, false]],
			[[1, 6, false], [3, 5, false]],
			[[1, 6, false], [3, 5, true]],
		]);
	});

	test('a collapsed node cut into by a reload follows its code', async () => {
		const controller = await createNodeOverFunction();

		// The body changed and a line was added at the end, so the reload's single edit runs from
		// the node's first line to the end of the file.
		instantiationService.get(IModelService).updateModel(model, [
			'const source = load();',
			'',
			'function work(input) {',
			'\treturn transform(input) ?? input;',
			'}',
			'',
			'export const result = work(source);',
			'export default result;',
		].join('\n'));

		assert.deepStrictEqual(controller.getNodes().map(node => [node.startLineNumber, node.endLineNumber]), [[3, 5]]);
	});

	test('an expanded node cut into by a reload follows its code too', async () => {
		const controller = store.add(instantiationService.createInstance(NodeCodeController, editor));
		await controller.createNodes([{ startLineNumber: 3, endLineNumber: 5, collapsed: false }]);

		// A line added at the top and the node's first line changed: the reload's one edit runs from
		// line 2 into the node and stops inside it.
		instantiationService.get(IModelService).updateModel(model, [
			'const source = load();',
			'const extra = 1;',
			'',
			'function work(input, options) {',
			'\treturn transform(input);',
			'}',
			'',
			'export const result = work(source);',
		].join('\n'));

		assert.deepStrictEqual(controller.getNodes().map(node => [node.startLineNumber, node.endLineNumber]), [[4, 6]]);
	});

	function useLines(lines: string[]): ITextModel {
		const other = store.add(instantiateTextModel(instantiationService, lines.join('\n'), null, {}, URI.parse('file:///workspace/other.ts')));
		editor.setModel(other);
		return other;
	}

	test('a nested node edited into its parent\'s lines goes, and the parent keeps following edits', async () => {
		const other = useLines(Array.from({ length: 12 }, (_, index) => `const v${index + 1} = ${index + 1};`));
		const controller = store.add(instantiationService.createInstance(NodeCodeController, editor));
		await controller.createNodes([
			{ startLineNumber: 5, endLineNumber: 10, collapsed: false, name: 'outer' },
			{ startLineNumber: 5, endLineNumber: 8, collapsed: false, name: 'inner' },
		]);

		other.applyEdits([{ range: new Range(8, other.getLineMaxColumn(8), 10, other.getLineMaxColumn(10)), text: '' }]);
		other.applyEdits([{ range: new Range(1, 1, 1, 1), text: 'a();\nb();\nc();\n' }]);

		assert.deepStrictEqual(controller.getNodes().map(node => [node.name, node.startLineNumber, node.endLineNumber]), [['outer', 8, 11]]);
	});

	test('replacing the whole file never leaves two nodes on the same lines', async () => {
		const other = useLines(Array(6).fill('alpha = 1;'));
		const controller = store.add(instantiationService.createInstance(NodeCodeController, editor));
		await controller.createNodes([{ startLineNumber: 1, endLineNumber: 6 }, { startLineNumber: 3, endLineNumber: 6 }]);

		other.setValue(Array(4).fill('alpha = 1;').join('\n'));

		assert.deepStrictEqual(controller.getNodes().map(node => [node.startLineNumber, node.endLineNumber]), [[1, 4]]);
	});

	test('a node whose code is deleted down to one line goes', async () => {
		const controller = store.add(instantiationService.createInstance(NodeCodeController, editor));
		await controller.createNodes([{ startLineNumber: 3, endLineNumber: 6, collapsed: false }]);

		model.applyEdits([{ range: new Range(3, 5, 6, 1), text: '' }]);

		assert.deepStrictEqual(controller.getNodes(), []);
	});

	test('a node whose lines are deleted does not survive in storage', async () => {
		const controller = await createNodeOverFunction();

		model.applyEdits([{ range: new Range(3, 1, 6, 1), text: '' }]);
		controller.dispose();

		assert.deepStrictEqual(storedNodes(), []);
	});
});
