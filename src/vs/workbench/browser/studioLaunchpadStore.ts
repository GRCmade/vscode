/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { RunOnceScheduler } from '../../base/common/async.js';
import { Disposable, MutableDisposable } from '../../base/common/lifecycle.js';
import { storeArtwork, StoreListing, typeLabel } from './studioLaunchpadCards.js';
import { button, element, icon, LaunchpadLabel } from './studioLaunchpadPicker.js';
import { StudioLoading } from './studioLoading.js';
import { LaunchpadStoreDetails } from './studioLaunchpadStoreDetails.js';

export interface CatalogRequest { query: string; type: string; page: number }
export interface CatalogPage { items: StoreListing[]; total: number; pageSize: number }
export interface StoreActions {
	catalog(request: CatalogRequest): Promise<CatalogPage>;
	createExample(id: string): void;
}

export class LaunchpadStore extends Disposable {
	readonly element = element('div', 'lp-builtin-catalog');
	private readonly catalog = element('div', 'lp-store-content lp-scroll');
	private readonly details = this._register(new MutableDisposable<LaunchpadStoreDetails>());
	private origin?: HTMLButtonElement;
	private readonly gallery = element('section', 'lp-store-feature');
	private readonly results = element('div', 'lp-store-grid');
	private readonly loading = new StudioLoading();
	private readonly status = element('div', 'lp-store-status');
	private readonly pager = element('div', 'lp-pager');
	private readonly search = element('input', 'lp-query');
	private readonly categories = element('div', 'lp-filters');
	private readonly heading = element('h1');
	private readonly debounce = this._register(new RunOnceScheduler(() => void this.load(), 220));
	private type = '';
	private page = 1;
	private generation = 0;
	private loaded = false;
	private featured = 0;
	private data?: CatalogPage;

	get detailOpen(): boolean { return !!this.details.value; }

	constructor(private readonly t: LaunchpadLabel, private readonly actions: StoreActions, private readonly navigationChanged: () => void) {
		super();
		this.search.type = 'search'; this.search.placeholder = t('Search agents', '搜索 Agent'); this.search.setAttribute('aria-label', this.search.placeholder);
		this.search.addEventListener('input', () => { ++this.generation; this.page = 1; this.showLoading(); this.debounce.schedule(); });
		for (const [id, label] of [['', t('All items', '全部')], ['bot', 'Bot'], ['workflow', t('Workflows', '工作流')], ['kanban', t('Kanban', '看板')]]) {
			const b = button(label, '', () => { this.type = id; this.page = 1; void this.load(); }, 'lp-filter-btn'); b.dataset.id = id; this.categories.append(b);
		}
		const field = element('label', 'lp-search-field'); field.append(icon('search'), this.search);
		const bar = element('header', 'lp-store-toolbar'); bar.append(this.categories, field);
		this.catalog.append(bar, this.heading, this.gallery, this.status, this.results, this.pager); this.element.append(this.catalog);
	}

	update(visible: boolean): void {
		if (visible && !this.loaded) { void this.load(); }
	}

	private showLoading(): void {
		this.catalog.setAttribute('aria-busy', 'true');
		this.gallery.hidden = this.results.hidden = this.pager.hidden = true;
		if (this.status.firstChild !== this.loading.element) {
			this.status.removeAttribute('role');
			this.status.replaceChildren(this.loading.update(this.t('Store', '商店'), this.t('Loading catalog…', '正在读取目录…'), 'extensions'));
		}
	}

	private async load(): Promise<void> {
		this.debounce.cancel(); const generation = ++this.generation; this.loaded = true;
		const t = this.t;
		this.heading.textContent = t('Built-in catalog', '内置目录');
		for (const b of this.categories.querySelectorAll('button')) { b.setAttribute('aria-pressed', String(b.dataset.id === this.type)); }
		this.showLoading();
		try {
			const data = await this.actions.catalog({ query: this.search.value.trim(), type: this.type, page: this.page });
			if (generation !== this.generation) { return; }
			if (!data || !Array.isArray(data.items) || !(data.pageSize > 0)) { throw new Error(); }
			this.data = data; this.results.hidden = this.pager.hidden = false; this.render();
		} catch {
			if (generation !== this.generation) { return; }
			this.status.setAttribute('role', 'alert');
			this.status.replaceChildren(t('Catalog unavailable.', '暂时无法读取目录。'), button(t('Retry', '重试'), 'refresh', () => void this.load(), 'lp-link'));
		} finally { if (generation === this.generation) { this.catalog.setAttribute('aria-busy', 'false'); } }
	}

