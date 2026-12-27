/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { RunOnceScheduler } from '../../base/common/async.js';
import { Disposable } from '../../base/common/lifecycle.js';
import { button, element, icon, type LaunchpadLabel } from './studioLaunchpadPicker.js';
import { loadingStatus, setActionLoading } from './studioLoading.js';
import type { NotificationPage, NotificationQuery, NoticeCategory, StudioNotice, StudioNotificationInbox } from './studioNotificationInbox.js';

export class LaunchpadNotifications extends Disposable {
	readonly element = element('section', 'lp-notifications');
	private readonly category = element('select');
	private readonly origin = element('select');
	private readonly search = element('input');
	private readonly list = element('div', 'lp-notice-list lp-scroll');
	private readonly detail = element('article', 'lp-notice-detail lp-scroll');
	private readonly status = element('div', 'lp-notice-status');
	private readonly toolbar = element('div', 'lp-notice-actions');
	private readonly batch = element('div', 'lp-notice-batch');
	private readonly pages = element('div', 'lp-notice-pages');
	private readonly tabs = new Map<NotificationQuery['filter'], HTMLButtonElement>();
	private readonly selected = new Set<string>();
	private readonly previous: string[] = [];
	private readonly debounce = this._register(new RunOnceScheduler(() => this.reset(), 220));
	private readonly names: Record<NoticeCategory, string>;
	private scope?: string;
	private active = false;
	private token = '';
	private filter: NotificationQuery['filter'] = 'all';
	private page?: NotificationPage;
	private current?: StudioNotice;
	private generation = 0;
	private selection = 0;
	private saving = false;

	constructor(private readonly t: LaunchpadLabel, private readonly inbox: StudioNotificationInbox, private readonly open: (row: StudioNotice) => void) {
		super();
		this.names = { store: t('Store', '商店'), library: t('Library', '仓库'), collaboration: t('Collaboration', '协作'), models: t('Models', '模型'), billing: t('Billing', '账单'), security: t('Security', '安全'), system: t('System', '系统') };
		const header = element('header', 'lp-notice-head');
		const settings = button(t('Notification settings', '通知设置'), 'settings-gear', () => void this.execute(settings, () => inbox.request({ kind: 'settings' })), 'lp-outline');
		header.append(element('h1', '', t('Notifications', '通知中心')), this.toolbar, settings);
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
		this.search.addEventListener('input', () => this.debounce.schedule());
		this.search.addEventListener('keydown', e => { if (e.key === 'Enter') { this.debounce.cancel(); this.reset(); } });
		filters.append(this.search);
		this.status.setAttribute('role', 'status');
		this.detail.hidden = true;
		const body = element('div', 'lp-notice-body');
		body.append(this.list, this.detail);
		this.element.append(header, filters, this.batch, this.status, body, this.pages);
		this.element.addEventListener('keydown', e => { if (e.key === 'Escape' && this.current) { e.stopPropagation(); this.hideDetail(); } });
	}

	private query(): NotificationQuery {
		return { filter: this.filter, category: this.category.value as NoticeCategory || undefined, origin: this.origin.value as NotificationQuery['origin'] || undefined,
			q: this.search.value.trim(), before: this.previous.at(-1) };
	}

	update(active: boolean): void {
		if (this.scope !== this.inbox.scope) {
			this.scope = this.inbox.scope;
			this.active = false;
			this.saving = false;
			this.configure();
		}
		const enter = active && !this.active;
		this.active = active;
		if (!active) { ++this.generation; return; }
		const token = JSON.stringify(this.inbox.summary);
		if (enter || this.token !== token) {
			this.token = token;
			void this.load();
			if (this.current && this.current.origin !== 'chat') { void this.show(this.current.id, false); }
		}
	}

	configure(category?: NoticeCategory): void {
		this.filter = 'all';
		this.origin.value = '';
		this.category.value = category ?? '';
		this.search.value = '';
		this.reset();
	}

	private hideDetail(): void {
		++this.selection;
		this.current = undefined;
		this.detail.hidden = true;
		this.detail.replaceChildren();
	}

	private reset(clearHistory = true): void {
		this.debounce.cancel();
		++this.generation;
		this.hideDetail();
		if (clearHistory) { this.previous.length = 0; }
		this.page = undefined;
		this.selected.clear();
		this.list.replaceChildren();
		this.toolbar.replaceChildren();
		this.batch.replaceChildren();
		this.pages.replaceChildren();
		this.status.replaceChildren();
		if (this.active) { void this.load(); }
	}

