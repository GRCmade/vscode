/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Emitter } from '../../base/common/event.js';
import { Disposable } from '../../base/common/lifecycle.js';
import { LRUCache } from '../../base/common/map.js';
import { equals } from '../../base/common/objects.js';
import { RunOnceScheduler } from '../../base/common/async.js';
import { CommandsRegistry, ICommandService } from '../../platform/commands/common/commands.js';
import { IStorageService, StorageScope, StorageTarget } from '../../platform/storage/common/storage.js';

export type NoticeCategory = 'store' | 'library' | 'collaboration' | 'system' | 'models' | 'security' | 'billing';
export interface StudioNotice {
	id: string;
	origin: 'online' | 'local' | 'chat';
	category: NoticeCategory;
	kind: string;
	level: 'info' | 'important' | 'urgent';
	title: string;
	detail: string;
	avatarUrl?: string;
	time: number;
	version: number;
	read: boolean;
	archived: boolean;
	task?: 'open' | 'done';
	count?: number;
	uri?: string;
	assistant?: { folder: string; workspace?: string };
	turnId?: string;
	projectGroup?: true;
	target?: { type: string; id?: string; ref?: string; entry?: string; session?: string };
}
export type NoticeDestination = 'native' | 'web' | 'account' | 'overview' | 'orders' | 'plans' | 'models';

/** The first choice is shared by the list, preview, keyboard and tray. Only offer a second surface if it can help. */
export function noticeDestinations(item: StudioNotice): readonly [NoticeDestination, ...NoticeDestination[]] {
	const target = item.target;
	if (!target || item.origin !== 'online') { return ['native']; }
	switch (target.type) {
		case 'chat':
		case 'friend':
		case 'join':
		case 'im-group':
			return ['native'];
		case 'account':
			if (item.kind === 'ai.welcome-pack') { return ['account']; }
			return item.kind === 'security.admin' || item.kind === 'permissions.project' ? ['web'] : ['account', 'web'];
		case 'plans':
			return item.kind === 'plan.expired' ? ['web', 'plans'] : ['plans', 'web'];
		case 'models':
			return ['models', 'web'];
		case 'payments':
			return item.kind === 'order.refunded' ? ['web', 'orders'] : ['web'];
		case 'orders':
			// Studio can show the result, but only the console can resume an exact order.
			switch (item.kind) {
				case 'order.completed': return [target.ref === 'plans' ? 'plans' : 'overview', 'web'];
				case 'order.cancelled':
				case 'order.expired':
				case 'announcement': return ['orders', 'web'];
				case 'order.pending':
				case 'order.failed': return ['web', 'orders'];
			}
	}
	return ['web'];
}

export interface NotificationHeads { online: number; local: number; chat: number }
export interface NotificationSummary {
	unread: number; chatUnread: number; counts: Partial<Record<NoticeCategory, number>>;
	byOrigin: Record<'online' | 'local', Partial<Record<NoticeCategory, number>>>;
	latest?: StudioNotice; heads: NotificationHeads; previews: StudioNotice[]; offline: boolean;
}
export interface NotificationPage { items: StudioNotice[]; heads: NotificationHeads; next?: string; offline: boolean }
export interface ProjectNotificationHistory { items: StudioNotice[]; next?: string }
export interface NotificationQuery {
	origin?: 'local' | 'online' | 'chat'; category?: NoticeCategory; filter: 'all' | 'unread' | 'archived' | 'pending';
	q?: string; before?: string;
}

interface CachedPage {
	readonly query: NotificationQuery;
	readonly value: NotificationPage;
	readonly fetched: number;
}

const firstPage: NotificationQuery = { filter: 'all', q: '' };
const freshMs = 15_000;
const retainMs = 90_000;

function pageKey(query: NotificationQuery): string {
	return JSON.stringify([query.filter, query.origin, query.category, query.q?.trim() || '', query.before]);
}

function withChat(query: NotificationQuery): boolean {
	return query.origin !== 'local' && (!query.category || query.category === 'collaboration') && query.filter !== 'archived' && query.filter !== 'pending';
}