	private showDetails(p: StoreListing, origin: HTMLButtonElement): void {
		const view = new LaunchpadStoreDetails(this.t, p, this.actions, () => this.showCatalog(true));
		this.details.value = view; this.origin = origin; this.catalog.hidden = true; this.element.append(view.element); view.title.focus({ preventScroll: true });
		this.navigationChanged();
	}

	showCatalog(restoreFocus: boolean): void {
		if (!this.details.value) { return; }
		this.details.clear(); this.catalog.hidden = false;
		if (restoreFocus && this.origin) {
			const source = this.origin.isConnected ? this.origin : Array.from(this.catalog.querySelectorAll<HTMLButtonElement>('button[data-listing]')).find(b => b.className === this.origin?.className && b.dataset.listing === this.origin?.dataset.listing);
			(source ?? this.search).focus({ preventScroll: true });
		}
		this.origin = undefined;
		this.navigationChanged();
	}

	private cover(p: StoreListing): HTMLElement {
		return storeArtwork(p, p.images?.[0]);
	}

	private renderFeature(): void {
		const t = this.t;
		const offers = this.data?.items ?? [];
		const p = offers[this.featured % (offers.length || 1)];
		this.gallery.hidden = !p || !!this.search.value || !!this.type || this.page !== 1;
		if (!p || this.gallery.hidden) { this.gallery.onclick = null; this.gallery.replaceChildren(); return; }
		const art = this.cover(p), body = element('div', 'lp-feature-info');
		body.append(element('small', 'lp-section-kicker', t('Featured selection', '精选推荐')), element('h2', '', p.name),
			element('span', 'lp-feature-meta', [typeLabel(p.projectType, t), p.version].filter(Boolean).join(' · ')), element('p', '', p.description ?? ''));
		const controls = element('div', 'lp-feature-controls');
		const view = button(t('View details', '查看详情'), 'arrow-right', () => this.showDetails(p, view), 'lp-primary'); view.dataset.listing = p.id; controls.append(view);
		this.gallery.onclick = e => { if (e.target instanceof Element && !e.target.closest('button') && !this.gallery.ownerDocument.getSelection()?.toString()) { view.click(); } };
		if (offers.length > 1) {
			for (const step of [-1, 1]) {
				const b = button('', step < 0 ? 'chevron-left' : 'chevron-right', () => { this.featured = (this.featured + step + offers.length) % offers.length; this.renderFeature(); }, 'lp-tool');
				b.title = step < 0 ? t('Previous item', '上一个') : t('Next item', '下一个'); b.setAttribute('aria-label', b.title); controls.append(b);
			}
		}
		body.append(controls); this.gallery.replaceChildren(art, body);
	}

	private render(): void {
		const t = this.t, data = this.data!; this.renderFeature();
		this.status.setAttribute('role', 'status');
		this.status.textContent = data.items.length ? t(`Catalog · ${data.total}`, `目录 · ${data.total}`) : t('No matching items.', '没有匹配的内容。');
		this.results.replaceChildren(...data.items.map(p => {
			const b = button('', '', () => this.showDetails(p, b), 'lp-library-card'); b.dataset.listing = p.id;
			const caption = element('span', 'lp-caption'); caption.append(element('strong', '', p.name), element('small', '', [typeLabel(p.projectType, t), p.version].filter(Boolean).join(' · ')));
			b.append(this.cover(p), caption); return b;
		}));
		const pages = Math.ceil(data.total / data.pageSize); this.pager.replaceChildren();
		if (pages > 1) {
			const prev = button(t('Previous', '上一页'), 'chevron-left', () => { --this.page; void this.load(); }); prev.disabled = this.page <= 1;
			const next = button(t('Next', '下一页'), 'chevron-right', () => { ++this.page; void this.load(); }); next.disabled = this.page >= pages;
			this.pager.append(prev, `${this.page} / ${pages}`, next);
		}
	}

	override dispose(): void { ++this.generation; super.dispose(); }
}
