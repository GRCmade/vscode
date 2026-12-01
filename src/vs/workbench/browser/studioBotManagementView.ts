/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { mainWindow } from '../../base/browser/window.js';
import { RunOnceScheduler } from '../../base/common/async.js';
import { CancellationTokenSource } from '../../base/common/cancellation.js';
import { Event } from '../../base/common/event.js';
import { DisposableStore, toDisposable } from '../../base/common/lifecycle.js';
import type { IContextKeyService } from '../../platform/contextkey/common/contextkey.js';
import type { IWebviewService } from '../contrib/webview/browser/webview.js';
import type { IWebviewViewService } from '../contrib/webviewView/browser/webviewViewService.js';
import type { LibraryBotModal } from './studioLaunchpadLibrary.js';

export function mountStudioBotManagement(kind: 'settings' | 'memory' | 'artifacts', input: { uri: string; projectId?: string; entryId?: string; owner: string | null }, modal: LibraryBotModal, webviews: IWebviewService, webviewViews: IWebviewViewService, contextKeys: IContextKeyService) {
	const { surface, title } = modal;
	const lifetime = modal.lifetime.add(new DisposableStore());
	const fail = (reason?: 'untrusted') => { modal.fail(reason); lifetime.dispose(); };
	const viewType = 'studio.launchpadBotManagement';
	const source = new CancellationTokenSource();
	lifetime.add(toDisposable(() => source.dispose(true)));
	const webview = lifetime.add(webviews.createWebviewElement({ providedViewType: viewType, title, options: {}, contentOptions: {}, extension: undefined }));
	webview.setContextKeyService(lifetime.add(contextKeys.createScoped(surface)));
	webview.state = JSON.stringify({ kind, uri: input.uri, projectId: input.projectId, entryId: input.entryId, owner: input.owner });
	const deadline = lifetime.add(new RunOnceScheduler(() => fail(), 15_000));
	lifetime.add(webview.onFatalError(() => fail()));
	lifetime.add(webview.onMessage(({ message }) => {
		if (lifetime.isDisposed) { return; }
		if (message?.type === 'ready' && deadline.isScheduled()) {
			deadline.cancel(); modal.ready(); webview.focus();
		} else if (message?.type === 'unavailable' && deadline.isScheduled()) {
			fail(message.status === 'untrusted' ? 'untrusted' : undefined);
		} else if (message?.type === 'close') { modal.close(); }
	}));
	webview.mountTo(surface, mainWindow);
	deadline.schedule();
	void webviewViews.resolve(viewType, { title, webview, onDidChangeVisibility: Event.None, onDispose: webview.onDidDispose,
		dispose: () => { if (!lifetime.isDisposed) { modal.close(); } },
		show: preserveFocus => { if (!preserveFocus && !lifetime.isDisposed) { webview.focus(); } },
	}, source.token).catch(() => { if (!lifetime.isDisposed) { fail(); } });
}
