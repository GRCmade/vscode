/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { mainWindow } from '../../base/browser/window.js';
import { RunOnceScheduler } from '../../base/common/async.js';
import { CancellationTokenSource } from '../../base/common/cancellation.js';
import { Event } from '../../base/common/event.js';
import { Disposable, toDisposable } from '../../base/common/lifecycle.js';
import { generateUuid, isUUID } from '../../base/common/uuid.js';
import { CommandsRegistry } from '../../platform/commands/common/commands.js';
import type { IContextKeyService } from '../../platform/contextkey/common/contextkey.js';
import type { IWebviewElement, IWebviewService } from '../contrib/webview/browser/webview.js';
import type { IWebviewViewService } from '../contrib/webviewView/browser/webviewViewService.js';
import type { LaunchpadProject } from './studioLaunchpadCards.js';

export interface BotChatActions {
	webviews: IWebviewService;
	views: IWebviewViewService;
	keys: IContextKeyService;
	localUri(project: LaunchpadProject): string | undefined;
	workspace(project: LaunchpadProject, entryId?: string, conversationId?: string): void;
}

export interface BotChatTarget { owner: string | null; uri: string; projectId: string; entryId: string; conversationId?: string; create?: boolean }

/** One independent CLI page per visible Bot. A view ID must never double as another window's writer. */
export class BotChatFrame extends Disposable {
	private readonly webview: IWebviewElement;
	private flushRequest?: { id: string; done(value: boolean): void };
	private ready = false;
	get connected(): boolean { return this.ready; }

	constructor(actions: BotChatActions, surface: HTMLElement, title: string, target: BotChatTarget, selected: (id: string) => void, error: (reason: string) => void) {
		super();
		const viewType = 'studio.launchpadBotChat';
		const request = generateUuid();
		const source = new CancellationTokenSource();
		this._register(toDisposable(() => source.dispose(true)));
		const webview = this.webview = this._register(actions.webviews.createWebviewElement({ providedViewType: viewType, title, options: {}, contentOptions: {}, extension: undefined }));
		webview.setContextKeyService(this._register(actions.keys.createScoped(surface)));
		webview.state = JSON.stringify({ ...target, request });
		const fail = (reason: string) => { if (!this._store.isDisposed) { error(reason); } };
		const deadline = this._register(new RunOnceScheduler(() => fail('timeout'), 60000));
		this._register(CommandsRegistry.registerCommand('studio.internalBotChatFailed', (_accessor, id: string, reason: string) => {
			if (id === request) { fail(reason); }
		}));
		this._register(webview.onFatalError(() => fail('failed')));
		this._register(webview.onMessage(({ message }) => {
			if (message?.type !== 'workflow-bot-chat' || typeof message.id !== 'string' || !isUUID(message.id)) { return; }
			if (!this.ready && target.conversationId && message.id !== target.conversationId) { return; }
			deadline.cancel();
			this.ready = true;
			if (this.flushRequest && this.flushRequest.id === message.flushed) { this.flushRequest.done(true); }
			selected(message.id);
		}));
		webview.mountTo(surface, mainWindow);
		deadline.schedule();
		void actions.views.resolve(viewType, { title, webview, onDidChangeVisibility: Event.None, onDispose: webview.onDidDispose,
			dispose: () => fail('closed'), show: preserveFocus => { if (!preserveFocus && !this._store.isDisposed) { webview.focus(); } },
		}, source.token).catch(() => fail('failed'));
	}

	post(action: string, id?: string, requestId?: string, text?: string): void {
		void this.webview.postMessage({ type: 'workflow-host', botChat: { action, id, requestId, text } });
	}

	flush(): Promise<boolean> {
		if (!this.ready) { return Promise.resolve(true); }
		this.flushRequest?.done(false);
		return new Promise(resolve => {
			const id = generateUuid();
			const timer = mainWindow.setTimeout(() => done(false), 5000);
			const done = (value: boolean) => {
				mainWindow.clearTimeout(timer);
				this.flushRequest = undefined;
				resolve(value);
			};
			this.flushRequest = { id, done };
			this.post('flush', undefined, id);
		});
	}

	override dispose(): void {
		this.flushRequest?.done(false);
		super.dispose();
	}
}
