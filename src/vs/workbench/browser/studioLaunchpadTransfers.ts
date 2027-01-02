/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { RunOnceScheduler } from '../../base/common/async.js';
import { safeIntl } from '../../base/common/date.js';
import { Disposable } from '../../base/common/lifecycle.js';
import { ByteSize } from '../../platform/files/common/files.js';
import type { IStorageService } from '../../platform/storage/common/storage.js';
import { DownloadHistory, downloadHistoryLimit } from './studioDownloadHistory.js';
import { setActionLoading } from './studioLoading.js';
import { button, element, icon, type StudioLabel } from './studioUiElements.js';

export type TransferAction = 'retry' | 'cancel' | 'install' | 'open' | 'dismiss';
export type ControlTransfer = (id: string, scope: string, action: TransferAction, source?: ProjectTransfer['source']) => Promise<unknown> | void;

export interface ProjectTransfer {
	id: string;
	scope: string;
	title: string;
	version: string;
	previousVersion?: string;
	kind?: 'install' | 'update' | 'package';
	stage: 'downloading' | 'verifying' | 'extracting' | 'preparing' | 'ready' | 'confirming' | 'installing' | 'complete' | 'failed' | 'cancelled';
	reason?: string;
	source?: 'server' | 'preview';
	controllable?: boolean;
	received: number;
	total: number;
}

function transferGroup(id: string, label: string, glyph: string, select: () => void) {
	const section = element('section', 'lp-transfer-group');
	section.id = 'lp-downloads-' + id;
	section.ariaLabel = label;
	const tab = button(label, glyph, select, 'lp-transfer-tab');
	tab.setAttribute('aria-controls', section.id);
	const count = element('span', 'lp-transfer-count', '0');
	count.setAttribute('aria-hidden', 'true');
	tab.append(count);
	const list = element('div', 'lp-transfer-list');
	section.append(list);
	section.hidden = true;
	return { section, tab, count, list };
}

function transferRow() {
	const node = element('article', 'lp-transfer');
	const mark = icon('cloud-download');
	const body = element('div', 'lp-transfer-info');
	const title = element('strong');
	const kind = element('span', 'lp-transfer-kind');
	const status = element('span', 'lp-transfer-state');
	const size = element('span', 'lp-transfer-size');
	const time = element('time', 'lp-transfer-time');
	const meta = element('div', 'lp-transfer-meta');
	const bar = element('progress');
	const controls = element('div', 'lp-transfer-controls');
	const primary = element('button', 'lp-outline');
	const secondary = element('button', 'lp-tool');
	primary.type = secondary.type = 'button';
	secondary.append(icon('close'));
	status.setAttribute('role', 'status');
	meta.append(kind, status, size);
	body.append(title, meta, time, bar);
	controls.append(primary, secondary);
	node.append(mark, body, controls);
	return { node, mark, title, kind, status, size, time, bar, primary, secondary };
}

/** Each window owns its live controls. Restored history is display-only. */
export class LaunchpadTransfers extends Disposable {
	readonly element = element('div', 'lp-transfers lp-scroll');
	private readonly empty = element('div', 'lp-downloads-empty');
	private readonly active: ReturnType<typeof transferGroup>;
	private readonly history: ReturnType<typeof transferGroup>;
	private readonly clear: HTMLButtonElement;
	private readonly heading: HTMLElement;
	private readonly search = element('input');
	private readonly filter = element('select');
	private readonly filters = element('div', 'lp-history-filters');
	private readonly noResults = element('div', 'lp-history-no-results');
	private readonly emptyTitle = element('h2');
	private readonly emptyDetail = element('p');
	private readonly filterDelay = this._register(new RunOnceScheduler(() => this.filterHistory(), 150));
	private readonly date;
	private selected?: 'active' | 'history';
	private saved?: DownloadHistory;
	private restored = false;
	private lastCount?: number;
	private scope?: string;
	private readonly rows = new Map<string, { progress: ProjectTransfer; view: ReturnType<typeof transferRow>; endedAt?: number; restored?: boolean }>();

