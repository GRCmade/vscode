/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { isMouseEvent } from '../../base/browser/dom.js';
import { toAction } from '../../base/common/actions.js';
import type { IContextMenuService } from '../../platform/contextview/browser/contextView.js';
import { RunOnceScheduler } from '../../base/common/async.js';
import { safeIntl } from '../../base/common/date.js';
import { Disposable } from '../../base/common/lifecycle.js';
import { equals } from '../../base/common/objects.js';
import { button, element, icon, type LaunchpadLabel } from './studioLaunchpadPicker.js';
import { noticeMark } from './studioNotificationArtwork.js';
import { loadingStatus, setActionLoading } from './studioLoading.js';
import { noticeDestinations, type NoticeDestination, type NotificationPage, type NotificationQuery, type NotificationSummary, type NoticeCategory, type ProjectNotificationHistory, type StudioNotice, type StudioNotificationInbox } from './studioNotificationInbox.js';

export class LaunchpadNotifications extends Disposable {
	readonly element = element('section', 'lp-notifications');
	private readonly category = element('select');
	private readonly origin = element('select');
	private readonly search = element('input');
	private readonly list = element('div', 'lp-notice-list lp-scroll');
	private readonly detail = element('article', 'lp-notice-detail lp-scroll');
	private readonly status = element('div', 'lp-notice-status');
	private readonly readAll: HTMLButtonElement;
	private readonly rows = new Map<string, HTMLButtonElement>();
	private readonly readError = element('div', 'lp-notice-status');
	private readonly pages = element('div', 'lp-notice-pages');
	private readonly tabs = new Map<NotificationQuery['filter'], HTMLButtonElement>();
	private readonly previous: string[] = [];
	private readonly debounce = this._register(new RunOnceScheduler(() => this.reset(), 220));
	private readonly names: Record<NoticeCategory, string>;
	private readonly day = safeIntl.DateTimeFormat();
	private readonly time = safeIntl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
	private scope?: string;
	private active = false;
	private summary?: NotificationSummary;
	private filter: NotificationQuery['filter'] = 'all';
	private page?: NotificationPage;
	private current?: StudioNotice;
	private projectHistory?: { element: HTMLElement; refresh(): void };
	private expanded?: string;
	private generation = 0;
	private selection = 0;
	private saving = false;

	constructor(private readonly t: LaunchpadLabel, private readonly inbox: StudioNotificationInbox, private readonly open: (row: StudioNotice, destination: NoticeDestination) => Promise<boolean>,
		private readonly contextMenu: IContextMenuService) {
		super();
		this.names = { store: t('Store', '商店'), library: t('Library', '仓库'), collaboration: t('Collaboration', '协作'), models: t('Models', '模型'), billing: t('Billing', '账单'), security: t('Security', '安全'), system: t('System', '系统') };
		const header = element('header', 'lp-notice-head');
		const settings = button(t('Notification settings', '通知设置'), 'settings-gear', () => void this.execute(settings, () => inbox.request({ kind: 'settings' })), 'lp-outline');
		const toolbar = element('div', 'lp-notice-actions');
		this.readAll = button(t('Mark all as read', '全部已读'), 'check-all', () => this.markAllRead(), 'lp-outline');
		this.readAll.disabled = true;
		toolbar.append(this.readAll);
		header.append(element('h1', '', t('Notifications', '通知中心')), toolbar, settings);
		const filters = element('div', 'lp-notice-filters');
		for (const [id, name] of [['all', t('All', '全部')], ['unread', t('Unread', '未读')], ['pending', t('Pending', '待处理')], ['archived', t('Archived', '已归档')]] as const) {
			const tab = button(name, '', () => { if (this.filter !== id) { this.filter = id; this.reset(); } });
			this.tabs.set(id, tab);
			filters.append(tab);
		}
		const select = (node: HTMLSelectElement, choices: Record<string, string>) => {
			node.setAttribute('aria-label', choices['']);
			for (const [key, name] of Object.entries(choices)) {
				const option = element('option', '', name);
				option.value = key;
				node.append(option);
			}
			node.addEventListener('change', () => this.reset());
			filters.append(node);
		};
		select(this.origin, { '': t('Online and local', '线上和本地'), online: t('Online', '线上'), local: t('Local', '本地') });
		select(this.category, { '': t('All sources', '全部来源'), ...this.names });
		this.search.type = 'search';
		this.search.maxLength = 200;
		this.search.placeholder = t('Search notifications', '搜索通知');
		this.search.setAttribute('aria-label', this.search.placeholder);
		this.search.addEventListener('input', () => {
			this.readAll.disabled = true;
			this.debounce.schedule();
		});
		this.search.addEventListener('keydown', e => { if (e.key === 'Enter') { this.debounce.cancel(); this.reset(); } });
		filters.append(this.search);
		this.status.setAttribute('role', 'status');
		this.readError.setAttribute('role', 'status');
		this.detail.hidden = true;
		const body = element('div', 'lp-notice-body');
		body.append(this.list, this.detail);
		this.element.append(header, filters, this.status, body, this.pages);
		this.element.addEventListener('keydown', e => { if (e.key === 'Escape' && !this.detail.hidden) { e.stopPropagation(); this.hideDetail(true); } });
	}

