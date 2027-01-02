/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { addDisposableListener } from '../../base/browser/dom.js';
import { mainWindow } from '../../base/browser/window.js';
import { RunOnceScheduler } from '../../base/common/async.js';
import { CancellationTokenSource } from '../../base/common/cancellation.js';
import { Emitter, Event } from '../../base/common/event.js';
import { Disposable, DisposableStore, MutableDisposable, toDisposable } from '../../base/common/lifecycle.js';
import type { BotChatActions } from './studioLaunchpadBotChatFrame.js';
import { IOverlayWebview, IWebviewService } from '../contrib/webview/browser/webview.js';
import { IWebviewViewService } from '../contrib/webviewView/browser/webviewViewService.js';
import { setOverlayLoading, StudioLoading } from './studioLoading.js';
import { button, element, type LaunchpadLabel } from './studioLaunchpadPicker.js';

const viewType = 'studio.launchpadSettings';

export type SettingsTabServices = Pick<BotChatActions, 'webviews' | 'views' | 'keys'>;

/** An inline instance of the same settings provider, scoped to one workbench entry. */
export class StudioLaunchpadSettingsTab extends Disposable {
	private readonly root = element('div', 'lp-tools-settings');
	private readonly current = this._register(new MutableDisposable<DisposableStore>());
	private readonly visibility = this._register(new Emitter<boolean>());
	private ready = false;

	constructor(parent: HTMLElement, private readonly services: SettingsTabServices, private readonly t: LaunchpadLabel) {
		super();
		this.root.hidden = true;
		this.root.setAttribute('role', 'tabpanel');
		this.root.ariaLabel = t('Settings', '设置');
		parent.append(this.root);
		this._register(toDisposable(() => this.root.remove()));
	}

	setVisible(visible: boolean): void {
		if (this.root.hidden === !visible) { return; }
		this.root.hidden = !visible;
		if (this.ready) {
			this.visibility.fire(visible);
		} else if (visible) {
			this.mount();
		} else {
			// Cancel an unresolved provider before another entry can request it.
			this.current.clear();
		}
	}

	private mount(): void {
		if (this._store.isDisposed || this.root.hidden) { return; }
		const { t } = this;
		const title = t('Settings', '设置');
		const life = this.current.value = new DisposableStore();
		const source = new CancellationTokenSource();
		life.add(toDisposable(() => source.dispose(true)));
		const surface = element('div', 'lp-tools-settings-view');
		const loading = new StudioLoading().update(title, t('Opening settings…', '正在打开设置…'), 'settings-gear');
		setOverlayLoading(surface, true);
		this.root.replaceChildren(loading, surface);
		const fail = () => {
			if (life.isDisposed) { return; }
			this.ready = false;
			this.current.clear();
			const message = element('div', 'lp-tools-empty');
			message.setAttribute('role', 'alert');
			message.append(element('p', '', t('Could not open Studio Settings', '无法打开 Studio 设置')),
				button(t('Retry', '重试'), '', () => this.mount(), 'lp-primary'));
			this.root.replaceChildren(message);
		};
		try {
			const { webviews, views, keys } = this.services;
			const webview = life.add(webviews.createWebviewElement({ providedViewType: viewType, title, options: {}, contentOptions: {}, extension: undefined }));
			webview.setContextKeyService(life.add(keys.createScoped(surface)));
			webview.state = JSON.stringify({ workbenchTool: true });
			const deadline = life.add(new RunOnceScheduler(fail, 15_000));
			life.add(webview.onFatalError(fail));
			life.add(webview.onMessage(({ message }) => {
				if (life.isDisposed || message?.type !== 'ready' || this.ready) { return; }
				this.ready = true;
				deadline.cancel();
				loading.remove();
				setOverlayLoading(surface, false);
			}));
			deadline.schedule();
			webview.mountTo(surface, mainWindow);
			void views.resolve(viewType, { title, webview, onDidChangeVisibility: this.visibility.event, onDispose: webview.onDidDispose,
				dispose: fail, show: preserveFocus => {
					if (!preserveFocus && !life.isDisposed && this.ready && !this.root.hidden) { webview.focus(); }
				},
			}, source.token).catch(fail);
		} catch { fail(); }
	}
}

/** Hosts the extension's existing settings view over the Launchpad in either renderer. */
export class StudioLaunchpadSettings extends Disposable {

	private readonly current = this._register(new MutableDisposable<{ webview: IOverlayWebview; ready: boolean; dispose(): void }>());

	constructor(
		private readonly container: HTMLElement,
		private readonly t: LaunchpadLabel,
		private readonly onBack: () => void,
		private readonly onOpen: () => void,
		private readonly onError: (message: string) => void,
		private readonly webviews: IWebviewService,
		private readonly webviewViews: IWebviewViewService,
	) { super(); }

	get isOpen(): boolean { return !!this.current.value; }
	close(): void { this.current.clear(); }

	async show(title: string, pointer: boolean): Promise<void> {
		if (this.current.value) { if (this.current.value.ready) { this.current.value.webview.focus(); } return; }
		const lifetime = new DisposableStore();
		const source = new CancellationTokenSource();
		lifetime.add(toDisposable(() => source.dispose(true)));
		const surface = document.createElement('div');
		surface.className = 'studio-launchpad-settings';
		surface.setAttribute('role', 'document');
		surface.setAttribute('aria-label', title);
		surface.tabIndex = -1;
		const loading = new StudioLoading().update(title, this.t('Opening settings…', '正在打开设置…'), 'settings-gear');
		surface.append(loading);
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
			this.onError(this.t('Could not open Studio Settings', '无法打开 Studio 设置'));
		};
		try {
			const webview = lifetime.add(this.webviews.createWebviewOverlay({ providedViewType: viewType, title, options: {}, contentOptions: {}, extension: undefined }));
			const state = { webview, ready: false, dispose: () => lifetime.dispose() };
			this.current.value = state;
			this.container.append(back, surface);
			lifetime.add(toDisposable(() => { surface.remove(); back.remove(); }));
			const deadline = lifetime.add(new RunOnceScheduler(failed, 15_000));
			lifetime.add(webview.onMessage(({ message }) => { if (message?.type === 'ready' && !state.ready && !lifetime.isDisposed) {
				state.ready = true;
				deadline.cancel();
				loading.remove();
				setOverlayLoading(webview.container, false);
				surface.tabIndex = 0;
				const width = this.container.querySelector<HTMLElement>('.studio-launchpad')?.style.getPropertyValue('--lp-width');
				void webview.postMessage({ type: 'settings-sidebar-width', width: Number.parseInt(width || '296', 10) });
			} }));
			lifetime.add(webview.onFatalError(failed));
			lifetime.add(addDisposableListener(surface, 'focus', () => webview.focus()));
			this.onOpen();
			webview.claim(surface, mainWindow, undefined);
			setOverlayLoading(webview.container, true);
			webview.setAnchorElement(surface);
			back.focus({ preventScroll: true });
			deadline.schedule();
			await this.webviewViews.resolve(viewType, {
				title, webview, onDidChangeVisibility: Event.None, onDispose: webview.onDidDispose,
				dispose: () => { if (!lifetime.isDisposed) { this.onBack(); } },
				show: preserveFocus => { if (!preserveFocus && state.ready && !lifetime.isDisposed) { webview.focus(); } },
			}, source.token);
		} catch {
			failed();
			lifetime.dispose();
		}
	}
}