/** The workbench only presents the host-owned inbox. Transient editor messages never become account data. */
export class StudioNotificationInbox extends Disposable {
	private owner?: string;
	private previewOwner?: string;
	private snapshot?: NotificationSummary;
	private revision = 0;
	private session = 0;
	private chatRevision = 0;
	private readonly heads = { local: 0, online: 0 };
	private reading?: Promise<void>;
	private readonly pages = new LRUCache<string, CachedPage>(12);
	private loads = new Map<string, Promise<NotificationPage>>();
	private readonly prefetch = this._register(new RunOnceScheduler(() => {
		if (this.scope && !this.summary?.offline) {
			void this.page(firstPage).pending?.catch(() => undefined);
		}
	}, 250));
	private again = false;
	private readonly changed = this._register(new Emitter<void>());
	private readonly wake = this._register(new RunOnceScheduler(() => this.refresh(), 100));
	readonly onDidChange = this.changed.event;
	get summary(): NotificationSummary | undefined { return this.scope ? this.snapshot : undefined; }
	get scope(): string | undefined { return this.previewOwner && this.previewOwner !== this.owner ? undefined : this.owner; }
	setPreviewOwner(owner: string | undefined): void {
		if (owner === this.previewOwner) { return; }
		const old = this.scope;
		this.previewOwner = owner;
		if (old !== this.scope) { this.resetSession(); }
		this.changed.fire();
		this.refresh();
	}

	constructor(@IStorageService storage: IStorageService, @ICommandService private readonly commands: ICommandService) {
		super();
		for (const key of storage.keys(StorageScope.PROFILE, StorageTarget.MACHINE)) {
			if (key.startsWith('studio.notificationInbox.') || key.startsWith('studio.dismissedSocialNotifications.') || key === 'studio.launchpad.unreadPreview.v1') {
				storage.remove(key, StorageScope.PROFILE);
			}
		}
		const update = (value: unknown) => {
			const state = value as { workspaceOwner?: string; scopeKey?: string; status?: string; localProfile?: boolean } | undefined;
			const owner = state?.workspaceOwner ?? state?.scopeKey ?? (state?.localProfile || state?.status === 'signed-out' ? 'local' : undefined);
			if (owner !== this.owner) {
				this.owner = owner;
				this.resetSession();
				this.changed.fire();
			}
			this.refresh();
		};
		this._register(CommandsRegistry.registerCommand('studio.internalNotificationChanged', (_accessor, owner?: string, version?: number) => {
			if (owner && owner !== this.scope) { return; }
			// Evict withdrawn or changed online content immediately, even on a slow summary connection.
			if (owner && typeof version === 'number' && Number.isSafeInteger(version) && version > this.heads.online) {
				this.advance({ online: version, local: 0, chat: 0 });
				this.prefetch.schedule();
			}
			this.wake.schedule();
		}));
		this._register(commands.onDidExecuteCommand(({ commandId, args }) => {
			if (commandId === 'studio.internalUpdateAccountMenuState') { ++this.revision; update(args[0]); }
		}));
		const revision = this.revision;
		void commands.executeCommand('studio.internalGetAccountMenuState').then(state => {
			if (this.revision === revision && !this._store.isDisposed) { update(state); }
		}, () => undefined);
	}

	private clearPages(): void {
		this.prefetch.cancel();
		this.pages.clear();
		this.loads = new Map();
	}

	private resetSession(warm = true): void {
		++this.session;
		this.clearPages();
		this.snapshot = undefined;
		this.reading = undefined;
		this.again = false;
		this.wake.cancel();
		this.heads.local = this.heads.online = 0;
		if (warm && this.scope) { this.prefetch.schedule(); }
	}

	override dispose(): void {
		this.resetSession(false);
		super.dispose();
	}

	async request<T>(request: object): Promise<T> {
		const owner = this.scope, session = this.session;
		if (!owner || this._store.isDisposed) { throw new Error('Notification account unavailable'); }
		const result = await this.commands.executeCommand<T>('studio.internalNotifications', owner, request);
		if (result === undefined || owner !== this.scope || session !== this.session || this._store.isDisposed) { throw new Error('Notification account changed'); }
		return result;
	}

	private updateSummary(summary: NotificationSummary): void {
		const previous = this.snapshot;
		if (equals(previous, summary)) { return; }
		this.snapshot = summary;
		const chatsChanged = !!previous && (previous.chatUnread !== summary.chatUnread || previous.heads.chat !== summary.heads.chat ||
			!equals(previous.previews.filter(item => item.origin === 'chat'), summary.previews.filter(item => item.origin === 'chat')));
		if (chatsChanged) { ++this.chatRevision; }
		// A page may have warmed before IM finished restoring the first account snapshot.
		if (!previous) {
			for (const [key, { query, value }] of [...this.pages]) {
				if (withChat(query) && value.heads.chat !== summary.heads.chat) { this.pages.delete(key); }
			}
		}
		this.advance(summary.heads, chatsChanged);
		// Coalesce bursts and avoid a speculative read per poll.
		const first = pageKey(firstPage);
		if (previous && !this.pages.has(first) && !this.loads.has(first) && !summary.offline) { this.prefetch.schedule(); }
		this.changed.fire();
	}