	private fail(retry: () => void): void {
		this.status.replaceChildren(element('span', '', this.t('Could not update notifications.', '未能更新通知。')), button(this.t('Retry', '重试'), 'refresh', retry));
	}

	private async load(): Promise<void> {
		const generation = ++this.generation;
		const t = this.t;
		for (const [key, tab] of this.tabs) { tab.setAttribute('aria-pressed', String(key === this.filter)); }
		this.list.setAttribute('aria-busy', 'true');
		if (!this.page) { this.status.replaceChildren(loadingStatus(t('Loading notifications…', '正在加载通知…'))); }
		try {
			const page = await this.inbox.request<NotificationPage>({ kind: 'page', query: this.query() });
			if (generation !== this.generation || this._store.isDisposed) { return; }
			if (!page || !Array.isArray(page.items)) { throw new Error(); }
			if (page.offline && this.page && this.page.items.some(item => item.origin === 'online')) {
				this.fail(() => void this.load());
				return;
			}
			if (!page.items.length && this.previous.length && !page.offline) { this.previous.pop(); this.reset(false); return; }
			this.page = page;
			this.status.replaceChildren();
			if (page.offline) {
				this.status.append(element('span', '', t('Online notifications unavailable.', '线上通知暂不可用。')), button(t('Retry', '重试'), 'refresh', () => void this.load()));
			}
			for (const id of this.selected) { if (!page.items.some(row => row.id === id)) { this.selected.delete(id); } }
			this.render(page);
		} catch {
			if (generation === this.generation) { this.fail(() => void this.load()); }
		} finally {
			if (generation === this.generation) { this.list.setAttribute('aria-busy', 'false'); }
		}
	}

	private async execute(control: HTMLButtonElement, work: () => Promise<unknown>): Promise<void> {
		if (this.saving) { return; }
		const owner = this.scope;
		this.saving = true;
		setActionLoading(control, true);
		try {
			const ok = await work();
			if (ok === false) { throw new Error(); }
			if (owner === this.scope && this.active) { this.selected.clear(); void this.load(); }
		} catch {
			if (owner === this.scope && this.active) { this.fail(() => void this.execute(control, work)); }
		} finally {
			if (owner === this.scope) { this.saving = false; }
			setActionLoading(control, false);
		}
	}

	private control(name: string, glyph: string, action: 'read' | 'archive' | 'restore', ids?: string[]): HTMLButtonElement {
		const query = this.query(), heads = this.page?.heads;
		const b = button(name, glyph, () => void this.execute(b, () => this.inbox.change(action, ids, query, heads)), 'lp-outline');
		return b;
	}
	private batchControls(): void {
		const t = this.t;
		this.batch.replaceChildren();
		if (!this.selected.size) { return; }
		const ids = [...this.selected];
		const items = this.page!.items.filter(row => this.selected.has(row.id));
		this.batch.append(element('span', '', t(`${ids.length} selected`, `已选 ${ids.length} 条`)));
		if (items.some(row => !row.read)) { this.batch.append(this.control(t('Mark as read', '标为已读'), 'mail-read', 'read', ids)); }
		if (this.filter === 'archived') { this.batch.append(this.control(t('Restore', '恢复'), 'discard', 'restore', ids)); }
		else if (items.every(row => row.read && row.task !== 'open')) { this.batch.append(this.control(t('Archive', '归档'), 'archive', 'archive', ids)); }
	}