	private query(): NotificationQuery {
		return { filter: this.filter, category: this.category.value as NoticeCategory || undefined, origin: this.origin.value as NotificationQuery['origin'] || undefined,
			q: this.search.value.trim(), before: this.previous.at(-1) };
	}

	update(active: boolean): void {
		if (this.scope !== this.inbox.scope) {
			this.scope = this.inbox.scope;
			this.summary = undefined;
			this.active = false;
			this.saving = false;
			this.configure();
		}
		const enter = active && !this.active;
		this.active = active;
		if (!active) {
			++this.generation;
			++this.selection;
			if (!this.current && !this.detail.hidden) { this.hideDetail(); }
			return;
		}
		if (enter || this.summary !== this.inbox.summary) {
			this.summary = this.inbox.summary;
			void this.load();
		}
	}

	configure(category?: NoticeCategory): void {
		this.expanded = undefined;
		this.filter = 'all';
		this.origin.value = '';
		this.category.value = category ?? '';
		this.search.value = '';
		this.reset();
	}

	private hideDetail(restoreFocus = false): void {
		const origin = this.current && this.rows.get(this.current.id);
		origin?.removeAttribute('aria-current');
		++this.selection;
		this.current = undefined;
		this.projectHistory = undefined;
		this.detail.hidden = true;
		this.detail.replaceChildren();
		if (restoreFocus) { (origin ?? this.rows.values().next().value ?? this.tabs.get(this.filter))?.focus({ preventScroll: true }); }
	}

	private reset(clearHistory = true): void {
		this.debounce.cancel();
		++this.generation;
		this.hideDetail();
		if (clearHistory) { this.previous.length = 0; }
		if (!this.page || this.page !== this.inbox.cachedPage(this.query())) {
			this.page = undefined;
			this.rows.clear();
			this.list.replaceChildren();
			this.readAll.disabled = true;
			this.pages.replaceChildren();
		}
		this.status.replaceChildren();
		if (this.active) { void this.load(); }
	}

	private fail(retry: () => void): void {
		this.status.replaceChildren(element('span', '', this.t('Could not update notifications.', '未能更新通知。')), button(this.t('Retry', '重试'), 'refresh', retry));
	}

	private present(page: NotificationPage): void {
		const t = this.t;
		this.status.replaceChildren();
		if (page.offline) {
			this.status.append(element('span', '', t('Online notifications unavailable.', '线上通知暂不可用。')), button(t('Retry', '重试'), 'refresh', () => void this.load(true)));
		}
		if (this.page === page || equals(this.page, page)) {
			this.readAll.disabled = !this.canReadAll(page);
		} else {
			this.render(page);
		}
		this.page = page;
	}

