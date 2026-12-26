/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { addDisposableListener } from '../../base/browser/dom.js';
import { mainWindow } from '../../base/browser/window.js';
import { RunOnceScheduler } from '../../base/common/async.js';
import { Disposable, toDisposable } from '../../base/common/lifecycle.js';
import type { InboxSearchHit, InboxSearchPage, InboxSearchSection, StudioLaunchpadChat } from './studioLaunchpadChat.js';
import { button, element, icon, type StudioLabel } from './studioUiElements.js';

interface SearchActions {
	avatar(hit: InboxSearchHit, kind: InboxSearchSection): HTMLElement;
	time(value?: number): HTMLElement | undefined;
	choose(kind: InboxSearchSection, keyword: string, hit?: InboxSearchHit, info?: boolean): void;
}

const sections = ['users', 'groups', 'favorites', 'history'] as const;
const initialRows = 3;

function highlight(parent: HTMLElement, text: string, keyword: string): void {
	const query = keyword.toLowerCase(), normalized = text.toLowerCase();
	let offset = 0;
	for (let index = normalized.indexOf(query); index >= 0; index = normalized.indexOf(query, offset)) {
		parent.append(text.slice(offset, index), element('mark', '', text.slice(index, index + keyword.length)));
		offset = index + keyword.length;
	}
	parent.append(text.slice(offset));
}

/** Keep the search field and the underlying chat mounted while each category resolves. */
export class LaunchpadSearch extends Disposable {
	readonly input = element('input', 'lp-query');
	readonly field = element('label', 'lp-search-field');
	readonly popup = element('div', 'lp-search-results lp-scroll');
	private readonly status = element('p', 'lp-search-state');
	private readonly choices = new Map<InboxSearchSection, HTMLButtonElement[]>();
	private readonly delay = this._register(new RunOnceScheduler(() => this.start(), 240));
	private readonly titles: Record<InboxSearchSection, string>;
	private version = 0;
	private composing = false;

	constructor(private readonly t: StudioLabel, private readonly chat: StudioLaunchpadChat, private readonly actions: SearchActions) {
		super();
		this.titles = { users: t('Users', '用户'), groups: t('Groups', '群聊'), favorites: t('Favorites', '收藏'), history: t('Chat history', '聊天记录') };
		this.input.type = 'search';
		this.input.maxLength = 100;
		this.input.placeholder = t('Search', '搜索');
		this.input.ariaLabel = t('Search users, groups, messages and favorites', '搜索用户、群聊、聊天记录和收藏');
		this.input.autocomplete = 'off';
		this.field.append(icon('search'), this.input);
		this.popup.id = 'lp-search-results';
		this.popup.popover = 'manual';
		this.popup.setAttribute('role', 'region');
		this.popup.ariaLabel = t('Search results', '搜索结果');
		this.input.setAttribute('aria-controls', this.popup.id);
		this.input.addEventListener('compositionstart', () => { this.composing = true; this.dismiss(); });
		this.input.addEventListener('compositionend', () => { this.composing = false; this.schedule(); });
		this.input.addEventListener('input', event => { if (!this.composing && !(event as InputEvent).isComposing) { this.schedule(); } });
		this.input.onfocus = () => { if (!this.popup.matches(':popover-open')) { this.schedule(); } };
		this.input.onkeydown = this.popup.onkeydown = e => this.keydown(e);
		const outside = (e: Event) => {
			if (!this.input.value && !this.popup.childElementCount) { return; }
			if (this.popup.contains(e.target as Node) || this.field.contains(e.target as Node)) { return; }
			this.dismiss();
		};
		this._register(addDisposableListener(mainWindow.document, 'pointerdown', outside, true));
		this._register(addDisposableListener(mainWindow.document, 'focusin', outside));
		this._register(addDisposableListener(mainWindow, 'blur', () => this.dismiss()));
		this._register(addDisposableListener(mainWindow, 'resize', () => this.position()));
		const resize = new ResizeObserver(() => this.position());
		resize.observe(this.field);
		this._register(toDisposable(() => resize.disconnect()));
	}

	clear(): void {
		this.input.value = '';
		this.dismiss();
	}

	private dismiss(): void {
		this.delay.cancel();
		++this.version;
		if (this.popup.isConnected && this.popup.childElementCount) { this.popup.hidePopover(); }
		this.choices.clear();
		this.popup.replaceChildren();
	}

	private position(): void {
		if (!this.popup.matches(':popover-open')) { return; }
		const box = this.field.getBoundingClientRect();
		if (!box.width) { this.dismiss(); return; }
		this.popup.style.left = Math.max(6, Math.min(box.left, mainWindow.innerWidth - this.popup.offsetWidth - 6)) + 'px';
		this.popup.style.top = box.bottom + 3 + 'px';
		this.popup.style.maxHeight = Math.max(80, mainWindow.innerHeight - box.bottom - 16) + 'px';
	}

	private schedule(): void {
		this.dismiss();
		if (this.input.value.trim()) { this.delay.schedule(); }
	}

