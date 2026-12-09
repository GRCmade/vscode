/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Disposable } from '../../base/common/lifecycle.js';
import { element, type StudioLabel } from './studioUiElements.js';

export type TransferAction = 'retry' | 'cancel' | 'open' | 'dismiss';
export type ControlTransfer = (id: string, scope: string, action: TransferAction, source?: 'server') => void;

export interface ProjectTransfer {
	id: string;
	scope: string;
	title: string;
	version: string;
	stage: 'downloading' | 'verifying' | 'extracting' | 'preparing' | 'complete' | 'failed' | 'cancelled';
	reason?: string;
	source?: 'server';
	controllable?: boolean;
	received: number;
	total: number;
}

/** Transient transfers never enter the recent-project snapshot. */
export class LaunchpadTransfers extends Disposable {
	readonly element = element('section', 'lp-transfers');
	private scope?: string;
	private readonly rows = new Map<string, { scope: string; node: HTMLElement; status: HTMLElement; bar: HTMLProgressElement; action: HTMLButtonElement; remove: HTMLButtonElement; timer?: ReturnType<typeof setTimeout> }>();

	constructor(private readonly t: StudioLabel, private readonly control?: ControlTransfer) {
		super();
		this.element.setAttribute('aria-label', t('Project imports', '项目导入'));
		this.element.hidden = true;
	}

	setScope(scope: string | undefined): void {
		if (this.scope === scope) { return; }
		this.scope = scope;
		for (const [id, row] of this.rows) {
			if (row.scope !== scope) { this.remove(id); }
		}
		this.element.hidden = !scope || !this.rows.size;
	}

	update(p: ProjectTransfer): void {
		if (!p || !p.scope || (this.scope && p.scope !== this.scope) || typeof p.title !== 'string' || !Number.isSafeInteger(p.total) || p.total < 0 || (!p.total && p.source !== 'server')) { return; }
		let row = this.rows.get(p.id);
		if (!row) {
			if (p.stage !== 'downloading') { return; }
			const node = element('div', 'lp-transfer');
			const title = element('strong', '', `${p.title} · v${p.version}`);
			const status = element('span', 'lp-transfer-state');
			const bar = element('progress');
			bar.setAttribute('aria-label', p.title);
			bar.max = p.total || 1;
			const remove = element('button', 'lp-outline', this.t('Dismiss', '关闭'));
			remove.type = 'button';
			remove.hidden = true;
			remove.onclick = () => { this.control?.(p.id, p.scope, 'dismiss', p.source); this.remove(p.id); };
			const action = element('button', 'lp-outline');
			node.append(title, status, bar, action, remove);
			this.element.append(node);
			row = { scope: p.scope, node, status, bar, action, remove };
			this.rows.set(p.id, row);
		}
		const ended = p.stage === 'failed' || p.stage === 'complete' || p.stage === 'cancelled';
		row.remove.hidden = !ended;
		row.action.hidden = !p.controllable || !this.control;
		const action: TransferAction = !ended ? 'cancel' : p.stage === 'complete' ? 'open' : 'retry';
		row.action.textContent = action === 'cancel' ? this.t('Cancel', '取消') : action === 'open' ? this.t('Open project', '打开项目') : this.t('Retry', '重试');
		row.action.onclick = () => this.control?.(p.id, p.scope, action, p.source);
		if (p.stage === 'complete') row.bar.value = row.bar.max;
		else if (p.total && p.stage === 'downloading') row.bar.value = Math.max(0, Math.min(p.received, p.total));
		else row.bar.removeAttribute('value');
		row.bar.hidden = ended && p.stage !== 'complete';
		switch (p.stage) {
			case 'downloading': row.status.textContent = p.total ? `${this.t('Downloading', '下载中')} ${Math.floor(100 * row.bar.value / p.total)}%` : this.t('Downloading', '下载中'); break;
			case 'verifying': row.status.textContent = this.t('Verifying package', '正在校验安装包'); break;
			case 'extracting': row.status.textContent = this.t('Extracting project', '正在解包'); break;
			case 'preparing': row.status.textContent = this.t('Preparing project runtime', '正在准备运行环境'); break;
			case 'cancelled': row.status.textContent = this.t('Import cancelled', '已取消导入'); break;
			case 'failed': row.status.textContent = [this.t('Import failed', '导入失败'), p.reason].filter(Boolean).join(' · '); break;
			case 'complete':
				row.status.textContent = this.t('Ready to open', '项目已就绪');
				if (row.action.hidden) row.timer ??= setTimeout(() => this.remove(p.id), 3000);
				break;
		}
		row.bar.setAttribute('aria-valuetext', row.status.textContent ?? '');
		this.element.hidden = !this.scope;
	}

	private remove(id: string): void {
		const row = this.rows.get(id);
		if (!row) { return; }
		clearTimeout(row.timer);
		row.node.remove();
		this.rows.delete(id);
		this.element.hidden = !this.rows.size || !this.scope;
	}

	override dispose(): void {
		for (const id of this.rows.keys()) { this.remove(id); }
		super.dispose();
	}
}