	private render(page: NotificationPage): void {
		const t = this.t;
		const focus = this.list.ownerDocument.activeElement;
		const focused = this.list.contains(focus) ? (focus as HTMLElement).closest<HTMLElement>('[data-key]')?.dataset.key : undefined;
		const scroll = this.list.scrollTop;
		let restore: HTMLButtonElement | undefined;
		const fragment = this.list.ownerDocument.createDocumentFragment();
		this.toolbar.replaceChildren();
		if (!this.search.value.trim() && this.filter !== 'archived' && this.filter !== 'pending') {
			const readAll = this.control(t('Mark all as read', '全部已读'), 'check-all', 'read');
			const summary = this.inbox.summary;
			const category = this.query().category;
			if (summary) {
				const count = category ? summary.counts[category] ?? 0 : summary.unread;
				const chat = !category || category === 'collaboration' ? summary.chatUnread : 0;
				readAll.disabled = count <= chat;
			}
			this.toolbar.append(readAll);
		}
		this.batchControls();
		if (!page.items.length) {
			const empty = element('div', 'lp-notice-empty');
			empty.append(icon('inbox'), element('span', '', t('No notifications', '暂无通知')));
			fragment.append(empty);
		}
		let day = '';
		for (const item of page.items) {
			const date = new Date(item.time);
			const label = date.toLocaleDateString();
			if (label !== day) { day = label; fragment.append(element('h2', '', label)); }
			const row = element('div', 'lp-notice-row');
			row.dataset.key = item.id;
			row.classList.toggle('unread', !item.read);
			if (item.origin !== 'chat') {
				const checkbox = element('input');
				checkbox.type = 'checkbox'; checkbox.checked = this.selected.has(item.id);
				checkbox.setAttribute('aria-label', t('Select ', '选择 ') + item.title);
				checkbox.addEventListener('change', () => { if (checkbox.checked) { this.selected.add(item.id); } else { this.selected.delete(item.id); } this.batchControls(); });
				row.append(checkbox);
			} else { row.append(icon('comment-discussion')); }
			const main = button('', '', () => item.origin === 'chat' ? this.open(item) : void this.show(item.id), 'lp-notice-main');
			const meta = element('span', 'lp-notice-sub');
			meta.append(element('span', '', this.names[item.category] + ' · ' + (item.origin === 'local' ? t('Local', '本地') : t('Online', '线上'))));
			if (!item.read) { meta.append(element('strong', '', item.count ? t(`${item.count} unread`, `${item.count} 条未读`) : t('Unread', '未读'))); }
			if (item.task) { meta.append(element('span', '', item.task === 'open' ? t('Pending', '待处理') : t('Resolved', '已处理'))); }
			if (item.level !== 'info') { meta.append(element('span', '', item.level === 'urgent' ? t('Urgent', '紧急') : t('Important', '重要'))); }
			meta.append(element('time', '', date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })));
			main.append(meta, element('span', 'lp-notice-title', item.title));
			if (item.detail) { main.append(element('span', 'lp-notice-description', item.detail)); }
			row.append(main);
			if (focused === item.id) { restore = main; }
			if (item.origin !== 'chat') {
				if (!item.read) { row.append(this.control(t('Mark as read', '标为已读'), 'mail-read', 'read', [item.id])); }
				else if (item.archived) { row.append(this.control(t('Restore', '恢复'), 'discard', 'restore', [item.id])); }
				else if (item.task !== 'open') { row.append(this.control(t('Archive', '归档'), 'archive', 'archive', [item.id])); }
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

	async show(id: string, mark = true): Promise<void> {
		const seq = ++this.selection;
		const t = this.t;
		if (mark) {
			this.current = undefined;
			this.detail.hidden = false;
			this.detail.replaceChildren(loadingStatus(t('Loading…', '加载中…')));
		}
		try {
			const item = await this.inbox.request<StudioNotice>({ kind: 'open', id });
			if (seq !== this.selection || this._store.isDisposed) { return; }
			if (!item) { throw new Error(); }
			this.current = item;
			const close = button(t('Close', '关闭'), 'close', () => this.hideDetail(), 'lp-outline');
			const actions = element('div', 'lp-notice-actions');
			if (item.task === 'open' && (item.target?.type === 'friend' || item.target?.type === 'join')) {
				for (const accept of [true, false]) {
					const b = button(accept ? t('Accept', '同意') : t('Decline', '拒绝'), accept ? 'check' : 'close', () => void this.execute(b, async () => {
						const ok = await this.inbox.request<boolean>({ kind: 'respond', id, accept });
						if (ok) { this.hideDetail(); }
						return ok;
					}), accept ? 'lp-primary' : 'lp-outline');
					actions.append(b);
				}
			} else if (item.target && item.task !== 'done') {
				actions.append(button(t('Open', '前往查看'), 'arrow-right', () => this.open(item), 'lp-primary'));
			}
			actions.append(close);
			this.detail.hidden = false;
			this.detail.replaceChildren(element('small', '', this.names[item.category] + ' · ' + new Date(item.time).toLocaleString()),
				element('h2', '', item.title), element('p', '', item.detail), actions);
			if (mark) {
				close.focus({ preventScroll: true });
				if (!item.read) { await this.inbox.change('read', [id]); }
			}
		} catch {
			if (seq === this.selection) {
				this.hideDetail();
				this.fail(() => void this.show(id));
			}
		}
	}
}
