/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { Emitter } from '../../../base/common/event.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../base/test/common/utils.js';
import { ICommandService, type ICommandEvent } from '../../../platform/commands/common/commands.js';
import { InMemoryStorageService } from '../../../platform/storage/common/storage.js';
import { StudioNotificationInbox } from '../../browser/studioNotificationInbox.js';

suite('Studio notification account isolation', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();
	test('does not apply a response from a prior account', async () => {
		const executed = disposables.add(new Emitter<ICommandEvent>());
		let resolve!: (result: object) => void;
		const pending = new Promise<object>(r => resolve = r);
		const commands = { onDidExecuteCommand: executed.event,
			executeCommand: async (command: string, owner: string) => command === 'studio.internalGetAccountMenuState' ? undefined : owner === 'a' ? pending : { unread: 0 }
		} as unknown as ICommandService;
		const inbox = disposables.add(new StudioNotificationInbox(disposables.add(new InMemoryStorageService()), commands));
		const change = (workspaceOwner: string) => executed.fire({ commandId: 'studio.internalUpdateAccountMenuState', args: [{ workspaceOwner }] });
		change('a');
		const request = inbox.request({ kind: 'page' });
		change('b');
		resolve({ unread: 4 });
		await assert.rejects(request);
		assert.strictEqual(inbox.hasUnread(), false);
		assert.strictEqual(inbox.scope, 'b');
	});
});
