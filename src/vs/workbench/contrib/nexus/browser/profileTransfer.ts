/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { toErrorMessage } from '../../../../base/common/errorMessage.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { IFileDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { ITextEditorService } from '../../../services/textfile/common/textEditorService.js';
import { IUserDataProfileImportExportService, IUserDataProfileService, PROFILES_CATEGORY, PROFILE_FILTER } from '../../../services/userDataProfile/common/userDataProfile.js';
import { IUserDataProfilesEditor } from '../../userDataProfile/common/userDataProfile.js';
import { UserDataProfilesEditorInput } from '../../userDataProfile/browser/userDataProfilesEditor.js';

// NEXUS PATCH (#43): moving a setup to another machine, as two commands.
//
// **There is no sign-in sync in this product, on purpose.** Settings Sync needs a
// `configurationSync.store` in product.json and a server behind it; Microsoft's does not accept
// other clients, we found no maintained open one, and running our own would mean the reader's
// settings leave the machine for a place we chose. Profiles already write everything worth
// carrying to a `.code-profile` file, with no network and no account when "Local" is picked. What
// was missing is that nobody could find it: upstream's "Profiles: Export Profile..." only opens the
// Profiles editor, where exporting is one more button away, and import has no command at all - it
// is an item in the dropdown of that editor's New Profile button. These two commands do each in
// one step, from the palette and from the Setup walkthrough (`gettingStartedContent.ts`, whose
// buttons name these ids as literals - a `common` file cannot import from here).
//
// **Nothing secret is in the file, and that is upstream's doing, not ours.** API keys live in
// SecretStorage and extension state (the panel's chosen model, the Cloud tab's connections) in
// `ExtensionStorageService`, both as `StorageTarget.MACHINE`, and the profile's global state keeps
// `StorageTarget.USER` alone (`globalStateResource.ts`). `profileTransfer.test.ts` pins all three,
// so a rebase that moves any of them fails there rather than in someone's exported file.
//
// Upstream's own `userDataProfile.ts` is left alone: it is rewritten often enough that a patch in
// its `registerActions()` would conflict on every rebase. What that costs is a copy of the drop
// handler's few lines below, and if upstream renames what they call the build says so.

export const NEXUS_EXPORT_PROFILE_COMMAND_ID = 'nexus.profiles.exportCurrent';
export const NEXUS_IMPORT_PROFILE_COMMAND_ID = 'nexus.profiles.importFromFile';

registerAction2(class NexusExportCurrentProfileAction extends Action2 {
	constructor() {
		super({
			id: NEXUS_EXPORT_PROFILE_COMMAND_ID,
			title: localize2('nexus.profiles.exportCurrent', "Export Current Profile..."),
			category: PROFILES_CATEGORY,
			f1: true,
		});
	}

	// The same call the Profiles editor's Export... button makes, so the file is the same file. For
	// the Default profile it asks for a name first; then Local or GitHub. The choice is left to the
	// reader: GitHub needs a sign-in they would have to give on purpose, and forcing Local would
	// mean patching two upstream files. docs/MOVING-SETUP.md says to pick Local.
	async run(accessor: ServicesAccessor): Promise<void> {
		const userDataProfileImportExportService = accessor.get(IUserDataProfileImportExportService);
		const userDataProfileService = accessor.get(IUserDataProfileService);
		await userDataProfileImportExportService.exportProfile(userDataProfileService.currentProfile);
	}
});

registerAction2(class NexusImportProfileFromFileAction extends Action2 {
	constructor() {
		super({
			id: NEXUS_IMPORT_PROFILE_COMMAND_ID,
			title: localize2('nexus.profiles.importFromFile', "Import Profile from File..."),
			category: PROFILES_CATEGORY,
			f1: true,
		});
	}

	// What upstream does with a `.code-profile` dropped on the window, reached from a file dialog
	// instead. The Profiles editor then shows what the file holds and makes a new profile of it on
	// Create - or, when a profile of that name already exists, labels the button Replace and asks
	// before overwriting it. That is upstream's own import, unchanged.
	async run(accessor: ServicesAccessor): Promise<void> {
		const fileDialogService = accessor.get(IFileDialogService);
		const userDataProfileImportExportService = accessor.get(IUserDataProfileImportExportService);
		const editorService = accessor.get(IEditorService);
		const textEditorService = accessor.get(ITextEditorService);
		const notificationService = accessor.get(INotificationService);
		const instantiationService = accessor.get(IInstantiationService);

		const picked = await fileDialogService.showOpenDialog({
			canSelectFolders: false,
			canSelectFiles: true,
			canSelectMany: false,
			filters: PROFILE_FILTER,
			title: localize('nexus.profiles.importFromFile.dialog', "Select Profile File"),
		});
		const resource = picked?.[0];
		if (!resource) {
			return;
		}

		try {
			const template = await userDataProfileImportExportService.resolveProfileTemplate(resource);
			if (!template) {
				notificationService.warn(localize('nexus.profiles.importFromFile.invalid', "The selected file is not a profile."));
				await editorService.openEditor(textEditorService.createTextEditor({ resource }));
				return;
			}
		} catch (error) {
			// Not JSON at all, or a file that could not be read.
			notificationService.error(toErrorMessage(error));
			return;
		}

		const editor = await editorService.openEditor(new UserDataProfilesEditorInput(instantiationService)) as IUserDataProfilesEditor | undefined;
		await editor?.createNewProfile(resource);
	}
});
