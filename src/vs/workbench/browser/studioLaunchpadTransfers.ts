/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Disposable } from '../../base/common/lifecycle.js';
import { ByteSize } from '../../platform/files/common/files.js';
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

function transferGroup(label: string) {
	const section = element('section', 'lp-transfer-group');
	const heading = element('header', 'lp-shelf-head');
	const count = element('small');
	const list = element('div', 'lp-transfer-list');
	heading.append(element('h2', '', label), count);
	section.append(heading, list);
	section.hidden = true;
	return { section, heading, count, list };
}

function transferRow() {
	const node = element('article', 'lp-transfer');
	const mark = icon('cloud-download');
	const body = element('div', 'lp-transfer-info');
	const title = element('strong');
	const kind = element('span', 'lp-transfer-kind');
	const status = element('span', 'lp-transfer-state');
	const size = element('span', 'lp-transfer-size');
	const meta = element('div', 'lp-transfer-meta');
	const bar = element('progress');
	const controls = element('div', 'lp-transfer-controls');
	const primary = element('button', 'lp-outline');
	const secondary = element('button', 'lp-tool');
	primary.type = secondary.type = 'button';
	secondary.append(icon('close'));
	status.setAttribute('role', 'status');
	meta.append(kind, status, size);
	body.append(title, meta, bar);
	controls.append(primary, secondary);
	node.append(mark, body, controls);
	return { node, mark, title, kind, status, size, bar, primary, secondary };
}

/** Each window owns its live controls. Never persist these rows in the project snapshot. */
export class LaunchpadTransfers extends Disposable {
	readonly element = element('div', 'lp-transfers lp-scroll');
	private readonly empty = element('div', 'lp-downloads-empty');
	private readonly active: ReturnType<typeof transferGroup>;
	private readonly history: ReturnType<typeof transferGroup>;
	private readonly clear: HTMLButtonElement;
	private readonly heading: HTMLElement;
	private scope?: string;
	private readonly rows = new Map<string, { progress: ProjectTransfer; view: ReturnType<typeof transferRow> }>();

	constructor(private readonly t: StudioLabel, private readonly control?: ControlTransfer, private readonly countChanged?: (count: number) => void, openStore?: () => void) {
		super();
		this.heading = element('h1', '', t('Downloads', '下载管理'));
		this.heading.tabIndex = -1;
		this.active = transferGroup(t('In progress', '进行中'));
		this.history = transferGroup(t('Download history', '下载记录'));
		this.clear = button(t('Clear completed', '清除已完成'), '', () => {
			for (const { progress } of this.rows.values()) {
				if (progress.stage === 'complete') { this.dismiss(progress); }
			}
			this.refreshGroups();
			this.heading.focus();
		}, 'lp-clear-downloads');
		this.history.heading.append(this.clear);
		this.empty.append(icon('cloud-download'), element('h2', '', t('No downloads yet', '暂无下载任务')),
			element('p', '', t('Track project downloads, updates and preview extensions here.', '在这里查看项目下载、更新和预览插件的安装进度。')));
		if (openStore) { this.empty.append(button(t('Browse Store', '浏览商店'), 'extensions', openStore, 'lp-outline')); }
		this.element.append(this.heading, this.active.section, this.history.section, this.empty);
	}

	setScope(scope: string | undefined): void {
		if (this.scope === scope) { return; }
		this.scope = scope;
		for (const [id, { progress, view }] of this.rows) {
			if (progress.scope !== scope) {
				view.node.remove();
				this.rows.delete(id);
			}
		}
		this.refreshGroups();
	}

	reveal(id?: string): void {
		const row = id && this.rows.get(id);
		const node = row && row.progress.scope === this.scope ? row.view.node : this.heading;
		node.tabIndex = -1;
		node.focus({ preventScroll: true });
		node.scrollIntoView({ block: 'nearest' });
	}