	private async load(force = false): Promise<void> {
		const generation = ++this.generation;
		const current = this.current;
		if (this.scope !== this.inbox.scope) { return; }
		for (const [key, tab] of this.tabs) { tab.setAttribute('aria-pressed', String(key === this.filter)); }
		try {
			const { cached, pending } = this.inbox.page(this.query(), force);
			if (cached) { this.present(cached); }
			if (pending) {
				this.list.setAttribute('aria-busy', 'true');
				if (!this.page) { this.status.replaceChildren(loadingStatus(this.t('Loading notifications…', '正在加载通知…'))); }
				const page = await pending;
				if (generation !== this.generation || this._store.isDisposed) { return; }
				if (page.offline && this.page?.items.some(item => item.origin === 'online')) {
					this.fail(() => void this.load(true));
					return;
				}
				if (!page.items.length && this.previous.length && !page.offline) {
					// Opening the final unread item on a page must not dismiss its detail.
					this.previous.pop();
					void this.load();
					return;
				}
				this.present(page);
			}
			// The list response normally already contains the detail and its updated read state.
			if (current && current === this.current) {
				if (current.origin === 'chat' && !this.page?.items.some(item => item.id === current.id)) { this.hideDetail(); }
				else { void this.show(current.id, false, this.page?.items.find(item => item.id === current.id)); }
			}
		} catch {
			if (generation === this.generation && !this._store.isDisposed) { this.fail(() => void this.load(true)); }
		} finally {
			if (generation === this.generation) { this.list.setAttribute('aria-busy', 'false'); }
		}
	}

	private async execute(control: HTMLButtonElement, work: () => Promise<unknown>): Promise<void> {
		if (this.saving || this.scope !== this.inbox.scope) { return; }
		const owner = this.scope;
		this.saving = true;
		setActionLoading(control, true);
		try {
			const ok = await work();
			if (ok === false) { throw new Error(); }
			if (owner === this.scope && this.active) { void this.load(); }
		} catch {
			if (owner === this.scope && this.active) { this.fail(() => void this.execute(control, work)); }
		} finally {
			if (owner === this.scope) { this.saving = false; }
			setActionLoading(control, false);
		}
	}

	private control(name: string, glyph: string, action: 'archive' | 'restore', id: string): HTMLButtonElement {
		const b = button(name, glyph, () => void this.execute(b, async () => {
			await this.inbox.change(action, [id]);
			if (this.current?.id === id) { this.hideDetail(); }
		}), 'lp-outline');
		return b;
	}

	private markAllRead(): void {
		if (!this.page || !this.canReadAll(this.page)) { return; }
		const query = this.query(), heads = this.page.heads;
		// An offline page has no online snapshot. Never clear unseen remote notifications.
		if (this.page.offline) { query.origin = 'local'; }
		void this.execute(this.readAll, () => this.inbox.change('read', undefined, query, heads));
	}

	private canReadAll(page: NotificationPage): boolean {
		const { filter, q, category, origin } = this.query();
		if (this.debounce.isScheduled() || q || filter === 'archived' || filter === 'pending') { return false; }
		// Check the entire filtered inbox, including other pages but excluding chat conversations.
		if (page.items.some(item => !item.read && item.origin !== 'chat')) { return true; }
		const counts = this.inbox.summary?.byOrigin;
		if (!counts || (!page.next && !this.previous.length)) { return false; }
		return (['online', 'local'] as const).some(source => {
			if ((origin && source !== origin) || (source === 'online' && page.offline)) { return false; }
			return category ? !!counts[source][category] : Object.values(counts[source]).some(Boolean);
		});
	}

