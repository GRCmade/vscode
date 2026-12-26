/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CodeWindow, mainWindow } from '../../base/browser/window.js';
import { DeferredPromise, RunOnceScheduler } from '../../base/common/async.js';
import { Emitter, Event } from '../../base/common/event.js';
import { Disposable, DisposableMap, DisposableStore, toDisposable } from '../../base/common/lifecycle.js';
import { generateUuid } from '../../base/common/uuid.js';
import { ICommandService } from '../../platform/commands/common/commands.js';
import { setOverlayLoading, StudioLoading } from './studioLoading.js';
import { button, element, type StudioLabel } from './studioUiElements.js';

export interface LaunchpadAppView { id: string; title: string; html: string; titlebarOverlay?: boolean }
export interface LaunchpadChatTarget { conversation?: string; user?: string; title?: string }
const maxIdleChats = 3;
interface ChatWebview {
	readonly onFatalError: Event<unknown>;
	readonly onMessage: Event<{ message: { type?: string; conversation?: unknown; user?: unknown } }>;
	mountTo(surface: HTMLElement, target: CodeWindow): void;
	setHtml(html: string): void;
	focus(): void;
}
interface ChatFrame { surface: HTMLElement; webview: ChatWebview; dispose(): void }
type CreateChatWebview = (key: string, view: LaunchpadAppView, surface: HTMLElement, life: DisposableStore, current: () => boolean) => ChatWebview;

/** Keep recent chat documents mounted so their in-memory drafts survive navigation within this account. */
export class StudioLaunchpadChat extends Disposable {
	readonly element = element('div', 'lp-inline-chat');
	private readonly navigation = this._register(new Emitter<LaunchpadChatTarget | undefined>());
	readonly onDidNavigate = this.navigation.event;
	private readonly opened = this._register(new Emitter<{ conversation: string; user?: string }>());
	readonly onDidOpen = this.opened.event;
	private readonly status = element('div', 'lp-inline-chat-status');
	private readonly frames = this._register(new DisposableMap<string, ChatFrame>());
	private active?: ChatFrame;
	private previewKey?: string;
	private request?: { id: string; target: LaunchpadChatTarget; mounting?: DisposableStore };
	private readonly deadline = this._register(new RunOnceScheduler(() => this.fail(), 30_000));

	constructor(
		private readonly t: StudioLabel,
		private readonly commands: ICommandService,
		private readonly createWebview: CreateChatWebview,
	) {
		super();
		this.element.hidden = true;
		this.status.tabIndex = -1;
		this.element.append(this.status);
	}

	get opening(): boolean { return !!this.request && !this.active; }

	hide(): void {
		this.deadline.cancel();
		const mounting = this.request?.mounting;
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
		const request = { id: generateUuid(), target };
		this.request = request;
		this.element.hidden = false;
		this.status.hidden = false;
		this.element.setAttribute('aria-busy', 'true');
		this.status.removeAttribute('role');
		this.status.replaceChildren(new StudioLoading().update(target.title || 'IM', this.t('Opening IM…', '正在打开 IM…'), 'comment-discussion'));
		this.status.focus({ preventScroll: true });
		this.deadline.schedule();
		// Recheck membership and session validity in the extension even for a cached conversation.
		const result = await this.commands.executeCommand<true | string>('studio.openLaunchpadInbox', request.id,
			target.conversation, target.user, undefined, target.title, verifyTarget).catch(() => undefined);
		if (request !== this.request) { return false; }
		if (result !== true || !this.active) {
			this.fail(typeof result === 'string' ? result : undefined);
			return false;
		}
		return true;
	}

	private fail(reason?: string): void {
		const target = this.request?.target;
		const focused = this.element.contains(mainWindow.document.activeElement);
		this.hide();
		if (!target) { return; }
		this.element.hidden = false;
		this.status.hidden = false;
		this.status.setAttribute('role', 'alert');
		const retry = button(this.t('Retry', '重试'), 'refresh', () => void this.open(target), 'lp-outline');
		this.status.replaceChildren(element('p', '', reason || this.t('Could not open IM.', '无法打开 IM。')), retry);
		if (focused) { retry.focus({ preventScroll: true }); }
	}

	async show(key: string, requestId: string, view: LaunchpadAppView): Promise<boolean> {
		const request = this.request;
		if (!request || request.id !== requestId || request.mounting || this.active || !view?.id || this._store.isDisposed) { return false; }
		if (this.previewKey !== key) {
			this.frames.clearAndDisposeAll();
			this.previewKey = key;
		}
		let frame = this.frames.deleteAndLeak(view.id);
		if (!frame) {
			const life = new DisposableStore();
			request.mounting = life;
			const surface = element('div', 'lp-inline-chat-frame');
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
					if (this.active?.surface === surface) { this.fail(); }
					if (this.frames.get(view.id)?.surface === surface) { this.frames.deleteAndDispose(view.id); }
					life.dispose();
				}));
				life.add(webview.onMessage(({ message }) => {
					if (message?.type === 'studio-launchpad-ready') { void ready.complete(true); }
					if (!current()) { return; }
					if (message?.type === 'studio-launchpad-close') { this.navigation.fire(undefined); }
					if (message?.type === 'studio-launchpad-open-conversation') {
						if (typeof message.conversation === 'string') { this.navigation.fire({ conversation: message.conversation }); }
						else if (typeof message.user === 'string') { this.navigation.fire({ user: message.user }); }
					}
				}));
				webview.mountTo(surface, mainWindow);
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
		this.frames.set(view.id, frame);
		if (this.frames.size > maxIdleChats + 1) { this.frames.deleteAndDispose(this.frames.keys().next().value!); }
		const focus = mainWindow.document.activeElement === this.status;
		this.element.removeAttribute('aria-busy');
		this.status.hidden = true;
		this.status.replaceChildren();
		frame.surface.hidden = false;
		setOverlayLoading(frame.surface, false);
		this.opened.fire({ conversation: view.id, user: request.target.user });
		if (focus) { frame.webview.focus(); }
		return true;
	}

	override dispose(): void {
		this.hide();
		super.dispose();
	}
}
