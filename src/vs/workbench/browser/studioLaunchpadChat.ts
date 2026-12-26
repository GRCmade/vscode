/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { getWindow, position } from '../../base/browser/dom.js';
import type { CodeWindow } from '../../base/browser/window.js';
import { DeferredPromise, RunOnceScheduler } from '../../base/common/async.js';
import { Emitter, Event } from '../../base/common/event.js';
import { Disposable, DisposableMap, DisposableStore, toDisposable } from '../../base/common/lifecycle.js';
import { generateUuid } from '../../base/common/uuid.js';
import { ICommandService } from '../../platform/commands/common/commands.js';
import type { IAuxiliaryWindowService } from '../services/auxiliaryWindow/browser/auxiliaryWindowService.js';
import { setOverlayLoading, StudioLoading } from './studioLoading.js';
import { button, element, type StudioLabel } from './studioUiElements.js';

export interface LaunchpadAppView { id: string; title: string; html: string; titlebarOverlay?: boolean }
export interface LaunchpadChatTarget { conversation?: string; user?: string; title?: string; history?: { keyword?: string; scoped?: boolean } }
export type InboxAction = 'add-contact' | 'create-group' | 'search-history';
export type InboxSearchSection = 'users' | 'groups' | 'history' | 'favorites';
export interface InboxSearchHit {
	id: string; name: string; avatarUrl?: string; detail?: string; group?: boolean;
	count?: number; time?: number; conversation?: string; badge?: string;
}
export interface InboxSearchPage { items: InboxSearchHit[]; more: boolean; next: number }
const maxIdleChats = 3;
// Conversation ids are nonempty. Older components still use separate frames.
const sharedChat = '';
interface ChatWebview {
	readonly onFatalError: Event<unknown>;
	readonly onMessage: Event<{ message: { type?: string; conversation?: unknown; user?: unknown; switchChat?: boolean; requestId?: string } }>;
	mountTo(surface: HTMLElement, target: CodeWindow): void;
	setHtml(html: string): void;
	postMessage(message: unknown): Promise<boolean>;
	focus(): void;
}
interface ChatFrame { surface: HTMLElement; webview: ChatWebview; dispose(): void }
type CreateChatWebview = (key: string, view: LaunchpadAppView, surface: HTMLElement, life: DisposableStore, current: () => boolean) => ChatWebview;

/** Keep recent chat documents mounted so their in-memory drafts survive navigation within this account. */
export class StudioLaunchpadChat extends Disposable {
	readonly element = element('div', 'lp-inline-chat');
	private readonly navigation = this._register(new Emitter<LaunchpadChatTarget | undefined>());
	readonly onDidNavigate = this.navigation.event;
	private readonly searchHistory = this._register(new Emitter<string>());
	readonly onDidSearchHistory = this.searchHistory.event;
	private readonly opened = this._register(new Emitter<{ conversation: string; user?: string }>());
	readonly onDidOpen = this.opened.event;
	private readonly status = element('div', 'lp-inline-chat-status');
	private readonly frames = this._register(new DisposableMap<string, ChatFrame>());
	private active?: ChatFrame;
	private dialog?: StudioLaunchpadChat;
	private imWindow?: StudioLaunchpadChat;
	private previewKey?: string;
	private request?: { id: string; target: LaunchpadChatTarget; verifyTarget: boolean; mounting?: DisposableStore; switching?: DeferredPromise<boolean> };
	private readonly deadline = this._register(new RunOnceScheduler(() => this.fail(), 30_000));

	constructor(
		private readonly t: StudioLabel,
		private readonly commands: ICommandService,
		private readonly createWebview: CreateChatWebview,
		private readonly action?: InboxAction | 'home',
	) {
		super();
		this.element.hidden = true;
		this.status.tabIndex = -1;
		this.element.append(this.status);
	}

	get opening(): boolean { return !!this.request && !this.active || !!this.dialog?.opening || !!this.imWindow?.opening; }