	private refreshGroups(): void {
		for (const group of [this.active, this.history]) {
			group.section.hidden = !this.scope || !group.list.childElementCount;
			group.count.textContent = String(group.list.childElementCount);
		}
		this.empty.hidden = !this.active.section.hidden || !this.history.section.hidden;
		this.clear.hidden = !Array.from(this.rows.values()).some(row => row.progress.stage === 'complete');
		this.countChanged?.(this.active.section.hidden ? 0 : this.active.list.childElementCount);
	}

	private dismiss(p: ProjectTransfer): void {
		const row = this.rows.get(p.id);
		if (p.scope !== this.scope || row?.progress !== p || row.view.node.parentElement !== this.history.list) { return; }
		void this.control?.(p.id, p.scope, 'dismiss', p.source);
		row.view.node.remove();
		this.rows.delete(p.id);
	}

	private async run(p: ProjectTransfer, action: TransferAction, target: HTMLButtonElement): Promise<void> {
		if (target.disabled || p.scope !== this.scope || this.rows.get(p.id)?.progress !== p) { return; }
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
		if (!p?.scope || !p.id || (this.scope && p.scope !== this.scope) || typeof p.title !== 'string' || !Number.isSafeInteger(p.total) || p.total < 0 || !Number.isSafeInteger(p.received)) { return false; }
		let row = this.rows.get(p.id);
		if (!row) {
			// A project window can already be verifying or installing when the launchpad connects.
			if (p.stage !== 'downloading' && p.source !== 'preview') { return false; }
			row = { progress: p, view: transferRow() };
			this.rows.set(p.id, row);
		}
		if (row.progress.scope !== p.scope || row.progress.source !== p.source) { return false; }
		const { node, mark, title, kind, status, size, bar, primary, secondary } = row.view;
		const t = this.t;
		const ended = p.stage === 'failed' || p.stage === 'complete' || p.stage === 'cancelled';
		const list = ended ? this.history.list : this.active.list;
		const changed = node.dataset.stage !== p.stage || row.progress.controllable !== p.controllable;
		const received = Math.max(0, Math.min(p.received, p.total));
		bar.hidden = p.stage !== 'downloading' || !p.total;
		if (!bar.hidden) {
			bar.max = p.total;
			bar.value = received;
			size.textContent = `${ByteSize.formatSize(received)} / ${ByteSize.formatSize(p.total)}`;
		} else {
			bar.removeAttribute('value');
			size.textContent = p.total && (p.stage === 'complete' || p.stage === 'ready') ? ByteSize.formatSize(p.total) : '';
		}
		const state = this.stageLabel(p, received);
		if (status.textContent !== state) { status.textContent = state; }
		bar.setAttribute('aria-valuetext', state);
		// Byte events must not replace controls or invalidate an in-flight action.
		if (!changed) { return true; }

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
			const next = node.nextElementSibling ?? node.previousElementSibling;
			this.dismiss(p);
			this.refreshGroups();
			const adjacent = Array.from(this.rows.values()).find(other => other.view.node === next);
			(adjacent?.view.secondary ?? this.heading).focus();
		};
		if (node.parentElement !== list) {
			const focus = node.ownerDocument.activeElement;
			list.prepend(node);
			this.refreshGroups();
			if (focus === primary || focus === secondary) {
				(primary.hidden || focus === secondary && !secondary.hidden ? secondary : primary).focus({ preventScroll: true });
			}
		} else if (ended) {
			// A source transfer can retry just the history write and finish without downloading again.
			this.refreshGroups();
		}
		return true;
	}

	private stageLabel(p: ProjectTransfer, received: number): string {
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
				if (p.source === 'preview' && p.kind === 'update') { return t('Updated. Reload any windows still using the previous version.', '已更新。仍在使用旧版的窗口需要重新加载。'); }
				if (p.source === 'preview') { return t('Preview installed', '预览插件已安装'); }
				return p.kind === 'package' ? t('Package saved', '安装包已保存') : p.kind === 'update' ? t('Updated', '已更新') : t('Ready to open', '项目已就绪');
		}
	}

	override dispose(): void {
		this.rows.clear();
		this.element.replaceChildren();
		super.dispose();
	}
}
