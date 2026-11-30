/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise } from '../../../base/common/async.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../base/test/common/utils.js';
import { ICommandService } from '../../../platform/commands/common/commands.js';
import { Severity } from '../../../platform/notification/common/notification.js';
import { InMemoryStorageService } from '../../../platform/storage/common/storage.js';
import { NotificationService } from '../../services/notification/common/notificationService.js';
import { StudioNotificationInbox } from '../../browser/studioNotificationInbox.js';

suite('StudioNotificationInbox', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	function setup() {
		const storage = disposables.add(new InMemoryStorageService());
		const notifications = disposables.add(new NotificationService(storage));
		const account = new DeferredPromise<unknown>();
		const commands = {
			_serviceBrand: undefined,
			onWillExecuteCommand: () => ({ dispose() { } }),
			onDidExecuteCommand: () => ({ dispose() { } }),
			executeCommand: async (id: string) => id === 'studio.internalGetAccountMenuState' ? account.p : undefined,
		} as unknown as ICommandService;
		return { account, inbox: disposables.add(new StudioNotificationInbox(storage, notifications, commands)), notifications };
	}

	async function ready(account: DeferredPromise<unknown>) {
		account.complete({ localProfile: true });
		await new Promise<void>(resolve => setTimeout(resolve, 0));
	}

	test('observe-only launchpad does not collect its own notifications while a project window does', async () => {
		const launchpadSetup = setup();
		const projectSetup = setup();
		launchpadSetup.inbox.observeOnly();
		await ready(launchpadSetup.account);
		await ready(projectSetup.account);
		const notification = { severity: Severity.Error, message: 'Studio runtime failure', source: { id: 'studio.studio-workstation', label: 'SteamHarness Workstation' } };
		launchpadSetup.notifications.notify(notification);
		projectSetup.notifications.notify(notification);
		assert.deepStrictEqual({ launchpad: launchpadSetup.inbox.list(), project: projectSetup.inbox.list().map(notice => notice.title) }, { launchpad: [], project: ['Studio runtime failure'] });
	});
});
