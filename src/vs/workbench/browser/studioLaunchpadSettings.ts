/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { addDisposableListener } from '../../base/browser/dom.js';
import { mainWindow } from '../../base/browser/window.js';
import { RunOnceScheduler } from '../../base/common/async.js';
import { CancellationTokenSource } from '../../base/common/cancellation.js';
import { Event } from '../../base/common/event.js';
import { Disposable, DisposableStore, MutableDisposable, toDisposable } from '../../base/common/lifecycle.js';
import { CommandsRegistry } from '../../platform/commands/common/commands.js';
import { IOverlayWebview, IWebviewService } from '../contrib/webview/browser/webview.js';
import { IWebviewViewService } from '../contrib/webviewView/browser/webviewViewService.js';
import { LaunchpadLabel } from './studioLaunchpadPicker.js';

const viewType = 'studio.launchpadSettings';

/** Hosts extension settings and project previews over the resident Launchpad. */
export class StudioLaunchpadSettings extends Disposable {

	private readonly current = this._register(new MutableDisposable<{ previewId?: string; webview: IOverlayWebview; dispose(): void }>());

	constructor(
		private readonly container: HTMLElement,
		private readonly t: LaunchpadLabel,
		private readonly onBack: () => void,
		private readonly onOpen: () => void,
		private readonly onError: (message: string) => void,
		private readonly webviews: IWebviewService,
		private readonly webviewViews: IWebviewViewService,
	) {
		super();
		this._register(CommandsRegistry.registerCommand('studio.internalShowLaunchpadProjectPreview', (_accessor, id: string, title: string, html: string) =>
			this.show(title, false, { id, html })));
		this._register(CommandsRegistry.registerCommand('studio.internalCloseLaunchpadProjectPreview', (_accessor, id: string) => {
			if (this.current.value?.previewId === id) { this.onBack(); }
		}));
	}

	get isOpen(): boolean { return !!this.current.value; }
	close(): void { this.current.clear(); }

	async show(title: string, pointer: boolean, preview?: { id: string; html: string }): Promise<void> {
		if (this.current.value && this.current.value.previewId === preview?.id) {
			this.current.value.webview.focus();
			return;
		}
		const lifetime = new DisposableStore();
		const source = new CancellationTokenSource();
		lifetime.add(toDisposable(() => source.dispose(true)));
		const surface = document.createElement('div');
		surface.className = 'studio-launchpad-settings';
		surface.setAttribute('role', 'document');
		surface.setAttribute('aria-label', title);
		surface.tabIndex = 0;
		const back = document.createElement('button');
		back.type = 'button';
		back.className = 'studio-launchpad-app-close';
		const arrow = document.createElement('span');
		arrow.className = 'codicon codicon-chevron-left';
		arrow.setAttribute('aria-hidden', 'true');
		back.append(arrow, this.t('Back to Launchpad', '返回启动台'));
		back.title = this.t(`Close ${title}`, `关闭 ${title}`);
		back.setAttribute('aria-label', back.title);
		lifetime.add(addDisposableListener(back, 'click', this.onBack));
		if (pointer) {
			back.classList.add('lp-pointer');
			const reset = () => back.classList.remove('lp-pointer');
			lifetime.add(addDisposableListener(back, 'blur', reset));
			lifetime.add(addDisposableListener(back, 'keydown', reset));
		}
		const failed = () => {
			if (lifetime.isDisposed) { return; }
			this.onBack();
			this.onError(preview ? this.t('Could not open the remote project', '无法打开远程项目') : this.t('Could not open Studio Settings', '无法打开 Studio 设置'));
		};
		try {
			const webview = lifetime.add(this.webviews.createWebviewOverlay({
				providedViewType: preview ? 'studio.launchpadProjectPreview' : viewType,
				title, options: {}, contentOptions: preview ? { allowScripts: true, localResourceRoots: [] } : {}, extension: undefined,
			}));
			this.current.value = { previewId: preview?.id, webview, dispose: () => lifetime.dispose() };
			this.container.append(back, surface);
			lifetime.add(toDisposable(() => { surface.remove(); back.remove(); }));
			lifetime.add(webview.onFatalError(failed));
			lifetime.add(addDisposableListener(surface, 'focus', () => webview.focus()));
			if (preview) { webview.setHtml(preview.html); }
			this.onOpen();
			webview.claim(surface, mainWindow, undefined);
			webview.setAnchorElement(surface);
			back.focus({ preventScroll: true });
			if (preview) { return; }
			const deadline = lifetime.add(new RunOnceScheduler(failed, 15_000));
			lifetime.add(webview.onMessage(({ message }) => { if (message?.type === 'ready') { deadline.cancel(); } }));
			deadline.schedule();
			await this.webviewViews.resolve(viewType, {
				title, webview, onDidChangeVisibility: Event.None, onDispose: webview.onDidDispose,
				dispose: () => { if (!lifetime.isDisposed) { this.onBack(); } },
				show: preserveFocus => { if (!preserveFocus && !lifetime.isDisposed) { webview.focus(); } },
			}, source.token);
		} catch {
			failed();
			lifetime.dispose();
		}
	}
}
