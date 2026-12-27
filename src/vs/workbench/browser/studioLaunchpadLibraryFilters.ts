/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Separator, toAction } from '../../base/common/actions.js';
import type { IContextMenuService } from '../../platform/contextview/browser/contextView.js';
import { studioProjectIcon } from '../common/studioProjectIcons.js';
import { isPlainFolder, type LaunchpadProject, typeLabel } from './studioLaunchpadCards.js';
import { button, element, icon, type LaunchpadLabel } from './studioLaunchpadPicker.js';
import type { EntryKind } from './studioLaunchpadWorkbenchCatalogue.js';
import { projectEntryTypes } from './studioProjectDetailsView.js';

type ProjectType = 'all' | EntryKind;
type Copy = 'source' | 'installed' | 'instances';
type Status = 'updates' | 'running' | 'product';
type Filter = ProjectType | Copy | Status;

/** The toolbar and the search menu operate on the same selection, including during account changes. */
export class LibraryFilters {
	readonly element = element('div', 'lp-filters lp-library-filters');
	readonly field = element('div', 'lp-search-field');
	private readonly search = element('input', 'lp-query');
	private readonly quick: HTMLButtonElement;
	private readonly clear: HTMLButtonElement;
	private readonly buttons = new Map<Filter, HTMLButtonElement>();
	private readonly refinements = element('div', 'lp-refinements');
	private readonly category: HTMLButtonElement;
	private readonly updates: HTMLButtonElement;
	private readonly count = element('span', 'lp-filter-count');
	private type: ProjectType = 'all';
	private copy?: Copy;
	private readonly statuses = new Set<Status>();

	constructor(private readonly t: LaunchpadLabel, menu: IContextMenuService, revision: () => number, changed: () => void) {
		const group = (name: string, label: string, showLabel = true) => {
			const row = element('div', name);
			row.setAttribute('role', 'group');
			row.setAttribute('aria-label', label);
			if (showLabel) {
				const caption = element('span', 'lp-filter-label', label);
				caption.setAttribute('aria-hidden', 'true');
				row.append(caption);
			}
			return row;
		};
		const types = group('lp-filter-types', t('Project type', '项目类型'), false);
		const copies = group('lp-filter-copies', t('Copy', '副本'));
		const statuses = group('lp-filter-statuses', t('Status', '状态'));
		const add = (row: HTMLElement, id: Filter, label: string, glyph = '') => {
			const control = button(label, glyph, () => { this.select(id); changed(); }, 'lp-filter-btn');
			control.dataset.id = id;
			this.buttons.set(id, control);
			row.append(control);
			return control;
		};
		add(types, 'all', t('All types', '全部类型'));
		for (const type of ['bot', 'workflow', 'kanban'] as const) {
			add(types, type, typeLabel(type, t), studioProjectIcon(type));
		}
		add(types, 'folder', t('Plain folders', '普通文件夹'), 'folder');
		add(copies, 'source', t('Source', '源码')).title = t('Development source', '开发源码');
		add(copies, 'installed', t('Installed', '已安装'));
		add(copies, 'instances', t('Bot instances', 'Bot 分身'));
		this.updates = add(statuses, 'updates', t('Updates', '有更新'));
		this.count.setAttribute('aria-hidden', 'true');
		this.updates.append(this.count);
		this.updates.hidden = true;
		add(statuses, 'running', t('Running', '正在运行'));
		this.category = add(statuses, 'product', '');
		this.category.hidden = true;
		this.clear = button('', 'clear-all', () => {
			this.reset();
			changed();
		}, 'lp-filter-reset');
		this.clear.title = this.clear.ariaLabel = t('Reset filters and search', '重置筛选和搜索');
		this.clear.append(element('span', '', t('Reset', '重置')));
		const primary = element('div', 'lp-filter-primary');
		primary.append(types, this.clear);
		this.refinements.append(copies, statuses);
		this.element.append(primary, this.refinements);

		this.search.type = 'search';
		this.search.placeholder = t('Find a project', '查找项目');
		this.search.setAttribute('aria-label', this.search.placeholder);
		this.search.addEventListener('input', changed);
		this.quick = button('', 'filter', () => {
			const scope = revision();
			const actions = (row: HTMLElement) => [...this.buttons].flatMap(([id, item]) => {
				if (item.parentElement !== row || item.hidden || this.refinements.hidden && row !== types) { return []; }
				const label = item.title || item.textContent!;
				return [toAction({ id: 'studio.library.filter.' + id, label, checked: this.selected(id), enabled: !item.disabled,
					run: () => { if (scope === revision() && !item.hidden) { item.click(); } } })];
			});
			menu.showContextMenu({
				getAnchor: () => this.quick,
				getActions: () => Separator.join(actions(types), actions(copies), actions(statuses), this.active ? [
					toAction({ id: 'studio.library.filter.reset', label: this.clear.title, run: () => { if (scope === revision()) { this.clear.click(); } } })
				] : []),
			});
		}, 'lp-quick-filter');
		this.quick.setAttribute('aria-haspopup', 'menu');
		this.field.append(icon('search'), this.search, this.quick);
		this.render();
	}