	private render(page: NotificationPage): void {
		const t = this.t;
		const focus = this.list.ownerDocument.activeElement;
		const focused = this.list.contains(focus) ? (focus as HTMLElement).closest<HTMLElement>('[data-key]')?.dataset.key : undefined;
		const scroll = this.list.scrollTop;
		let restore: HTMLButtonElement | undefined;
		const fragment = this.list.ownerDocument.createDocumentFragment();
		this.rows.clear();
		this.readAll.disabled = !this.canReadAll(page);
		if (!page.items.length) {
			const empty = element('div', 'lp-notice-empty');
			empty.append(icon('inbox'), element('span', '', t('No notifications', '暂无通知')));
			fragment.append(empty);
		}
		let day = '';
		for (const item of page.items) {
			const date = new Date(item.time);
			const label = this.day.value.format(date);
			if (label !== day) { day = label; fragment.append(element('h2', '', label)); }
			const row = element('div', 'lp-notice-row');
			row.dataset.key = item.id;
			row.classList.toggle('unread', !item.read);
			const main = button('', '', () => void (item.projectGroup ? this.show(item.id, true, item) : this.activate(item)), 'lp-notice-main');
			main.classList.toggle('expanded', item.id === this.expanded);
			const details = (event: MouseEvent | KeyboardEvent) => this.detailsMenu(main, item, event, () => void this.show(item.id, true, item));
			main.addEventListener('contextmenu', details);
			main.addEventListener('keydown', event => {
				if (event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey) { details(event); }
			});
			this.rows.set(item.id, main);
			if (this.current?.id === item.id) { main.setAttribute('aria-current', 'true'); }
			if (!item.read) {
				const dot = element('span', 'lp-notice-dot');
				dot.setAttribute('role', 'img');
				dot.setAttribute('aria-label', t('Unread', '未读'));
				main.append(dot);
			}
			const meta = element('span', 'lp-notice-sub');
			main.append(noticeMark(item));
			meta.append(element('span', '', this.names[item.category] + ' · ' + (item.origin === 'local' ? t('Local', '本地') : t('Online', '线上'))));
			if (item.count) { meta.append(element('strong', '', t(`${item.count} unread`, `${item.count} 条未读`))); }
			if (item.task) { meta.append(element('span', '', item.task === 'open' ? t('Pending', '待处理') : t('Resolved', '已处理'))); }
			if (item.level !== 'info') { meta.append(element('span', '', item.level === 'urgent' ? t('Urgent', '紧急') : t('Important', '重要'))); }
			meta.append(element('time', '', this.time.value.format(date)));
			main.append(meta, element('span', 'lp-notice-title', item.title));
			if (item.detail) {
				const description = element('span', 'lp-notice-description', item.detail);
				description.title = item.detail;
				main.append(description);
			}
			row.append(main);
			if (focused === item.id) { restore = main; }
			if (item.origin !== 'chat' && item.read && item.task !== 'open') {
				row.append(item.archived
					? this.control(t('Restore', '恢复'), 'discard', 'restore', item.id)
					: this.control(t('Archive', '归档'), 'archive', 'archive', item.id));
			}
			fragment.append(row);
		}
		this.list.replaceChildren(fragment);
		this.list.scrollTop = scroll;
		restore?.focus({ preventScroll: true });
		this.pages.replaceChildren();
		if (this.previous.length) { this.pages.append(button(t('Previous', '上一页'), 'chevron-left', () => { this.previous.pop(); this.reset(false); })); }
		const next = page.next;
		if (next) { this.pages.append(button(t('Next', '下一页'), 'chevron-right', () => { this.previous.push(next); this.reset(false); })); }
	}

	/** True when navigation leaves the Launchpad. The tray must not bring it back over the destination. */
	async activate(item: StudioNotice): Promise<boolean> {
		if (this._store.isDisposed || this.scope !== this.inbox.scope) { return false; }
		this.hideDetail();
		if (item.origin !== 'chat' && !item.read) { void this.markRead(item); }
		return this.open(item, noticeDestinations(item)[0]);
	}

	expand(id: string): void {
		this.expanded = id;
		for (const [key, button] of this.rows) { button.classList.toggle('expanded', key === id); }
		this.rows.get(id)?.focus();
	}