	/** The full IM document shares the current account's preview, with its own navigation and drafts. */
	async openWindow(windows: IAuxiliaryWindowService, focus: (target: CodeWindow) => Promise<void>): Promise<void> {
		if (this._store.isDisposed) { return; }
		if (this.imWindow) {
			if (this.imWindow.element.isConnected) { await focus(getWindow(this.imWindow.element)); }
			return;
		}
		const app = this.imWindow = new StudioLaunchpadChat(this.t, this.commands, this.createWebview, 'home');
		app._register(toDisposable(() => { if (this.imWindow === app) { this.imWindow = undefined; } }));
		try {
			const window = await windows.open({ bounds: { width: 1100, height: 760 }, nativeTitlebar: true, studioChat: true });
			if (this.imWindow !== app || window.window.closed) { window.dispose(); app.dispose(); return; }
			app._register(window.onUnload(() => app.dispose()));
			app._register(window);
			app._register(app.onDidNavigate(target => { if (!target) { app.dispose(); } }));
			window.window.document.title = 'IM';
			app.element.classList.add('studio-chat-window');
			// The auxiliary document can render before the workbench stylesheet is available.
			// Size the IM surface from the viewport so the iframe never falls back to 150px.
			window.window.document.body.style.margin = '0';
			position(app.element, 0, 0, 0, 0, 'fixed');
			app.element.style.overflow = 'clip';
			app.status.style.alignContent = 'center';
			app.status.style.textAlign = 'center';
			position(app.status, 0, 0, 0, 0);
			window.container.append(app.element);
			await app.open({ title: 'IM' });
		} catch (error) {
			app.dispose();
			throw error;
		}
	}

	search(kind: InboxSearchSection, keyword: string, skip: number): Promise<InboxSearchPage | undefined> {
		return this.commands.executeCommand<InboxSearchPage | undefined>('studio.searchLaunchpadInbox', { kind, keyword, skip });
	}

	/** Share the authenticated host, but keep the chat document and draft mounted underneath. */
	createDialog(action: InboxAction): StudioLaunchpadChat {
		const dialog = this.dialog = new StudioLaunchpadChat(this.t, this.commands, this.createWebview, action);
		dialog._register(toDisposable(() => { if (this.dialog === dialog) { this.dialog = undefined; } }));
		return dialog;
	}

	hide(): void {
		this.deadline.cancel();
		const mounting = this.request?.mounting;
		if (this.request?.switching) { void this.request.switching.complete(false); }
		this.request = undefined;
		mounting?.dispose();
		if (this.active) {
			this.active.surface.hidden = true;
			this.active.surface.inert = true;
			this.active = undefined;
		}
		this.element.hidden = true;
		this.element.removeAttribute('aria-busy');
		this.status.replaceChildren();
	}

	revoke(): void {
		const visible = !this.element.hidden;
		this.reset();
		if (visible) { this.navigation.fire(undefined); }
	}

	reset(): void {
		this.imWindow?.dispose();
		this.dialog?.navigation.fire(undefined);
		this.hide();
		this.previewKey = undefined;
		this.frames.clearAndDisposeAll();
	}

	async open(target: LaunchpadChatTarget, verifyTarget = false): Promise<boolean> {
		if (this._store.isDisposed) { return false; }
		const previous = this.request?.target;
		if (previous && previous.conversation === target.conversation && previous.user === target.user) {
			this.active?.webview.focus();
			return !!this.active;
		}
		this.hide();
		const request = { id: generateUuid(), target, verifyTarget };
		this.request = request;
		this.element.hidden = false;
		this.status.hidden = false;
		this.status.classList.toggle('lp-chat-switch', this.frames.has(sharedChat) || !!target.conversation && this.frames.has(target.conversation));
		this.element.setAttribute('aria-busy', 'true');
		this.status.removeAttribute('role');
		this.status.replaceChildren(new StudioLoading().update(target.title || 'IM', this.t('Opening IM…', '正在打开 IM…'), 'comment-discussion'));
		this.status.focus({ preventScroll: true });
		this.deadline.schedule();
		// Recheck membership and session validity in the extension even for a cached conversation.
		const result = await this.commands.executeCommand<true | string>('studio.openLaunchpadInbox', request.id,
			target.conversation, target.user, this.action, target.title, verifyTarget, target.history, true).catch(() => undefined);
		if (request !== this.request) { return false; }
		if (result !== true || !this.active) {
			this.fail(typeof result === 'string' ? result : undefined);
			return false;
		}
		return true;
	}

	private fail(reason?: string): void {
		const request = this.request;
		if (request?.switching) { this.frames.deleteAndDispose(sharedChat); }
		const focused = this.element.contains(this.element.ownerDocument.activeElement);
		this.hide();
		if (!request) { return; }
		this.element.hidden = false;
		this.status.hidden = false;
		this.status.setAttribute('role', 'alert');
		const retry = button(this.t('Retry', '重试'), 'refresh', () => void this.open(request.target, request.verifyTarget), 'lp-outline');
		this.status.replaceChildren(element('p', '', reason || this.t('Could not open IM.', '无法打开 IM。')), retry);
		if (focused) { retry.focus({ preventScroll: true }); }
	}