	get query(): string { return this.search.value.trim().toLocaleLowerCase(); }
	get instances(): boolean { return this.copy === 'instances'; }
	get active(): boolean { return this.type !== 'all' || !!this.copy || this.statuses.size > 0 || !!this.search.value.trim(); }
	has(status: Status): boolean { return this.statuses.has(status); }
	only(status: Status): boolean { return this.has(status) && this.statuses.size === 1 && this.type === 'all' && !this.copy && !this.query; }

	private selected(id: Filter): boolean {
		return this.type === id || this.copy === id || ((id === 'running' || id === 'updates' || id === 'product') && this.has(id));
	}

	private select(id: Filter): void {
		switch (id) {
			case 'source': case 'installed': case 'instances':
				this.copy = this.copy === id ? undefined : id;
				break;
			case 'updates': case 'running': case 'product':
				if (!this.statuses.delete(id)) { this.statuses.add(id); }
				break;
			default:
				this.type = id;
				// Plain directories have no project copy, task or chat membership of their own.
				if (id === 'folder') { this.copy = undefined; this.statuses.clear(); }
				if (this.instances && id !== 'all' && id !== 'bot') { this.copy = undefined; }
		}
	}

	reset(status?: Status): void {
		this.search.value = '';
		this.type = 'all';
		this.copy = undefined;
		this.statuses.clear();
		if (status) { this.statuses.add(status); }
	}

	leaveUpdates(): boolean { return this.statuses.delete('updates'); }

	setCategory(label: string | undefined, available: boolean): void {
		if (!available) {
			this.statuses.delete('product');
			this.retainFocus(this.category);
		}
		this.category.textContent = label ?? '';
		this.category.hidden = !label;
		this.category.disabled = !available;
	}

	private retainFocus(control: HTMLButtonElement): void {
		if (control.ownerDocument.activeElement === control) { this.buttons.get(this.type)?.focus({ preventScroll: true }); }
	}

	setUpdateCount(count: number): void {
		const hidden = !count && !this.has('updates');
		if (hidden) { this.retainFocus(this.updates); }
		this.updates.hidden = hidden;
		this.count.textContent = count > 99 ? '99+' : String(count);
		this.count.hidden = !count;
		const label = this.t(count === 1 ? 'Updates, 1 project' : `Updates, ${count} projects`, `有更新，${count} 个项目`);
		this.updates.setAttribute('aria-label', label);
		this.updates.title = label;
	}

	render(): void {
		this.refinements.hidden = this.type === 'folder';
		this.buttons.get('instances')!.hidden = this.type !== 'all' && this.type !== 'bot';
		if (!this.active) { this.retainFocus(this.clear); }
		this.clear.hidden = !this.active;
		const labels: string[] = [];
		for (const [id, control] of this.buttons) {
			const pressed = this.selected(id);
			control.setAttribute('aria-pressed', String(pressed));
			if (pressed && id !== 'all') { labels.push(id === 'updates' ? this.t('Updates', '有更新') : control.textContent!); }
		}
		this.quick.title = [this.t('Filter projects', '筛选项目'), ...labels].join(' · ');
		this.quick.setAttribute('aria-label', this.quick.title);
		this.quick.classList.toggle('lp-filter-active', labels.length > 0);
	}

	/** Use the same entry metadata as card captions, including cached and remote multi-entry cards. */
	matches(project: LaunchpadProject): boolean {
		if (this.copy === 'instances' && !project.managed) { return false; }
		if (this.copy === 'source' && project.distribution !== 'source') { return false; }
		if (this.copy === 'installed' && !project.builtin && project.distribution !== 'release' && project.distribution !== 'download') { return false; }
		if (this.type === 'all') { return true; }
		if (this.type === 'folder') { return isPlainFolder(project) && !project.entryTypes?.length; }
		const types = projectEntryTypes(project);
		return types.length ? types.includes(this.type) : (project.managed ? 'bot' : project.projectType) === this.type;
	}
}
