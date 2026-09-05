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
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { TestInstantiationService } from '../../../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { NexusInlineEditController } from '../../browser/inlineEditController.js';

const RESOURCE = URI.parse('file:///workspace/checkout.ts');
const SOURCE = [
	'export function checkout(items) {',
	'\tconst total = items.reduce(sum, 0);',
	'\treturn total;',
	'}',
].join('\n');

/** The line the prompt bar rewrites in every test here, whole. */
const REGION = new Range(2, 1, 2, Number.MAX_SAFE_INTEGER);

suite('Nexus - a change written a piece at a time', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	let instantiationService: TestInstantiationService;
	let model: ITextModel;
	let editor: ITestCodeEditor;
	let controller: NexusInlineEditController;
	/** Every settled proposal, as the panel would be told about it. */
	let told: { id: unknown; accepted: unknown }[];

	setup(() => {
		instantiationService = workbenchInstantiationService(undefined, store);
		told = [];
		instantiationService.stub(ICommandService, {
			executeCommand: (_command: string, id: unknown, accepted: unknown) => {
				told.push({ id, accepted });
				return Promise.resolve(undefined);
			},
		} as unknown as ICommandService);
		model = store.add(instantiateTextModel(instantiationService, SOURCE, null, {}, RESOURCE));
		editor = store.add(instantiateTestCodeEditor(instantiationService, model));
		controller = store.add(instantiationService.createInstance(NexusInlineEditController, editor));
	});

	function stream(...frames: readonly string[]): void {
		controller.begin(REGION, { id: 'run-1', toolbar: false });
		for (const frame of frames) {
			controller.write(frame);
		}
		controller.settle();
	}

	test('the region empties before anything has arrived, so the gesture is visible at once', () => {
		controller.begin(REGION, { id: 'run-1', toolbar: false });

		assert.strictEqual(model.getLineContent(2), '');
		assert.strictEqual(model.getLineCount(), 4);
	});

	test('each frame replaces the last, rather than being added to it', () => {
		stream('\tconst t', '\tconst total = 1;', '\tconst total = 1;\n\tconst tax = 2;');

		assert.strictEqual(model.getValue(), [
			'export function checkout(items) {',
			'\tconst total = 1;',
			'\tconst tax = 2;',
			'\treturn total;',
			'}',
		].join('\n'));
	});

	// The reply can shrink as well as grow - a fence closing, a tail that was about to become one -
	// which is why every frame is the whole of the code so far. A protocol that could only append
	// would leave the last frame's tail sitting in the file with nothing to remove it.
	test('a frame that is shorter than the last one leaves nothing of it behind', () => {
		stream('\tconst total = 1;\n\tconst tax = 2;\n```', '\tconst total = 1;');

		assert.strictEqual(model.getValue(), SOURCE.replace('\tconst total = items.reduce(sum, 0);', '\tconst total = 1;'));
	});

	test('accepting keeps what arrived', () => {
		stream('\tconst total = 1;');
		controller.accept();

		assert.strictEqual(model.getLineContent(2), '\tconst total = 1;');
		assert.strictEqual(controller.hasPending, false);
	});

	test('rejecting puts back exactly what was there', () => {
		stream('\tconst total = 1;\n\tconst tax = 2;');
		controller.reject();

		assert.strictEqual(model.getValue(), SOURCE);
		assert.strictEqual(controller.hasPending, false);
	});

	// The whole point of pushing one undo stop before the first frame and none between them: the
	// editor's edit stack appends to the element it already has while one is open, so however many
	// frames a change arrived in, it is one Ctrl+Z.
	test('a whole streamed change is a single undo', () => {
		stream('\tconst a = 1;', '\tconst a = 1;\n\tconst b = 2;', '\tconst a = 1;\n\tconst b = 2;\n\tconst c = 3;');
		controller.accept();

		model.undo();

		assert.strictEqual(model.getValue(), SOURCE);
	});

	test('what the reader typed before the change is not taken back with it', () => {
		editor.setSelection(new Range(1, 1, 1, 1));
		editor.trigger('test', 'type', { text: '// mine\n' });
		const typed = model.getValue();

		stream('\tconst a = 1;');
		controller.accept();
		model.undo();

		assert.strictEqual(model.getValue(), typed);
	});

	test('the lines that went are drawn, and the lines that arrived are marked', () => {
		stream('\tconst total = 1;\n\tconst tax = 2;');

		assert.deepStrictEqual(
			[controller.pendingRange?.startLineNumber, controller.pendingRange?.endLineNumber],
			[2, 3]);
	});

	// One editor shows many files. The range a proposal holds is a range in one of them, and the
	// decorations and the toolbar are drawn over whatever is on screen - so a proposal left alive
	// through a tab switch offers Accept and Reject over somebody else's code at the same line
	// numbers, and Reject writes the first file's lines into the second.
	// One editor shows many files, and a panel answer that changes two of them opens each in turn
	// through this same editor. The proposal is not the drawing: it waits in the document it belongs
	// to, and is drawn again on the way back. Reverting it here instead told the panel its first
	// change had been rejected while the panel was still saying it was waiting.
	test('a proposal waits while its file is off screen, and is drawn again on the way back', () => {
		stream('\tconst total = 1;');
		const other = store.add(instantiateTextModel(instantiationService, 'const other = 1;\n'));

		editor.setModel(other);

		assert.strictEqual(model.getLineContent(2), '\tconst total = 1;', 'the change was reverted');
		assert.strictEqual(controller.hasPending, false, 'it is offered over the wrong file');
		assert.deepStrictEqual(told, [], 'the panel was told it had been answered');

		editor.setModel(model);

		assert.strictEqual(controller.hasPending, true, 'it did not come back');
		controller.reject();
		assert.strictEqual(model.getValue(), SOURCE);
	});

	// The bar draws the pair itself while it is up, so the floating one is suppressed. The commonest
	// way for the bar to close is the reader opening another file - by which time the editor is
	// showing that one - so the hand-back has to name the file it is about, or the change comes back
	// on screen highlighted with nothing anywhere offering to accept or reject it.
	test('a proposal handed back while its file is off screen is still answerable on the way back', () => {
		stream('\tconst total = 1;');
		const other = store.add(instantiateTextModel(instantiationService, 'const other = 1;\n'));

		editor.setModel(other);
		controller.showToolbar(model);
		editor.setModel(model);

		assert.strictEqual(controller.hasPending, true);
		controller.accept();
		assert.strictEqual(model.getLineContent(2), '\tconst total = 1;');
		assert.deepStrictEqual(told, [{ id: 'run-1', accepted: true }]);
	});

	test('a change is never answered against a file it is not in', () => {
		stream('\tconst total = 1;');
		const other = store.add(instantiateTextModel(instantiationService, 'const other = 1;\n'));

		editor.setModel(other);
		controller.reject();
		controller.accept();

		assert.strictEqual(other.getValue(), 'const other = 1;\n');
	});

	test('a proposal nobody answered is put back before the next one in the same file starts', () => {
		stream('\tconst total = 1;');
		const settled: boolean[] = [];
		store.add(controller.onDidSettle(one => settled.push(one.accepted)));

		controller.begin(new Range(3, 1, 3, Number.MAX_SAFE_INTEGER), { id: 'run-2', toolbar: false });
		controller.write('\treturn 0;');
		controller.settle();

		assert.strictEqual(model.getLineContent(2), '\tconst total = items.reduce(sum, 0);');
		assert.strictEqual(model.getLineContent(3), '\treturn 0;');
		assert.deepStrictEqual(settled, [false]);
	});

	// The range the panel finds for a deletion starts and ends mid-line, and a proposal written over
	// the whole of its first line instead took the line below it with it - proven here, because it
	// shipped.
	test('a region that is not whole lines takes exactly the characters it was given', () => {
		const deletion = new Range(2, 1, 3, 1);
		controller.begin(deletion, { id: 'run-1', toolbar: false });
		controller.write('');
		controller.settle();

		assert.strictEqual(model.getValue(), 'export function checkout(items) {\n\treturn total;\n}');
		controller.reject();
		assert.strictEqual(model.getValue(), SOURCE);
	});

	// Nothing re-tracks a remembered pair of line numbers. Somebody typing above the change moves it,
	// and Reject then wrote the original band a line too high, destroying a line of real code.
	test('a change typed above still knows where it is', () => {
		stream('\tconst total = 1;');

		model.applyEdits([{ range: new Range(1, 1, 1, 1), text: '// mine\n// and mine\n' }]);
		controller.reject();

		assert.strictEqual(model.getValue(), `// mine\n// and mine\n${SOURCE}`);
	});
});