	async show(key: string, requestId: string, view: LaunchpadAppView): Promise<boolean> {
		if (this.imWindow?.request?.id === requestId && view?.id === 'home') {
			return this.imWindow.show(key, requestId, view);
		}
		if (this.dialog?.request?.id === requestId && view?.id === this.dialog.action) {
			return this.dialog.show(key, requestId, view);
		}
		const request = this.request;
		if (!request || request.id !== requestId || request.mounting || request.switching || this.active || !view?.id || this._store.isDisposed) { return false; }
		if (this.previewKey !== key) {
			this.frames.clearAndDisposeAll();
			this.previewKey = key;
		}
		let frame = this.frames.get(sharedChat);
		let frameKey = view.id;
		if (frame) {
			// Keep the same document, socket, message store and drafts. Only reveal the
			// new route once React has committed this particular navigation.
			const switching = request.switching = new DeferredPromise<boolean>();
			const sent = await frame.webview.postMessage({
				type: 'studio-launchpad-switch-chat', requestId, conversation: view.id, user: request.target.user, title: view.title,
			}).catch(() => false);
			if (!sent || !await switching.p || this.request !== request) { return false; }
			request.switching = undefined;
			frame.surface.setAttribute('aria-label', view.title);
		} else {
			frame = this.frames.deleteAndLeak(view.id);
		}
		if (!frame) {
			const life = new DisposableStore();
			request.mounting = life;
			const surface = element('div', 'lp-inline-chat-frame');
			if (this.action === 'home') {
				position(surface, 0, 0, 0, 0);
				surface.style.overflow = 'clip';
			}
			surface.setAttribute('role', 'document');
			surface.setAttribute('aria-label', view.title);
			setOverlayLoading(surface, true);
			this.element.append(surface);
			const ready = new DeferredPromise<boolean>();
			life.add(toDisposable(() => { surface.remove(); void ready.complete(false); }));
			const current = () => !life.isDisposed && this.active?.surface === surface && !surface.closest('[inert]') && !!surface.getClientRects().length;
			try {
				const webview = this.createWebview(key, view, surface, life, current);
				life.add(webview.onFatalError(() => {
					if (this.active?.surface === surface || (this.request?.switching && frameKey === sharedChat)) { this.fail(); }
					if (this.frames.get(frameKey)?.surface === surface) { this.frames.deleteAndDispose(frameKey); }
					life.dispose();
				}));
				life.add(webview.onMessage(({ message }) => {
					if (message?.type === 'studio-launchpad-ready') {
						if (message.requestId) {
							if (this.request?.id === message.requestId && this.frames.get(sharedChat)?.surface === surface) {
								void this.request.switching?.complete(true);
							}
						} else if (!ready.isSettled) {
							if (message.switchChat) { frameKey = sharedChat; }
							void ready.complete(true);
						}
					}
					if (!current()) { return; }
					if (message?.type === 'studio-launchpad-search-history' && !this.action && typeof message.conversation === 'string') {
						this.searchHistory.fire(message.conversation);
					}
					if (message?.type === 'studio-launchpad-inbox-changed' && (!this.action || this.action === 'home')) {
						void this.commands.executeCommand('studio.refreshLaunchpadInbox');
					}
					if (message?.type === 'studio-launchpad-close') { this.navigation.fire(undefined); }
					if (message?.type === 'studio-launchpad-open-conversation') {
						if (typeof message.conversation === 'string') { this.navigation.fire({ conversation: message.conversation }); }
						else if (typeof message.user === 'string') { this.navigation.fire({ user: message.user }); }
					}
				}));
				webview.mountTo(surface, getWindow(surface));
				webview.setHtml(view.html);
				if (!await ready.p || life.isDisposed || this.request !== request) { return false; }
				frame = { surface, webview, dispose: () => life.dispose() };
				request.mounting = undefined;
			} catch {
				life.dispose();
				return false;
			}
		}
		this.deadline.cancel();
		this.active = frame;
		if (this.frames.get(sharedChat) !== frame) { this.frames.set(frameKey, frame); }
		if (this.frames.size > maxIdleChats + 1) { this.frames.deleteAndDispose(this.frames.keys().next().value!); }
		const focus = this.element.ownerDocument.activeElement === this.status;
		this.element.removeAttribute('aria-busy');
		this.status.hidden = true;
		this.status.replaceChildren();
		frame.surface.hidden = false;
		setOverlayLoading(frame.surface, false);
		this.opened.fire({ conversation: view.id, user: request.target.user });
		if (focus) { frame.webview.focus(); }
		if (this.action && this.action !== 'home') { void frame.webview.postMessage({ type: 'studio-launchpad-focus-search', requestId }); }
		return true;
	}

	override dispose(): void {
		this.imWindow?.dispose();
		this.dialog?.dispose();
		this.hide();
		super.dispose();
	}
}