	constructor(private readonly t: StudioLabel, private readonly control?: ControlTransfer, private readonly countChanged?: (count: number) => void,
		openStore?: () => void, private readonly storage?: IStorageService) {
		super();
		this.date = safeIntl.DateTimeFormat(t('en', 'zh-CN'), { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
		this.heading = element('h1', '', t('Downloads', '下载管理'));
		this.heading.tabIndex = -1;
		this.active = transferGroup('active', t('In progress', '进行中'), 'cloud-download', () => this.showActive());
		this.history = transferGroup('history', t('Download history', '历史下载'), 'history', () => {
			this.selected = 'history';
			this.refreshGroups();
		});
		this.history.tab.title = t(`The last ${downloadHistoryLimit} downloads on this device`, `本机最近 ${downloadHistoryLimit} 条下载记录`);
		const tabs = element('div', 'lp-transfer-tabs');
		tabs.setAttribute('role', 'group');
		tabs.ariaLabel = t('Download views', '下载视图');
		tabs.append(this.active.tab, this.history.tab);
		this.search.type = 'search';
		this.search.maxLength = 200;
		this.search.ariaLabel = this.search.placeholder = t('Search by name or version', '搜索名称或版本');
		this.search.oninput = () => { this.clear.disabled = true; this.filterDelay.schedule(); };
		this.search.onkeydown = e => { if (e.key === 'Enter') { this.filterHistory(); } };
		this.filter.ariaLabel = t('Download status', '下载状态');
		for (const [value, label] of [['', t('All statuses', '全部状态')], ['complete', t('Completed', '已完成')],
			['failed', t('Failed', '失败')], ['cancelled', t('Cancelled', '已取消')]]) {
			const option = element('option', '', label);
			option.value = value;
			this.filter.append(option);
		}
		this.filter.onchange = () => this.filterHistory();
		this.clear = button(t('Clear completed', '清除已完成'), 'clear-all', () => {
			const removed = new Set<string>();
			for (const { progress } of this.rows.values()) {
				if (progress.stage === 'complete' && this.dismiss(progress)) { removed.add(progress.id); }
			}
			this.saved?.remove(removed);
			this.refreshGroups();
			this.history.tab.focus();
		}, 'lp-clear-downloads');
		this.filters.append(this.search, this.filter, this.clear);
		this.filters.addEventListener('focusin', () => { this.selected = 'history'; });
		this.history.section.prepend(this.filters);
		this.noResults.append(element('p', '', t('No matching downloads', '没有匹配的下载记录')), button(t('Reset filters', '重置筛选'), '', () => {
			this.resetFilters();
			this.filterHistory();
			this.search.focus();
		}, 'lp-outline'));
		this.noResults.setAttribute('role', 'status');
		this.history.section.append(this.noResults);
		this.empty.append(icon('cloud-download'), this.emptyTitle, this.emptyDetail);
		if (openStore) { this.empty.append(button(t('Browse Store', '浏览商店'), 'extensions', openStore, 'lp-outline')); }
		this.element.append(this.heading, tabs, this.active.section, this.history.section, this.empty);
		this.refreshGroups();
	}

	setScope(scope: string | undefined, visible = true): void {
		if (this.scope !== scope) {
			this.scope = scope;
			this.saved = scope && this.storage ? new DownloadHistory(this.storage, scope) : undefined;
			this.restored = false;
			this.selected = undefined;
			this.resetFilters();
			this.element.scrollTop = 0;
			for (const [id, { progress, view, endedAt }] of this.rows) {
				if (progress.scope !== scope) {
					view.node.remove();
					this.rows.delete(id);
				} else if (endedAt) {
					this.saved?.record(progress, endedAt);
				}
			}
		} else if (!scope || !visible || this.restored) { return; }
		// Do not construct history rows on the launchpad startup path.
		if (visible && scope && !this.restored) {
			this.restored = true;
			for (const { endedAt, ...item } of this.saved?.read() ?? []) {
				const live = this.rows.get(item.id);
				if (!live) { this.render({ ...item, scope, controllable: false }, endedAt); }
				else if (live.endedAt) { this.history.list.append(live.view.node); }
			}
		}
		this.refreshGroups();
	}

	showActive(): void {
		this.selected = this.active.list.childElementCount ? undefined : 'active';
		this.refreshGroups();
	}

	reveal(id?: string): void {
		const row = id && this.rows.get(id);
		this.selected = row && !row.endedAt ? undefined : 'history';
		this.resetFilters();
		this.refreshGroups();
		const node = row && row.progress.scope === this.scope ? row.view.node : this.heading;
		node.tabIndex = -1;
		node.focus({ preventScroll: true });
		node.scrollIntoView({ block: 'nearest' });
	}

	private refreshGroups(): void {
		const active = this.scope ? this.active.list.childElementCount : 0;
		const history = this.scope ? this.history.list.childElementCount : 0;
		const showHistory = this.selected === 'history' || (!this.selected && !active && !!history);
		for (const group of [this.active, this.history]) {
			const selected = (group === this.history) === showHistory;
			group.tab.setAttribute('aria-pressed', String(selected));
			group.section.hidden = !selected || !this.scope || !group.list.childElementCount;
			group.count.textContent = String(group === this.active ? active : history);
		}
		this.empty.hidden = !!(showHistory ? history : active);
		if (!this.empty.hidden) {
			this.emptyTitle.textContent = showHistory ? this.t('No download history yet', '暂无历史下载')
				: history ? this.t('No downloads in progress', '暂无进行中的下载') : this.t('No downloads yet', '暂无下载任务');
			this.emptyDetail.textContent = showHistory ? this.t('Completed, failed and cancelled downloads will appear here.', '已完成、失败和取消的下载会显示在这里。')
				: this.t('Track project downloads, updates and preview extensions here.', '在这里查看项目下载、更新和预览插件的安装进度。');
		}
		this.filterHistory();
		if (active !== this.lastCount) { this.countChanged?.(active); this.lastCount = active; }
	}

	private resetFilters(): void {
		this.filterDelay.cancel();
		this.search.value = this.filter.value = '';
	}

	private filterHistory(): void {
		this.filterDelay.cancel();
		const query = this.search.value.trim().toLowerCase();
		const selected = this.filter.value;
		let matching = 0;
		let completed = false;
		for (const { progress, view, endedAt } of this.rows.values()) {
			if (!endedAt) { continue; }
			view.node.hidden = (!!selected && selected !== progress.stage) || (!!query && !view.title.textContent?.toLowerCase().includes(query));
			if (!view.node.hidden) {
				matching++;
				if (progress.stage === 'complete') { completed = true; }
			}
		}
		this.noResults.hidden = matching > 0;
		this.clear.disabled = false;
		this.clear.hidden = !completed || !!query;
	}

	private dismiss(p: ProjectTransfer): boolean {
		const row = this.rows.get(p.id);
		if (p.scope !== this.scope || row?.progress !== p || row.view.node.parentElement !== this.history.list) { return false; }
		if (!row.restored) { void this.control?.(p.id, p.scope, 'dismiss', p.source); }
		row.view.node.remove();
		this.rows.delete(p.id);
		return true;
	}

	private async run(p: ProjectTransfer, action: TransferAction, target: HTMLButtonElement): Promise<void> {
		if (target.disabled || !p.controllable || p.scope !== this.scope || this.rows.get(p.id)?.progress !== p) { return; }
		target.disabled = true;
		setActionLoading(target, true);
		try {
			await this.control?.(p.id, p.scope, action, p.source);
		} finally {
			if (this.rows.get(p.id)?.progress === p) {
				target.disabled = false;
				setActionLoading(target, false);
			}
		}
	}

	update(p: ProjectTransfer): boolean {
		return this.render(p);
	}

	private render(p: ProjectTransfer, restoredAt?: number): boolean {
		if (!p?.scope || !p.id || (this.scope && p.scope !== this.scope) || typeof p.title !== 'string' || !Number.isSafeInteger(p.total) || p.total < 0 || !Number.isSafeInteger(p.received)) { return false; }
		let row = this.rows.get(p.id);
		if (!row) {
			// A project window can already be verifying or installing when the launchpad connects.
			if (!restoredAt && p.stage !== 'downloading' && p.source !== 'preview') { return false; }
			row = { progress: p, view: transferRow() };
			this.rows.set(p.id, row);
		}
		if (row.progress.scope !== p.scope || row.progress.source !== p.source) { return false; }
		const { node, mark, title, kind, status, size, time, bar, primary, secondary } = row.view;
		const t = this.t;
		const ended = p.stage === 'failed' || p.stage === 'complete' || p.stage === 'cancelled';
		const list = ended ? this.history.list : this.active.list;
		const stageChanged = node.dataset.stage !== p.stage;
		const changed = stageChanged || row.progress.controllable !== p.controllable || !!row.restored !== !!restoredAt;
		const received = Math.max(0, Math.min(p.received, p.total));
		bar.hidden = p.stage !== 'downloading' || !p.total;
		if (!bar.hidden) {
			bar.max = p.total;
			bar.value = received;
			size.textContent = `${ByteSize.formatSize(received)} / ${ByteSize.formatSize(p.total)}`;
		} else {
			bar.removeAttribute('value');
			size.textContent = p.total && (p.stage === 'complete' || p.stage === 'ready') ? ByteSize.formatSize(p.total)
				: ended && p.total && received ? `${ByteSize.formatSize(received)} / ${ByteSize.formatSize(p.total)}` : '';
		}
		const state = this.stageLabel(p, received, !!restoredAt);
		if (status.textContent !== state) { status.textContent = state; }
		bar.setAttribute('aria-valuetext', state);
		// Byte events must not replace controls or invalidate an in-flight action.
		if (!changed) { return true; }

		if (ended) {
			if (restoredAt || stageChanged || !row.endedAt) {
				row.endedAt = restoredAt ?? Date.now();
				if (!restoredAt && this.saved && p.scope === this.scope) {
					row.endedAt = this.saved.record(p, row.endedAt);
				}
			}
			const date = new Date(row.endedAt);
			time.dateTime = date.toISOString();
			time.textContent = this.date.value.format(date);
		} else if (row.endedAt) {
			// Retry moves this task out of history, retaining its original identity.
			this.saved?.remove(new Set([p.id]));
			row.endedAt = undefined;
			node.hidden = false;
			this.selected = undefined;
			this.resetFilters();
		}
		time.hidden = !ended;
		row.restored = !!restoredAt;
		row.progress = p;
		node.dataset.stage = p.stage;
		const previewUpdate = p.source === 'preview' && p.kind === 'update';
		const label = previewUpdate && p.previousVersion ? `${p.title} · v${p.previousVersion} → v${p.version}` : p.version ? `${p.title} · v${p.version}` : p.title;
		title.textContent = node.ariaLabel = bar.ariaLabel = label;
		kind.textContent = previewUpdate ? t('Preview update', '预览插件更新') : p.source === 'preview' ? t('Preview extension', '预览插件')
			: p.source === 'server' ? t('Source download', '源码下载')
			: p.kind === 'update' ? t('Project update', '项目更新')
			: p.kind === 'package' ? t('Package download', '安装包下载') : t('Project download', '项目下载');
		const glyph = p.stage === 'complete' ? 'pass' : p.stage === 'failed' ? 'error' : p.stage === 'cancelled' ? 'circle-slash'
			: p.stage === 'ready' ? 'package' : p.kind === 'update' ? 'sync' : 'cloud-download';
		mark.className = 'codicon codicon-' + glyph;
		const action = p.stage === 'ready' ? 'install' : p.stage === 'complete' ? 'open' : ended ? 'retry' : 'cancel';
		primary.hidden = !p.controllable || !this.control || p.stage === 'confirming' || p.stage === 'installing' || (p.source === 'preview' && p.stage === 'complete');
		primary.disabled = false;
		setActionLoading(primary, false);
		primary.textContent = action === 'cancel' ? t('Cancel', '取消') : action === 'install' ? t('Install', '安装') : action === 'open' ? t('Open project', '打开项目') : t('Retry', '重试');
		primary.classList.toggle('lp-primary', action === 'install');
		primary.onclick = () => void this.run(p, action, primary);
		secondary.hidden = !ended && (action !== 'install' || primary.hidden);
		secondary.disabled = false;
		setActionLoading(secondary, false);
		secondary.title = secondary.ariaLabel = ended ? t('Remove from history', '移除记录') : t('Cancel update', '取消更新');
		secondary.onclick = () => {
			if (!ended) { void this.run(p, 'cancel', secondary); return; }
			if (this.rows.get(p.id)?.progress !== p) { return; }
			const visible = Array.from(this.history.list.children).filter(item => !item.hasAttribute('hidden'));
			const index = visible.indexOf(node);
			const next = visible[index + 1] ?? visible[index - 1];
			if (this.dismiss(p)) { this.saved?.remove(new Set([p.id])); }
			this.refreshGroups();
			const adjacent = Array.from(this.rows.values()).find(other => other.view.node === next);
			(adjacent?.view.secondary ?? this.history.tab).focus();
		};
		if (restoredAt) {
			list.append(node);
		} else if (node.parentElement !== list || ended && stageChanged) {
			const focus = node.ownerDocument.activeElement;
			list.prepend(node);
			if (ended && list.childElementCount > downloadHistoryLimit) {
				const oldest = Array.from(this.rows.values()).find(item => item.view.node === list.lastElementChild);
				if (oldest) { this.dismiss(oldest.progress); }
			}
			this.refreshGroups();
			if (focus === primary || focus === secondary) {
				const target = list.parentElement?.hidden ? this.history.tab : primary.hidden || focus === secondary && !secondary.hidden ? secondary : primary;
				target.focus({ preventScroll: true });
			}
		} else if (ended) {
			// A source transfer can retry just the history write and finish without downloading again.
			this.refreshGroups();
		}
		return true;
	}

	private stageLabel(p: ProjectTransfer, received: number, restored: boolean): string {
		const t = this.t;
		switch (p.stage) {
			case 'downloading': return t('Downloading', '下载中') + (p.total ? ` ${Math.floor(100 * received / p.total)}%` : '');
			case 'verifying': return t('Verifying package', '正在校验安装包');
			case 'extracting': return t('Extracting project', '正在解包');
			case 'ready': return t('Ready to install', '待安装');
			case 'confirming': return t('Waiting for confirmation', '等待确认安装');
			case 'installing': return p.source === 'preview' && p.kind !== 'update' ? t('Installing preview extension', '正在安装预览插件') : t('Installing update', '正在安装更新');
			case 'preparing': return t('Preparing project runtime', '正在准备运行环境');
			case 'cancelled': return t('Cancelled', '已取消');
			case 'failed':
				if (p.source === 'preview') { return p.reason || (p.kind === 'update' ? t('Preview update failed', '预览插件更新失败') : t('Preview installation failed', '预览插件安装失败')); }
				return [p.kind === 'update' ? t('Update failed', '更新失败') : t('Download failed', '下载失败'), p.reason].filter(Boolean).join(' · ');
			case 'complete':
				if (restored && p.kind === 'update') { return t('Updated', '已更新'); }
				if (p.source === 'preview' && p.kind === 'update') { return t('Updated. Reload any windows still using the previous version.', '已更新。仍在使用旧版的窗口需要重新加载。'); }
				if (p.source === 'preview') { return t('Preview installed', '预览插件已安装'); }
				if (restored && p.kind !== 'package') { return t('Download completed', '下载完成'); }
				return p.kind === 'package' ? t('Package saved', '安装包已保存') : p.kind === 'update' ? t('Updated', '已更新') : t('Ready to open', '项目已就绪');
		}
	}

	override dispose(): void {
		this.rows.clear();
		this.element.replaceChildren();
		super.dispose();
	}
}