	detailsMenu(button: HTMLElement, item: StudioNotice, event: MouseEvent | KeyboardEvent, show: () => void): void {
		event.preventDefault();
		event.stopPropagation();
		const scope = this.inbox.scope;
		this.contextMenu.showContextMenu({
			getMenuClassName: () => 'studio-workbench-menu',
			getAnchor: () => isMouseEvent(event) ? { x: event.clientX, y: event.clientY } : button,
			getActions: () => [toAction({ id: 'studio.notification.details', label: this.t('View details', '查看详情'), class: 'codicon codicon-info',
				run: () => { if (scope && scope === this.inbox.scope && !this._store.isDisposed && button.isConnected && item.id) { show(); } } })],
		});
	}

	private async markRead(item: StudioNotice): Promise<void> {
		const { id } = item;
		const owner = this.scope;
		try {
			// A local summary may have acquired another result since this detail was rendered.
			const heads = item.origin === 'local' ? { local: item.version, online: 0, chat: 0 } : undefined;
			await this.inbox.change('read', [id], undefined, heads);
			if (this.active && owner === this.scope) { void this.load(); }
		} catch {
			if (this._store.isDisposed || !this.active || owner !== this.scope) { return; }
			if (!this.current) { this.fail(() => void this.markRead(item)); return; }
			if (this.current.id !== id || this.current.read) { return; }
			const retry = button(this.t('Retry', '重试'), 'refresh', () => void this.show(id), 'lp-outline');
			this.readError.replaceChildren(element('span', '', this.t('Could not mark this notification as read.', '未能将这条通知标为已读。')), retry);
			this.detail.append(this.readError);
		}
	}

	private history(item: StudioNotice): { element: HTMLElement; refresh(): void } {
		const t = this.t;
		const section = element('section', 'lp-notice-history');
		const rows = element('ol');
		const status = element('div', 'lp-notice-status');
		status.setAttribute('role', 'status');
		const owner = this.scope;
		let nextCursor: string | undefined;
		let revision = 0;
		const current = () => section.isConnected && !this._store.isDisposed && owner === this.inbox.scope && this.current?.id === item.id;
		const load = async (before?: string) => {
			const request = ++revision;
			status.replaceChildren(loadingStatus(t('Loading history…', '正在加载历史…')));
			try {
				const page = await this.inbox.request<ProjectNotificationHistory>({ kind: 'runHistory', id: item.id, query: { before } });
				if (!current() || request !== revision) { return; }
				const fragment = rows.ownerDocument.createDocumentFragment();
				for (const row of page.items) {
					const entry = element('li');
					entry.dataset.notice = row.id;
					entry.append(element('time', '', new Date(row.time).toLocaleString()), element('h4', '', row.title), element('p', '', row.detail));
					if (row.task === 'open') { entry.append(element('small', '', t('Pending', '待处理'))); }
					if (row.target?.type === 'run' && row.target.entry) {
						const label = row.target.id ? t('Open run', '查看运行') : t('View schedules', '查看定时任务');
						entry.append(button(label, 'arrow-right', () => {
							if (current()) { void this.open(row, 'native'); }
						}, 'lp-outline'));
					}
					fragment.append(entry);
				}
				const scroll = this.detail.scrollTop;
				if (before) {
					rows.append(fragment);
					nextCursor = page.next;
				} else {
					const last = page.items.at(-1)?.id;
					const existing = Array.from(rows.children);
					const overlap = existing.findIndex(row => (row as HTMLElement).dataset.notice === last);
					const older = page.next && overlap >= 0 ? existing.slice(overlap + 1) : [];
					rows.replaceChildren(fragment, ...older);
					if (!older.length) { nextCursor = page.next; }
				}
				this.detail.scrollTop = scroll;
				status.replaceChildren();
				const next = nextCursor;
				if (next) { status.append(button(t('Load older notifications', '加载更早的通知'), 'chevron-down', () => void load(next), 'lp-outline')); }
				else if (!rows.childElementCount) { status.textContent = t('No notification history', '暂无通知历史'); }
			} catch {
				if (current() && request === revision) {
					status.replaceChildren(element('span', '', t('Could not load history.', '未能加载通知历史。')),
						button(t('Retry', '重试'), 'refresh', () => void load(before), 'lp-outline'));
				}
			}
		};
		section.append(element('h3', '', t('Notification history', '通知历史')), rows, status);
		return { element: section, refresh: () => void load() };
	}

