/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Emitter } from '../../base/common/event.js';
import { Disposable } from '../../base/common/lifecycle.js';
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
	time: number;
	version: number;
	read: boolean;
	archived: boolean;
	task?: 'open' | 'done';
	count?: number;
	uri?: string;
	target?: { type: string; id?: string; ref?: string; entry?: string; session?: string };
}
export interface NotificationHeads { online: number; local: number; chat: number }
export interface NotificationSummary {
	unread: number; chatUnread: number; counts: Partial<Record<NoticeCategory, number>>;
	byOrigin: Record<'online' | 'local', Partial<Record<NoticeCategory, number>>>;
	latest?: StudioNotice; heads: NotificationHeads; previews: StudioNotice[]; offline: boolean;
}
export interface NotificationPage { items: StudioNotice[]; heads: NotificationHeads; next?: string; offline: boolean }
export interface NotificationQuery {
	origin?: 'local' | 'online' | 'chat'; category?: NoticeCategory; filter: 'all' | 'unread' | 'archived' | 'pending';
	q?: string; before?: string;
}

/** The workbench only presents the host-owned inbox. Transient editor messages never become account data. */
export class StudioNotificationInbox extends Disposable {
	private owner?: string;
	private previewOwner?: string;
	private snapshot?: NotificationSummary;
	private revision = 0;
	private reading = false;
	private again = false;
	private readonly changed = this._register(new Emitter<void>());
	private readonly wake = this._register(new RunOnceScheduler(() => this.refresh(), 100));
	readonly onDidChange = this.changed.event;
	get summary(): NotificationSummary | undefined { return this.scope ? this.snapshot : undefined; }
	get scope(): string | undefined { return this.previewOwner && this.previewOwner !== this.owner ? undefined : this.owner; }
	setPreviewOwner(owner: string | undefined): void {
		if (owner === this.previewOwner) { return; }
		this.previewOwner = owner;
		if (!this.scope) { this.snapshot = undefined; }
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
				this.snapshot = undefined;
				this.changed.fire();
			}
			this.refresh();
		};
		this._register(CommandsRegistry.registerCommand('studio.internalNotificationChanged', () => this.wake.schedule()));
		this._register(commands.onDidExecuteCommand(({ commandId, args }) => {
			if (commandId === 'studio.internalUpdateAccountMenuState') { ++this.revision; update(args[0]); }
		}));
		const revision = this.revision;
		void commands.executeCommand('studio.internalGetAccountMenuState').then(state => {
			if (this.revision === revision && !this._store.isDisposed) { update(state); }
		}, () => undefined);
	}

	async request<T>(request: object): Promise<T> {
		const owner = this.scope;
		if (!owner || this._store.isDisposed) { throw new Error('Notification account unavailable'); }
		const result = await this.commands.executeCommand<T>('studio.internalNotifications', owner, request);
		if (result === undefined || owner !== this.scope || this._store.isDisposed) { throw new Error('Notification account changed'); }
		return result;
	}

	refresh(): void {
		if (!this.scope || this._store.isDisposed) { return; }
		if (this.reading) { this.again = true; return; }
		this.reading = true;
		void this.request<NotificationSummary>({ kind: 'summary' }).then(summary => {
			if (summary && JSON.stringify(summary) !== JSON.stringify(this.snapshot)) {
				this.snapshot = summary;
				this.changed.fire();
			}
		}, () => undefined).finally(() => {
			this.reading = false;
			if (this.again) { this.again = false; this.wake.schedule(); }
		});
	}

	async change(action: 'read' | 'archive' | 'restore', ids?: string[], query?: NotificationQuery, heads = this.snapshot?.heads): Promise<void> {
		await this.request({ kind: 'change', action, ids, heads, query });
		this.refresh();
	}
	unreadForOwner(owner: string): boolean | undefined { return this.scope === owner && this.snapshot ? this.snapshot.unread > 0 : undefined; }
	hasUnread(): boolean { return !!this.summary?.unread; }
}