	private keydown(e: KeyboardEvent): void {
		if (e.isComposing || this.composing) { return; }
		if (e.key === 'Escape' && this.input.value) {
			e.preventDefault(); e.stopPropagation(); this.clear(); this.input.focus(); return;
		}
		if (e.key === 'Enter' && e.target === this.input && this.input.value.trim()) {
			e.preventDefault(); this.choose('history'); return;
		}
		if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') { return; }
		const options = sections.flatMap(kind => this.choices.get(kind) ?? []);
		if (!options.length) { return; }
		e.preventDefault();
		const index = options.indexOf(e.target as HTMLButtonElement);
		const next = e.key === 'ArrowDown' ? index + 1 : index === -1 ? options.length - 1 : index - 1;
		(options[next] ?? this.input).focus();
	}

	private choose(kind: InboxSearchSection, hit?: InboxSearchHit, info = false): void {
		const keyword = this.input.value.trim();
		this.clear();
		this.actions.choose(kind, keyword, hit, info);
	}

	private start(): void {
		const keyword = this.input.value.trim(), version = this.version;
		if (!keyword || !this.input.getClientRects().length) { return; }
		this.popup.showPopover();
		this.position();
		this.popup.scrollTop = 0;
		this.status.textContent = this.t('Searching…', '正在搜索…');
		this.status.setAttribute('role', 'status');
		this.popup.append(this.status);
		for (const kind of sections) {
			const section = element('section');
			this.popup.append(section);
			void this.load(section, kind, keyword, version);
		}
	}

	private async load(section: HTMLElement, kind: InboxSearchSection, keyword: string, version: number, previous?: InboxSearchPage): Promise<void> {
		const skip = previous?.next ?? 0;
		const page = await this.chat.search(kind, keyword, skip).catch(() => undefined);
		if (version !== this.version || !section.isConnected) { return; }
		const controls = this.choices.get(kind) ?? [];
		this.choices.set(kind, controls);
		if (!page || page.items.length || page.more) { this.status.remove(); }
		if (!page) {
			if (!section.childElementCount) { section.append(element('h3', '', this.titles[kind])); }
			if (controls.at(-1)?.disabled) { controls.pop()?.remove(); }
			const retry = button(this.t('Search failed. Retry', '搜索失败，重试'), 'refresh', () => {
				retry.disabled = true;
				retry.textContent = this.t('Searching…', '正在搜索…');
				void this.load(section, kind, keyword, version, previous);
			}, 'lp-search-more');
			controls.push(retry);
			section.append(retry);
			return;
		}
		const hits = [...(previous?.items ?? []), ...page.items];
		const more = page.more && page.next > skip;
		const draw = (all: boolean) => {
			controls.length = 0;
			section.replaceChildren();
			if (!hits.length && !more) { return; }
			section.append(element('h3', '', this.titles[kind]));
			for (const hit of all ? hits : hits.slice(0, initialRows)) {
				section.append(this.row(kind, keyword, hit, controls));
			}
			if (all ? more : hits.length > initialRows || more) {
				const label = all ? this.t('Load more', '加载更多') : this.t('View all', '查看全部') + (more ? '' : ' (' + hits.length + ')');
				const expand = button(label, '', () => {
					if (kind === 'history') { this.choose(kind); return; }
					const offset = controls.length - 1;
					if (!all && hits.length > initialRows) {
						draw(true);
						controls[offset]?.focus({ preventScroll: true });
					} else {
						expand.disabled = true;
						expand.textContent = this.t('Searching…', '正在搜索…');
						void this.load(section, kind, keyword, version, { ...page, items: hits });
					}
				}, 'lp-search-more');
				controls.push(expand);
				section.append(expand);
			}
		};
		const focused = section.contains(mainWindow.document.activeElement);
		const offset = Math.max(0, controls.length - 1);
		draw(!!previous);
		if (focused) { controls[Math.min(offset, controls.length - 1)]?.focus({ preventScroll: true }); }
		if (this.choices.size === sections.length && !sections.some(key => this.choices.get(key)?.length)) {
			this.status.textContent = this.t('No results found', '没有找到相关结果');
			this.popup.append(this.status);
		}
	}

	private row(kind: InboxSearchSection, keyword: string, hit: InboxSearchHit, controls: HTMLButtonElement[]): HTMLElement {
		const row = element('div', 'lp-search-row');
		const open = button('', '', () => this.choose(kind, hit), 'lp-search-hit');
		const text = element('span', 'lp-search-text'), title = element('strong');
		highlight(title, hit.name, keyword);
		text.append(title);
		if (hit.detail) {
			const snippet = element('small');
			const index = hit.detail.toLowerCase().indexOf(keyword.toLowerCase());
			highlight(snippet, index > 18 ? '…' + hit.detail.slice(index - 12) : hit.detail, keyword);
			text.append(snippet);
		}
		if (hit.count !== undefined) {
			const count = kind === 'history' ? this.t(hit.count + ' matching messages', '共 ' + hit.count + ' 条相关聊天记录') : this.t(hit.count + ' members', hit.count + ' 位成员');
			text.append(element('small', '', count));
		}
		open.append(this.actions.avatar(hit, kind), text);
		if (hit.badge) { open.append(element('small', 'lp-social-badge', hit.badge)); }
		const time = this.actions.time(hit.time);
		if (time) { open.append(time); }
		controls.push(open);
		row.append(open);
		if (kind === 'users' || kind === 'groups') {
			const info = button('', 'info', () => this.choose(kind, hit, true), 'lp-search-info');
			info.title = info.ariaLabel = this.t('View info', '查看资料') + ' · ' + hit.name;
			controls.push(info);
			row.append(info);
		}
		return row;
	}

	override dispose(): void { this.clear(); super.dispose(); }
}