	/** A filtered list may receive a newer version before the summary or the event stream. */
	private advance(heads: NotificationHeads, chatsChanged = false): void {
		if (heads.local <= this.heads.local && heads.online <= this.heads.online && !chatsChanged) { return; }
		this.heads.local = Math.max(this.heads.local, heads.local);
		this.heads.online = Math.max(this.heads.online, heads.online);
		for (const [key, { query, value }] of [...this.pages]) {
			if (this.outdated(value, query) || (chatsChanged && withChat(query))) { this.pages.delete(key); }
		}
	}

	private outdated(page: NotificationPage, query: NotificationQuery): boolean {
		return ((!query.origin || query.origin === 'local') && (!query.category || query.category === 'library') && page.heads.local < this.heads.local)
			|| ((!query.origin || query.origin === 'online') && !page.offline && page.heads.online < this.heads.online);
	}

	private lookup(key: string): CachedPage | undefined {
		const entry = this.pages.get(key);
		if (!entry) { return undefined; }
		const age = Date.now() - entry.fetched;
		if (age >= retainMs || age < 0) { this.pages.delete(key); return undefined; }
		return entry;
	}

	cachedPage(query: NotificationQuery): NotificationPage | undefined {
		return this.lookup(pageKey(query))?.value;
	}

	/** Return a usable page synchronously. A shared refresh never depends on a particular view remaining visible. */
	page(query: NotificationQuery, force = false): { cached?: NotificationPage; pending?: Promise<NotificationPage> } {
		const key = pageKey(query);
		const entry = this.lookup(key);
		const cached = entry?.value;
		const running = this.loads.get(key);
		if (running) { return { cached, pending: running }; }
		if (entry && !force && Date.now() - entry.fetched < freshMs) { return { cached }; }

		const pending = this.fetchPage(query, key).finally(() => {
			if (this.loads.get(key) === pending) { this.loads.delete(key); }
		});
		this.loads.set(key, pending);
		return { cached, pending };
	}

	private async fetchPage(query: NotificationQuery, key: string): Promise<NotificationPage> {
		const loads = this.loads;
		// A push can overtake a slow list. Retry once if the page missed a newer snapshot.
		for (let attempt = 0; attempt < 2; attempt++) {
			const revision = this.chatRevision;
			const awaitingSummary = !this.snapshot;
			const value = await this.request<NotificationPage>({ kind: 'page', query });
			if (loads !== this.loads || !Array.isArray(value.items) || !value.heads) { break; }
			const missedInitialChats = awaitingSummary && this.snapshot && value.heads.chat !== this.snapshot.heads.chat;
			if (this.outdated(value, query) || (withChat(query) && (revision !== this.chatRevision || missedInitialChats))) { continue; }
			this.advance(value.heads);
			if (!value.offline) { this.pages.set(key, { value, query, fetched: Date.now() }); }
			return value;
		}
		throw new Error('Obsolete notification page');
	}

	/** List and detail responses carry the same notice. Never execute an action from an expired page. */
	cachedNotice(id: string): StudioNotice | undefined {
		const now = Date.now();
		let newest: StudioNotice | undefined;
		let latest = -1;
		for (const { fetched, value } of this.pages.values()) {
			if (now < fetched || now - fetched >= freshMs || fetched < latest) { continue; }
			const item = value.items.find(row => row.id === id && row.origin !== 'chat');
			if (item) { newest = item; latest = fetched; }
		}
		return newest;
	}

	refresh(): void {
		if (!this.scope || this._store.isDisposed) { return; }
		if (this.reading) { this.again = true; return; }
		const pending = this.request<NotificationSummary>({ kind: 'summary' }).then(summary => {
			if (summary?.heads && this.reading === pending) { this.updateSummary(summary); }
		}, () => undefined).finally(() => {
			if (this.reading !== pending) { return; }
			this.reading = undefined;
			if (this.again) { this.again = false; this.wake.schedule(); }
		});
		this.reading = pending;
	}

	async change(action: 'read' | 'archive' | 'restore', ids?: string[], query?: NotificationQuery, heads = this.snapshot?.heads): Promise<void> {
		const session = this.session;
		try {
			await this.request({ kind: 'change', action, ids, heads, query });
		} finally {
			// A partially failed mark-all may already have committed on this device.
			if (session === this.session) { this.clearPages(); this.refresh(); }
		}
	}

	async respond(id: string, accept: boolean): Promise<boolean> {
		const ok = await this.request<boolean>({ kind: 'respond', id, accept });
		if (ok) { this.clearPages(); this.refresh(); }
		return ok;
	}
	unreadForOwner(owner: string): boolean | undefined { return this.scope === owner && this.snapshot ? this.snapshot.unread > 0 : undefined; }
	hasUnread(): boolean { return !!this.summary?.unread; }
}
