/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { addDisposableListener } from '../../base/browser/dom.js';
import { mainWindow } from '../../base/browser/window.js';
import { RunOnceScheduler } from '../../base/common/async.js';
import { CancellationTokenSource } from '../../base/common/cancellation.js';
import { Emitter } from '../../base/common/event.js';
import { Disposable, DisposableStore, MutableDisposable, toDisposable } from '../../base/common/lifecycle.js';
import { IOverlayWebview, IWebviewService } from '../contrib/webview/browser/webview.js';
import { IWebviewViewService } from '../contrib/webviewView/browser/webviewViewService.js';
import { setOverlayLoading, StudioLoading } from './studioLoading.js';
import { button, element, LaunchpadLabel } from './studioLaunchpadPicker.js';

const viewType = 'studio.launchpadStore';

/** The launchpad owns the tab and its lifetime. The extension provider owns the online content. */
export class StudioLaunchpadStoreFrame extends Disposable {

	readonly element = element('div', 'lp-store-frame');
	private readonly status = element('div', 'lp-store-frame-status');
	private readonly anchor = element('div', 'lp-store-frame-anchor');
	private readonly current = this._register(new MutableDisposable<{ webview: IOverlayWebview; visibility: Emitter<boolean>; ready: boolean; dispose(): void }>());
	private visible = false;
	private failed = false;
	private readonly pageChanged = this._register(new Emitter<void>());
	readonly onDidChangePage = this.pageChanged.event;
	private page?: 'project' | 'extension';

	get detail(): 'project' | 'extension' | undefined { return this.page; }

	private setPage(page?: 'project' | 'extension'): void {
		if (page !== this.page) { this.page = page; this.pageChanged.fire(); }
	}

	showCatalog(): void {
		if (this.visible && this.page) { void this.current.value?.webview.postMessage({ type: 'store-back' }); }
	}

	constructor(private readonly t: LaunchpadLabel, private readonly openExternal: () => void, private readonly webviews: IWebviewService, private readonly webviewViews: IWebviewViewService) {
		super();
		this.anchor.tabIndex = -1;
		this.element.append(this.status, this.anchor);
	}

	setVisible(visible: boolean): void {
		if (visible === this.visible) { return; }
		this.visible = visible;
		const state = this.current.value;
		if (state) {
			if (visible) { state.webview.claim(this, mainWindow, undefined); }
			else { state.webview.release(this); }
			state.visibility.fire(visible);
		} else if (visible && !this.failed) {
			void this.load();
		}
	}

	private async load(): Promise<void> {
		this.failed = false;
		const { t } = this;
		const title = t('SteamHarness Store', 'SteamHarness 商店');
		const focused = this.status.contains(this.status.ownerDocument.activeElement);
		this.status.hidden = false;
		this.status.removeAttribute('role');
		this.status.replaceChildren(new StudioLoading().update(title, t('Loading Store…', '正在加载商店…'), 'extensions'));
		const lifetime = new DisposableStore();
		const source = new CancellationTokenSource();
		const fail = () => {
			if (lifetime.isDisposed) { return; }
			this.failed = true;
			this.setPage();
			this.current.clear();
			lifetime.dispose();
			this.anchor.tabIndex = -1;
			this.status.hidden = false;
			const retry = button(t('Retry', '重试'), 'refresh', () => void this.load(), 'lp-outline');
			this.status.setAttribute('role', 'alert');
			this.status.replaceChildren(element('span', '', t('Store is temporarily unavailable.', '商店暂时无法加载。')), retry,
				button(t('Open Store in Browser', '在浏览器打开商店'), 'link-external', this.openExternal, 'lp-outline'));
			if (focused && this.visible) { retry.focus(); }
		};
		lifetime.add(toDisposable(() => source.dispose(true)));
		try {
			const webview = lifetime.add(this.webviews.createWebviewOverlay({ providedViewType: viewType, title, options: { retainContextWhenHidden: true }, contentOptions: {}, extension: undefined }));
			const visibility = lifetime.add(new Emitter<boolean>());
			const state = { webview, visibility, ready: false, dispose: () => lifetime.dispose() };
			this.current.value = state;
			webview.claim(this, mainWindow, undefined);
			// Do not cover the loading/retry controls with a blank frame or focus its contents before it responds.
			const container = webview.container;
			setOverlayLoading(container, true);
			const deadline = lifetime.add(new RunOnceScheduler(fail, 15_000));
			lifetime.add(webview.onMessage(({ message }) => {
				if (message?.type === 'store-navigation' && state.ready) {
					if (message.page === 'catalog') { this.setPage(); }
					else if (message.page === 'project' || message.page === 'extension') { this.setPage(message.page); }
					return;
				}
				if (message?.type !== 'store-ready') { return; }
				this.setPage();
				void webview.postMessage({ type: 'store-navigation-ready' });
				if (state.ready) { return; }
				state.ready = true;
				deadline.cancel();
				this.status.hidden = true;
				setOverlayLoading(container, false);
				this.anchor.tabIndex = 0;
			}));
			lifetime.add(webview.onFatalError(fail));
			lifetime.add(addDisposableListener(this.anchor, 'focus', () => { if (state.ready && this.visible) { webview.focus(); } }));
			this.anchor.setAttribute('aria-label', title);
			// The anchor already fills the fixed Store panel. Clipping its wrapper would create a separate stacking context below the launchpad.
			webview.setAnchorElement(this.anchor);
			deadline.schedule();
			await this.webviewViews.resolve(viewType, {
				title, webview, onDidChangeVisibility: visibility.event, onDispose: webview.onDidDispose,
				dispose: () => { if (!lifetime.isDisposed) { fail(); } },
				show: preserveFocus => { if (!preserveFocus && this.visible && state.ready && !lifetime.isDisposed) { webview.focus(); } },
			}, source.token);
		} catch {
			fail();
		}
	}
}