	async show(id: string, mark = true, preview?: StudioNotice): Promise<void> {
		if (this.scope !== this.inbox.scope) { return; }
		const seq = ++this.selection;
		const t = this.t;
		const cached = preview?.origin === 'chat' || preview?.projectGroup ? preview : this.inbox.cachedNotice(id);
		if (mark) {
			if (this.current) { this.rows.get(this.current.id)?.removeAttribute('aria-current'); }
			this.current = undefined;
			this.projectHistory = undefined;
			this.detail.hidden = false;
			if (!cached) { this.detail.replaceChildren(loadingStatus(t('Loading…', '加载中…'))); }
		}
		try {
			const item = cached ?? await this.inbox.request<StudioNotice>({ kind: 'open', id });
			if (seq !== this.selection || this._store.isDisposed) { return; }
			if (!item || item.id !== id) { throw new Error(); }
			// A read receipt refreshes the summary. Keep focus and scroll in an unchanged detail panel.
			if (!mark && this.current && equals({ ...this.current, read: item.read, version: item.projectGroup ? this.current.version : item.version }, item)) {
				this.current = item;
				if (item.read) { this.readError.remove(); }
				return;
			}
			const refreshHistory = !this.projectHistory || this.current?.version !== item.version;
			this.current = item;
			this.rows.get(id)?.setAttribute('aria-current', 'true');
			const close = button(t('Close', '关闭'), 'close', () => this.hideDetail(true), 'lp-outline');
			const actions = element('div', 'lp-notice-actions');
			if (item.task === 'open' && (item.target?.type === 'friend' || item.target?.type === 'join')) {
				for (const accept of [true, false]) {
					const b = button(accept ? t('Accept', '同意') : t('Decline', '拒绝'), accept ? 'check' : 'close', () => void this.execute(b, async () => {
						const ok = await this.inbox.respond(id, accept);
						if (ok) { this.hideDetail(); }
						return ok;
					}), accept ? 'lp-primary' : 'lp-outline');
					actions.append(b);
				}
			} else if (item.target && item.task !== 'done' && !item.projectGroup) {
				for (const [index, destination] of noticeDestinations(item).entries()) {
					const web = destination === 'web';
					const label = web ? t('Open in Web', '在 Web 中打开') : destination === 'native' ? t('Open', '前往查看') : t('Open in Studio', '在 Studio 中打开');
					actions.append(button(label, web ? 'link-external' : 'arrow-right', () => {
						if (!this._store.isDisposed && this.scope === this.inbox.scope && this.current?.id === id && actions.isConnected) {
							void this.open(item, destination);
						}
					}, index === 0 ? 'lp-primary' : 'lp-outline'));
				}
			}
			actions.append(close);
			this.detail.hidden = false;
			const heading = element('div', 'lp-notice-heading');
			heading.append(noticeMark(item), element('small', '', this.names[item.category] + ' · ' + new Date(item.time).toLocaleString()));
			const scroll = this.detail.scrollTop;
			this.detail.replaceChildren(heading,
				element('h2', '', item.title), element('p', '', item.detail), actions);
			if (item.projectGroup) {
				this.projectHistory ??= this.history(item);
				this.detail.append(this.projectHistory.element);
				if (refreshHistory) { this.projectHistory.refresh(); }
			}
			if (!mark) { this.detail.scrollTop = scroll; }
			if (mark) {
				close.focus({ preventScroll: true });
				if (!item.read && item.origin !== 'chat') { await this.markRead(item); }
			}
		} catch {
			if (seq === this.selection) {
				this.hideDetail();
				this.fail(() => void this.show(id));
			}
		}
	}
}
