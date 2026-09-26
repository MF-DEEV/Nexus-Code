/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { Event } from '../../../../../base/common/event.js';
import { URI } from '../../../../../base/common/uri.js';
import { IStorage } from '../../../../../base/parts/storage/common/storage.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { CommandsRegistry } from '../../../../../platform/commands/common/commands.js';
import { IEncryptionService, KnownStorageProvider } from '../../../../../platform/encryption/common/encryptionService.js';
import { ExtensionStorageService } from '../../../../../platform/extensionManagement/common/extensionStorage.js';
import { NullLogService } from '../../../../../platform/log/common/log.js';
import { BaseSecretStorageService } from '../../../../../platform/secrets/common/secrets.js';
import { InMemoryStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { isUserDataProfile, IUserDataProfile, toUserDataProfile } from '../../../../../platform/userDataProfile/common/userDataProfile.js';
import { IAnyWorkspaceIdentifier } from '../../../../../platform/workspace/common/workspace.js';
import { AbstractUserDataProfileStorageService } from '../../../../../platform/userDataProfile/common/userDataProfileStorageService.js';
import { GlobalStateResource } from '../../../../services/userDataProfile/browser/globalStateResource.js';
import { TestProductService } from '../../../../test/common/workbenchTestServices.js';
import { walkthroughs } from '../../../welcomeGettingStarted/common/gettingStartedContent.js';
import { NEXUS_EXPORT_PROFILE_COMMAND_ID, NEXUS_IMPORT_PROFILE_COMMAND_ID } from '../../browser/profileTransfer.js';

/**
 * The Default profile's storage as a desktop or browser window has it: `isProfileUsingDefaultStorage`
 * makes the profile scope the application database itself, which is where secrets are kept. Both
 * scopes report changes, as the real services do, so neither keeps a stale list of key targets.
 */
class DefaultProfileStorageService extends InMemoryStorageService {

	constructor(private readonly profile: IUserDataProfile) {
		super();
		this._register(this.getStorage(StorageScope.APPLICATION).onDidChangeStorage(e => this.emitDidChangeValue(StorageScope.PROFILE, e)));
	}

	protected override getStorage(scope: StorageScope): IStorage {
		return super.getStorage(scope === StorageScope.PROFILE ? StorageScope.APPLICATION : scope);
	}

	override hasScope(scope: IAnyWorkspaceIdentifier | IUserDataProfile): boolean {
		return isUserDataProfile(scope) && scope.id === this.profile.id;
	}
}

/** The window's own storage is the current profile's, so no second database is ever made. */
class CurrentProfileStorageService extends AbstractUserDataProfileStorageService {
	readonly onDidChange = Event.None;
	protected createStorageDatabase(): never {
		throw new Error('the current profile is read from the window storage');
	}
}

class TestEncryptionService implements IEncryptionService {
	_serviceBrand: undefined;
	async setUsePlainTextEncryption(): Promise<void> { }
	async getKeyStorageProvider(): Promise<KnownStorageProvider> { return KnownStorageProvider.basicText; }
	async encrypt(value: string): Promise<string> { return `encrypted+${value}`; }
	async decrypt(value: string): Promise<string> { return value.substring('encrypted+'.length); }
	async isEncryptionAvailable(): Promise<boolean> { return true; }
}

suite('Nexus profile transfer', () => {

	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	// What a `.code-profile` file carries as UI state is `GlobalStateResource.getContent`. Here the
	// Nexus AI extension's three kinds of state go in through the code that really writes them: its
	// Cloud tab key through SecretStorage, its chosen model and cloud connections through extension
	// state. Only the one ordinary user-level key may come out. If a rebase moves secrets or extension
	// state to `StorageTarget.USER`, or drops the filter that keeps everything else out, this fails.
	test('an exported profile carries no secret and no extension state', async () => {
		const profile: IUserDataProfile = { ...toUserDataProfile('default', 'Default', URI.file('/user'), URI.file('/cache')), isDefault: true };
		const storageService = disposables.add(new DefaultProfileStorageService(profile));
		const logService = new NullLogService();

		const secrets = disposables.add(new BaseSecretStorageService(false, storageService, new TestEncryptionService(), logService));
		await secrets.set(JSON.stringify({ extensionId: 'nexus-code.nexus-ai', key: 'nexusAi.cloud.openai' }), 'sk-CANARY');

		const extensionStorage = disposables.add(new ExtensionStorageService(storageService, TestProductService, logService));
		extensionStorage.setExtensionState('nexus-code.nexus-ai', {
			'nexusAi.model': 'canary-model',
			'nexusAi.cloud.connections': { openai: { baseUrl: 'http://127.0.0.1:8765/v1' } },
		}, true);

		storageService.store('workbench.panel.canary', 'visible', StorageScope.PROFILE, StorageTarget.USER);

		const profileStorage = disposables.add(new CurrentProfileStorageService(false, storageService));
		const globalState = new GlobalStateResource(storageService, profileStorage, logService);

		assert.deepStrictEqual(JSON.parse(await globalState.getContent(profile)), { storage: { 'workbench.panel.canary': 'visible' } });
	});

	// The walkthrough names the commands as string literals, since a `common` file cannot import
	// them; a renamed command would leave its button doing nothing without a word.
	test('the walkthrough step names commands that exist', () => {
		const step = walkthroughs.find(w => w.id === 'Setup')?.content.steps.find(s => s.id === 'nexusProfileTransfer');
		const named = [...(step?.description ?? '').matchAll(/\(command:(?<id>[\w.]+)\)/g)].map(m => m.groups?.id);
		const completedBy = (step?.completionEvents ?? []).map(e => e.replace(/^onCommand:/, ''));

		assert.deepStrictEqual({ named, completedBy, registered: named.map(id => !!id && !!CommandsRegistry.getCommand(id)) }, {
			named: [NEXUS_EXPORT_PROFILE_COMMAND_ID, NEXUS_IMPORT_PROFILE_COMMAND_ID],
			completedBy: [NEXUS_EXPORT_PROFILE_COMMAND_ID, NEXUS_IMPORT_PROFILE_COMMAND_ID],
			registered: [true, true],
		});
	});
});
