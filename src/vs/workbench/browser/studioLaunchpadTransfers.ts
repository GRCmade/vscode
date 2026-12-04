/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Disposable } from '../../base/common/lifecycle.js';
import { element, type StudioLabel } from './studioUiElements.js';

export interface ProjectTransfer {
	id: string;
	scope: string;
	title: string;
	version: string;
	stage: 'downloading' | 'verifying' | 'extracting' | 'complete' | 'failed';
	received: number;
	total: number;
}

/** Transient transfers never enter the recent-project snapshot. */
export class LaunchpadTransfers extends Disposable {
	readonly element = element('section', 'lp-transfers');
	private scope?: string;
	private readonly rows = new Map<string, { scope: string; node: HTMLElement; status: HTMLElement; bar: HTMLProgressElement; remove: HTMLButtonElement; timer?: ReturnType<typeof setTimeout> }>();

	constructor(private readonly t: StudioLabel) {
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
		if (!p || !p.scope || (this.scope && p.scope !== this.scope) || typeof p.title !== 'string' || !Number.isSafeInteger(p.total) || p.total <= 0) { return; }
		let row = this.rows.get(p.id);
		if (!row) {
			if (p.stage !== 'downloading') { return; }
			const node = element('div', 'lp-transfer');
			const title = element('strong', '', `${p.title} · v${p.version}`);
			const status = element('span', 'lp-transfer-state');
			const bar = element('progress');
			bar.setAttribute('aria-label', p.title);
			bar.max = p.total;
			const remove = element('button', 'lp-outline', this.t('Dismiss', '关闭'));
			remove.type = 'button';
			remove.hidden = true;
			remove.onclick = () => this.remove(p.id);
			node.append(title, status, bar, remove);
			this.element.append(node);
			row = { scope: p.scope, node, status, bar, remove };
			this.rows.set(p.id, row);
		}
		row.bar.value = Math.max(0, Math.min(p.received, p.total));
		const percent = Math.floor(100 * row.bar.value / p.total);
		switch (p.stage) {
			case 'downloading': row.status.textContent = `${this.t('Downloading', '下载中')} ${percent}%`; break;
			case 'verifying': row.status.textContent = this.t('Verifying package', '正在校验安装包'); break;
			case 'extracting': row.status.textContent = this.t('Extracting project', '正在解包'); break;
			case 'failed': row.status.textContent = this.t('Import failed', '导入失败'); row.remove.hidden = false; break;
			case 'complete':
				row.status.textContent = this.t('Imported', '已导入');
				row.timer ??= setTimeout(() => this.remove(p.id), 3000);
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
