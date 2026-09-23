/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise } from '../../../../../base/common/async.js';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { Range } from '../../../../../editor/common/core/range.js';
import { Selection } from '../../../../../editor/common/core/selection.js';
import { ITextModel } from '../../../../../editor/common/model.js';
import { ITestCodeEditor, instantiateTestCodeEditor } from '../../../../../editor/test/browser/testCodeEditor.js';
import { instantiateTextModel } from '../../../../../editor/test/common/testTextModel.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { TestInstantiationService } from '../../../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { INotification, INotificationHandle, INotificationService } from '../../../../../platform/notification/common/notification.js';
import { TestNotificationService } from '../../../../../platform/notification/test/common/testNotificationService.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { NexusInlineEditController } from '../../browser/inlineEditController.js';
import { INexusPromptOutcome, INexusPromptRequest, NexusInlinePromptController } from '../../browser/inlinePrompt.js';

const RESOURCE = URI.parse('file:///workspace/cart.ts');
const SOURCE = [
	'export function total(items) {',
	'\tlet sum = \'\';',
	'\tfor (const item of items) {',
	'\t\tsum += item.price;',
	'\t}',
	'\treturn sum;',
	'}',
].join('\n');

/** Everything the bar says in a notification, so a refusal can be seen to have been said. */
class RecordingNotificationService extends TestNotificationService {
	readonly said: string[] = [];
	override notify(notification: INotification): INotificationHandle {
		this.said.push(String(notification.message));
		return super.notify(notification);
	}
}

const FIX = 'Fix this error (ts 2322) on the line `sum += item.price;`: Type \'number\' is not assignable to type \'string\'.';

suite('Nexus - the prompt bar opened from a problem', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	let instantiationService: TestInstantiationService;
	let model: ITextModel;
	let editor: ITestCodeEditor;
	let controller: NexusInlinePromptController;
	/** What the extension was asked, in order. */
	let asked: INexusPromptRequest[];
	/** The answer every run waits for, so a test decides when the model has finished. */
	let answer: DeferredPromise<INexusPromptOutcome>;
	let notifications: RecordingNotificationService;

	setup(() => {
		instantiationService = workbenchInstantiationService(undefined, store);
		asked = [];
		answer = new DeferredPromise<INexusPromptOutcome>();
		notifications = new RecordingNotificationService();
		instantiationService.stub(INotificationService, notifications);
		instantiationService.stub(ICommandService, {
			executeCommand: (command: string, request: unknown) => {
				if (command === 'nexusAi.inlinePrompt.run') {
					asked.push(request as INexusPromptRequest);
					return answer.p;
				}
				if (command === 'nexusAi.inlinePrompt.describe') {
					return Promise.resolve({ model: 'qwen2.5-coder:7b', ready: true });
				}
				return Promise.resolve(undefined);
			},
		} as unknown as ICommandService);
		model = store.add(instantiateTextModel(instantiationService, SOURCE, null, {}, RESOURCE));
		editor = store.add(instantiateTestCodeEditor(instantiationService, model));
		editor.registerAndInstantiateContribution(NexusInlineEditController.ID, NexusInlineEditController);
		controller = editor.registerAndInstantiateContribution(NexusInlinePromptController.ID, NexusInlinePromptController);
	});

	teardown(async () => {
		// Whatever is still asking is answered, so nothing outlives the test that started it.
		answer.complete({ ok: false });
		await answer.p;
	});

	// There is nothing left for the reader to type: the box already says what they want, and making
	// them press Enter on it would be a step for its own sake.
	test('it opens over the lines it was handed and sends the sentence without anybody pressing Enter', () => {
		const opened = controller.ask(1, 7, FIX);
		assert.deepStrictEqual({ opened, asked: asked.map(one => ({ code: one.code, indent: one.indent, instruction: one.instruction, resource: one.resource })) }, {
			opened: true,
			asked: [{ code: SOURCE, indent: '', instruction: FIX, resource: RESOURCE.toString() }],
		});
	});

	test('lines past the end of a file that got shorter are kept inside it', () => {
		controller.ask(4, 400, FIX);
		assert.deepStrictEqual(asked.map(one => one.code), [['\t\tsum += item.price;', '\t}', '\treturn sum;', '}'].join('\n')]);
	});

	// Asking again over a change nobody has answered would throw that change away on its behalf.
	test('it will not ask over a change that is still being written', () => {
		const first = controller.ask(1, 7, FIX);
		const second = controller.ask(4, 4, 'Something else');
		assert.deepStrictEqual({ first, second, asked: asked.map(one => one.instruction) }, { first: true, second: false, asked: [FIX] });
	});

	// Refused and said: a click that does nothing, with nothing saying why, is a row that looks broken.
	test('a file nobody may write to is not asked about, and says so; an empty sentence is not asked either', () => {
		const empty = controller.ask(1, 7, '   ');
		editor.updateOptions({ readOnly: true });
		const readOnly = controller.ask(1, 7, FIX);
		assert.deepStrictEqual({ empty, readOnly, asked: asked.length, said: notifications.said.length }, { empty: false, readOnly: false, asked: 0, said: 1 });
	});

	// The panel's change, waiting on its floating pair. Sending would put it back unanswered - and the
	// lines chosen for the fix were counted with it in the file, so they would be the wrong lines.
	test('it will not ask over a change somebody else proposed in this file', () => {
		const edits = NexusInlineEditController.get(editor)!;
		edits.propose(new Range(2, 1, 2, Number.MAX_SAFE_INTEGER), '\tlet sum = 0;', 'panel-1');
		const opened = controller.ask(1, 7, FIX);
		assert.deepStrictEqual({ opened, asked: asked.length, stillProposed: edits.hasPending, said: notifications.said.length }, { opened: false, asked: 0, stillProposed: true, said: 1 });
	});

	// A bar opened with Ctrl+K and left with nothing sent is the reader having changed their mind.
	test('a bar open with nothing sent gives way to the fix', () => {
		editor.setSelection(new Selection(4, 1, 4, 1));
		controller.start();
		const opened = controller.ask(1, 7, FIX);
		assert.deepStrictEqual({ opened, asked: asked.map(one => one.instruction) }, { opened: true, asked: [FIX] });
	});

	test('more than one gesture\'s worth of lines is refused before anything leaves the file, and said', () => {
		const long = store.add(instantiateTextModel(instantiationService, 'x\n'.repeat(250), null, {}, URI.parse('file:///workspace/long.ts')));
		editor.setModel(long);
		const opened = controller.ask(1, 250, FIX);
		assert.deepStrictEqual({ opened, asked: asked.length, said: notifications.said.length, untouched: long.getLineCount() }, { opened: false, asked: 0, said: 1, untouched: 251 });
	});
});
