/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/studioLaunchpadBotChats.css';
import { RunOnceScheduler } from '../../base/common/async.js';
import { Disposable, MutableDisposable } from '../../base/common/lifecycle.js';
import type { ICommandService } from '../../platform/commands/common/commands.js';
import type { INotificationService } from '../../platform/notification/common/notification.js';
import { studioBotIcon } from '../common/studioProjectIcons.js';
import { BotChatActions, BotChatFrame } from './studioLaunchpadBotChatFrame.js';
import { edition, LaunchpadProject, projectMark } from './studioLaunchpadCards.js';
import { button, element, icon, LaunchpadLabel, LaunchpadPicker } from './studioLaunchpadPicker.js';
import type { LaunchpadState } from './studioLaunchpadView.js';

interface Chat {
	id: string; title: string; im: boolean; updatedAt: number; pinnedAt: number;
	status?: 'running' | 'waiting' | 'background' | 'failed'; executingUri?: string;
}
interface Group { key: string; uris: string[]; projectId: string; entryId: string; sessions: Chat[]; unavailable?: boolean }
interface Catalogue { groups: Group[]; blocked: { uri: string; entryId?: string }[] }
interface Selection { key: string; uri: string; id?: string }
const active = (chat: Chat) => !!chat.status && chat.status !== 'failed';

export function botEntries(project: LaunchpadProject) {
	if (project.remote || project.previewOnly || project.missing) { return []; }
	const entries = project.entries?.filter(entry => entry.type === 'bot' && entry.available !== false);
	return entries?.length ? entries : project.projectType === 'bot' && !project.entries?.length ? [{ entryId: undefined, name: project.name }] : [];
}

export class LaunchpadBotChats extends Disposable {
	readonly element = element('div', 'lp-chats');
	private readonly rail = element('aside', 'lp-chat-rail');
	private readonly search = element('input', 'lp-query');
	private readonly draft = element('textarea');
	private readonly tree = element('div', 'lp-chat-tree lp-scroll');
	private readonly head = element('div', 'lp-chat-head');
	private readonly context = element('div', 'lp-chat-context');
	private readonly surface = element('div', 'lp-chat-surface');
	private readonly placeholder = element('div', 'lp-chat-placeholder');
	private readonly frame = this._register(new MutableDisposable<BotChatFrame>());
	private readonly reload = this._register(new RunOnceScheduler(() => void this.refresh(), 150));
	private readonly expanded = new Set<string>();
	private readonly limits = new Map<string, number>();
	private readonly preferred = new Map<string, string>();
	private readonly projects = new Map<string, LaunchpadProject>();
	private readonly filterButton: HTMLButtonElement;
	private readonly toggleList: HTMLButtonElement;
	private groups: Group[] = [];
	private blocked: Catalogue['blocked'] = [];
	private owner: string | null = null;
	private visible = false;
	private filter: 'all' | 'running' | 'waiting' = 'all';
	private fingerprint = '';
	private version = 0;
	private navigation = 0;
	private reading = false;
	private dirty = false;
	private loaded = false;
	private selected?: Selection;
	private pending?: { uri: string; entryId?: string };
	private lastResult = '';

	constructor(private readonly t: LaunchpadLabel, private readonly commands: ICommandService, private readonly picker: LaunchpadPicker,
		private readonly actions: BotChatActions, private readonly notifications: INotificationService, private readonly library: () => void) {
		super();
		const add = button(t('New conversation', '新建对话'), 'add', () => this.choose(add), 'lp-chat-new');
		this.draft.maxLength = 100000; this.draft.placeholder = t('Write a message', '输入消息'); this.draft.ariaLabel = this.draft.placeholder;
		const search = element('div', 'lp-search-field');
		this.search.type = 'search'; this.search.placeholder = t('Search Bots or conversations', '搜索 Bot 或对话');
		this.search.setAttribute('aria-label', this.search.placeholder);
		this.search.addEventListener('input', () => this.render());
		this.filterButton = this.tool(t('Filter conversations', '筛选对话'), 'filter', () => {
			const options = [['all', t('All', '全部')], ['running', t('Running', '正在运行')], ['waiting', t('Waiting for input', '待处理')]] as const;
			this.picker.choices(this.filterButton.title, options.map(([value, label]) => ({ label, glyph: value === this.filter ? 'check' : '', run: () => {
				this.filter = value; this.filterButton.setAttribute('aria-pressed', String(value !== 'all')); this.render();
			} })), this.filterButton);
		});
		search.append(this.search, this.filterButton);
		this.rail.append(add, search, this.tree);
		const divider = element('div', 'lp-chat-divider');
		divider.tabIndex = 0; divider.role = 'separator'; divider.setAttribute('aria-orientation', 'vertical');
		divider.setAttribute('aria-label', t('Conversation list width', '对话列表宽度'));
		const resize = (width: number) => {
			const value = Math.min(460, Math.max(210, Math.round(width)));
			this.element.style.setProperty('--chat-width', `${value}px`); divider.setAttribute('aria-valuenow', String(value));
		};
		divider.setAttribute('aria-valuemin', '210'); divider.setAttribute('aria-valuemax', '460'); resize(270);
		divider.addEventListener('pointerdown', e => { divider.setPointerCapture(e.pointerId); });
		divider.addEventListener('pointermove', e => { if (divider.hasPointerCapture(e.pointerId)) { resize(e.clientX - this.element.getBoundingClientRect().left); } });
		divider.addEventListener('keydown', e => {
			if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); resize(this.rail.offsetWidth + (e.key === 'ArrowLeft' ? -12 : 12)); }
		});
		this.toggleList = this.tool(t('Toggle conversations', '切换对话列表'), 'layout-sidebar-left', () => this.setCollapsed(!this.rail.hidden));
		this.setCollapsed(false);
		this.head.append(this.toggleList, this.context);
		const body = element('div', 'lp-chat-body');
		body.append(this.head, this.surface, this.placeholder);
		this.element.append(this.rail, divider, body);
		this.empty();
	}

	private tool(label: string, glyph: string, run: () => void) {
		const b = button('', glyph, run, 'lp-tool'); b.title = label; b.setAttribute('aria-label', label); return b;
	}
	private setCollapsed(collapsed: boolean): void {
		this.rail.hidden = collapsed;
		this.element.classList.toggle('lp-chat-collapsed', collapsed);
		this.toggleList.setAttribute('aria-expanded', String(!collapsed));
	}

	update(state: LaunchpadState, visible: boolean): void {
		const owner = state.account?.workspaceOwner ?? null;
		if (owner !== this.owner || state.libraryPreview || state.libraryLoading) {
			this.owner = owner; this.version++; this.navigation++; this.frame.clear(); this.selected = this.pending = undefined;
			this.groups = []; this.blocked = []; this.loaded = false; this.projects.clear(); this.preferred.clear(); this.limits.clear();
			this.expanded.clear(); this.search.value = this.draft.value = ''; this.filter = 'all'; this.filterButton.removeAttribute('aria-pressed');
			this.lastResult = this.fingerprint = ''; this.setCollapsed(false); this.render(); this.empty();
		}
		const before = this.visible;
		this.visible = visible && !state.libraryLoading && !state.libraryPreview;
		if (!this.visible) { this.reload.cancel(); this.navigation++; return; }
		this.projects.clear();
		for (const project of [...state.recent, ...state.builtinProjects ?? [], ...state.windows]) {
			const uri = this.actions.localUri(project);
			if (uri && botEntries(project).length && !this.projects.has(uri)) { this.projects.set(uri, project); }
		}
		const key = JSON.stringify([...this.projects]);
		if (this.fingerprint !== key || !before) {
			this.version++; this.fingerprint = key; this.lastResult = ''; this.reload.schedule(0);
		}
	}

	reveal(project: LaunchpadProject, entryId?: string): void {
		const uri = this.actions.localUri(project);
		if (uri) {
			this.pending = { uri, entryId }; this.search.value = ''; this.filter = 'all'; this.filterButton.removeAttribute('aria-pressed');
			this.reload.schedule(0);
		}
	}

	async refresh(): Promise<void> {
		if (!this.visible || this._store.isDisposed) { return; }
		if (this.reading) { this.dirty = true; return; }
		const version = this.version;
		this.reading = true;
		try {
			const targets = [...this.projects].flatMap(([uri, p]) => botEntries(p).map(entry => ({ uri, projectId: p.projectId, entryId: entry.entryId })));
			const result = targets.length ? await this.commands.executeCommand<Catalogue>('studio.internalListBotChats', this.owner, targets).catch(() => undefined) : { groups: [], blocked: [] };
			if (this._store.isDisposed || version !== this.version || !this.visible) { return; }
			if (!result) {
				if (!this.loaded) { this.tree.replaceChildren(button(this.t('Retry loading conversations', '重新加载对话'), 'refresh', () => void this.refresh())); }
				return;
			}
			const signature = JSON.stringify(result);
			if (!this.pending && signature === this.lastResult) { return; }
			this.lastResult = signature;
			this.blocked = result.blocked;
			this.groups = result.groups.map(group => ({ ...group, sessions: group.sessions ?? this.groups.find(g => g.key === group.key)?.sessions ?? [] }))
				.sort((a, b) => (b.sessions[0]?.updatedAt ?? 0) - (a.sessions[0]?.updatedAt ?? 0) || this.name(a).localeCompare(this.name(b)));
			if (!this.loaded && this.groups[0]) { this.expanded.add(this.groups[0].key); }
			this.loaded = true;
			if (this.selected && !this.groups.some(g => g.key === this.selected?.key && g.uris.includes(this.selected.uri))) {
				this.navigation++; this.frame.clear(); this.selected = undefined;
			}
			this.render();
			if (!this.selected) { if (!this.placeholder.contains(this.draft) || !this.groups.length || this.draft.disabled) { this.empty(); } } else { this.header(); }
			const target = this.pending;
			if (target) {
				this.pending = undefined;
				const group = this.groups.find(g => g.uris.includes(target.uri) && (!target.entryId || g.entryId === target.entryId));
				if (group && !group.unavailable) {
					this.preferred.set(group.key, target.uri);
					const latest = group.sessions.reduce<Chat | undefined>((last, chat) => !last || chat.updatedAt > last.updatedAt ? chat : last, undefined);
					void this.open(group, latest);
				} else { this.notifications.warn(this.t('Check the Bot, its dependencies and folder trust.', '请检查 Bot、运行依赖和目录信任状态。')); }
			}
		} finally {
			this.reading = false;
			if (this.dirty && !this._store.isDisposed) { this.dirty = false; this.reload.schedule(); }
		}
	}

	private source(group: Group, chat?: Chat): string {
		const preferred = this.preferred.get(group.key);
		return chat?.executingUri ?? (preferred && group.uris.includes(preferred) ? preferred : group.uris.reduce((a, b) =>
			(this.projects.get(b)?.lastOpened ?? 0) > (this.projects.get(a)?.lastOpened ?? 0) ? b : a));
	}

	private name(group: Group, uri = this.source(group)): string {
		const p = this.projects.get(uri);
		const entry = p?.entries?.find(e => e.entryId === group.entryId);
		if (!p) { return group.entryId; }
		if (p.managed || !entry || (p.entries?.length ?? 0) <= 1 || !entry.name.trim()) { return p.name; }
		return entry.name.trim() === p.name.trim() ? p.name : `${p.name} · ${entry.name}`;
	}

	private subtitles(): Map<string, string> {
		const names = new Map<string, number>();
		const subtitles = new Map<string, string>();
		for (const group of this.groups) {
			const name = this.name(group); names.set(name, (names.get(name) ?? 0) + 1);
		}
		for (const group of this.groups) {
			const p = this.projects.get(this.source(group));
			if (!p || !p.managed && names.get(this.name(group)) === 1) { continue; }
			const current = p.entries?.find(entry => entry.entryId === group.entryId);
			const sameEntryName = current && p.entries?.some(entry => entry.type === 'bot' && entry.entryId !== group.entryId && entry.name === current.name);
			subtitles.set(group.key, [sameEntryName ? group.entryId : '', p.path ?? p.uri].filter(Boolean).join(' · '));
		}
		return subtitles;
	}

	private choose(origin: HTMLElement): void {
		const groups = this.groups.filter(g => !g.unavailable);
		if (!groups.length) { this.library(); return; }
		if (groups.length === 1) { void this.open(groups[0]); return; }
		const subtitles = this.subtitles();
		this.picker.choices(this.t('Choose a Bot', '选择 Bot'), groups.map(group => ({ label: [this.name(group), subtitles.get(group.key)].filter(Boolean).join(' · '), glyph: studioBotIcon, run: () => void this.open(group) })), origin);
	}

	private empty(): void {
		const t = this.t;
		this.context.replaceChildren(); this.placeholder.hidden = false;
		const empty = this.loaded && !this.groups.length;
		const start = button(empty ? t('Open library', '打开仓库') : t('Choose a Bot', '选择 Bot'), empty ? 'folder' : studioBotIcon, () => this.choose(start), 'lp-chat-choose');
		start.disabled = !this.loaded;
		const composer = element('div', 'lp-chat-composer');
		this.draft.disabled = !this.loaded;
		if (!empty) { composer.append(this.draft); }
		composer.append(start);
		this.placeholder.replaceChildren(element('h2', '', empty ? t('No available Bots', '暂无可用的 Bot') : t('New conversation', '新建对话')), empty ? start : composer);
	}
	private mark(group: Group, uri = this.source(group)): HTMLElement {
		const p = this.projects.get(uri);
		const avatarUrl = p?.entries?.find(e => e.entryId === group.entryId)?.avatarUrl ?? p?.avatarUrl;
		return p ? projectMark({ ...p, projectType: 'bot', avatarUrl }) : icon(studioBotIcon);
	}

	private render(): void {
		const t = this.t;
		const query = this.search.value.trim().toLocaleLowerCase();
		const filtered = !!query || this.filter !== 'all';
		const previous = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.chatFocus : undefined;
		const nodes = document.createDocumentFragment();
		const live = element('div', 'lp-chat-live');
		const subtitles = this.subtitles();
		let count = 0;
		for (const group of this.groups) {
			const p = this.projects.get(this.source(group));
			if (!p) { continue; }
			const name = this.name(group);
			const subtitle = subtitles.get(group.key);
			const match = name.toLocaleLowerCase().includes(query) || subtitle?.toLocaleLowerCase().includes(query);
			const rows = group.sessions.filter(chat => (match || chat.title.toLocaleLowerCase().includes(query)) &&
				(this.filter === 'all' || (this.filter === 'waiting' ? chat.status === 'waiting' : active(chat) && chat.status !== 'waiting')));
			if (!rows.length && (!match || this.filter !== 'all')) { continue; }
			const expanded = filtered || this.expanded.has(group.key);
			const block = element('div', 'lp-chat-group');
			const row = element('div', 'lp-chat-row');
			const toggle = button('', expanded ? 'chevron-down' : 'chevron-right', () => {
				if (!filtered) { if (expanded) { this.expanded.delete(group.key); } else { this.expanded.add(group.key); } this.render(); }
			}, 'lp-chat-toggle');
			toggle.dataset.chatFocus = group.key; toggle.title = [name, subtitle ?? p.path].filter(Boolean).join('\n');
			toggle.setAttribute('aria-expanded', String(expanded));
			const label = element('span', 'lp-chat-text'); label.append(element('strong', '', name));
			if (subtitle) { label.append(element('small', 'lp-chat-path', subtitle)); }
			toggle.append(this.mark(group), label);
			const running = rows.filter(active);
			if (running.length) {
				toggle.append(element('small', running.some(c => c.status === 'waiting') ? 'lp-chat-waiting' : 'lp-chat-running', String(running.length)));
				for (const chat of running) { count++; live.append(this.row(group, chat, true)); }
			}
			const add = this.tool(t('New conversation', '新建对话') + ' · ' + name, 'add', () => void this.open(group));
			add.disabled = !!group.unavailable;
			row.append(toggle, add); block.append(row);
			if (group.unavailable) { block.append(button(t('Retry', '重试'), 'refresh', () => void this.refresh())); }
			if (expanded) {
				const limit = this.limits.get(group.key) ?? 10;
				for (const chat of rows.slice(0, limit)) { block.append(this.row(group, chat)); }
				if (rows.length > limit) {
					block.append(button(t('Show more', '显示更多'), 'chevron-down', () => { this.limits.set(group.key, limit + 20); this.render(); }, 'lp-chat-more'));
				}
			}
			nodes.append(block);
		}
		for (const item of this.blocked) {
			const p = this.projects.get(item.uri);
			if (p && this.filter === 'all' && p.name.toLocaleLowerCase().includes(query)) {
				const check = button(p.name, 'lock', () => this.actions.workspace(p, item.entryId), 'lp-chat-blocked');
				check.title = t('Open workspace to check folder trust and Bot availability', '打开工作区检查目录信任和 Bot 可用性'); nodes.append(check);
			}
		}
		if (count) { nodes.prepend(element('h3', '', `${t('Running', '正在运行')} · ${count}`), live, element('h3', '', t('Bots', 'Bot'))); }
		if (!nodes.childElementCount) { nodes.append(element('p', '', !this.loaded ? t('Loading…', '正在加载…') : filtered ? t('No results', '没有匹配的结果') : t('No Bots in your library', '仓库中暂无 Bot'))); }
		this.tree.replaceChildren(nodes);
		if (previous) { this.tree.querySelector<HTMLElement>(`[data-chat-focus="${CSS.escape(previous)}"]`)?.focus({ preventScroll: true }); }
	}

	private row(group: Group, chat: Chat, live = false): HTMLElement {
		const t = this.t;
		const row = element('div', 'lp-chat-row');
		const selected = this.selected?.key === group.key && this.selected.id === chat.id;
		const title = chat.title || t('New conversation', '新建对话');
		const open = button('', '', () => void this.open(group, chat), 'lp-chat-link');
		open.dataset.chatFocus = `${live}:${group.key}:${chat.id}`;
		open.setAttribute('aria-current', String(selected)); open.title = title;
		const text = element('span', 'lp-chat-text');
		if (live) { open.append(this.mark(group)); text.append(element('strong', '', this.name(group))); }
		else if (chat.pinnedAt) { open.append(icon('pinned')); }
		text.append(element(live ? 'small' : 'span', '', title)); open.append(text);
		if (chat.im) { open.append(element('small', '', t('IM · Read-only', 'IM · 只读'))); }
		if (chat.status) {
			const [glyph, label] = { running: ['loading', t('Running', '正在运行')], waiting: ['question', t('Waiting for input', '待处理')],
				background: ['server-process', t('Background task', '后台任务')], failed: ['error', t('Failed', '失败')] }[chat.status];
			const status = icon(glyph); status.classList.add(`lp-chat-${chat.status}`); status.title = label; open.ariaLabel = `${title} · ${label}`; open.append(status);
		} else if (chat.updatedAt) {
			const minutes = Math.max(0, Math.floor((Date.now() - chat.updatedAt) / 60000));
			const time = minutes < 1 ? t('Now', '刚刚') : minutes < 60 ? minutes + t('m', '分') : minutes < 1440 ? Math.floor(minutes / 60) + t('h', '小时') : Math.floor(minutes / 1440) + t('d', '天');
			open.append(element('time', '', time));
		}
		row.append(open);
		if (!chat.im && !live) {
			const more = this.tool(t('Conversation actions', '对话操作'), 'ellipsis', () => {
				const options = [['pin', chat.pinnedAt ? t('Unpin', '取消固定') : t('Pin', '固定'), 'pin'], ['rename', t('Rename', '重命名'), 'edit'], ['delete', t('Delete…', '删除…'), 'trash']];
				this.picker.choices(title, options.map(([action, label, glyph]) => ({ label, glyph, run: () => void this.open(group, chat, action) })), more);
			});
			row.append(more);
		}
		return row;
	}

	private header(): void {
		const target = this.selected;
		const group = this.groups.find(g => g.key === target?.key);
		const project = target && this.projects.get(target.uri);
		if (!target || !group || !project) { return; }
		const t = this.t;
		const name = element('strong', 'lp-chat-title', this.name(group, target.uri)); name.title = project.path ?? name.textContent ?? '';
		this.context.replaceChildren(this.mark(group, target.uri), name);
		if (group.uris.length > 1) {
			const select = element('select'); select.ariaLabel = t('Project copy', '项目副本');
			for (const uri of group.uris) {
				const copy = this.projects.get(uri);
				if (!copy) { continue; }
				const option = element('option', '', `${edition(copy, t)} ${copy.version ?? ''} · ${copy.path ?? copy.name}`);
				option.value = uri; option.selected = uri === target.uri; select.append(option);
			}
			const chat = group.sessions.find(s => s.id === target.id);
			select.disabled = !chat || active(chat);
			select.addEventListener('change', () => { this.preferred.set(group.key, select.value); void this.open(group, chat); });
			this.context.append(select);
		}
		const workspace = button(t('Open workspace', '打开工作区'), 'open-in-window', () => {
			if (target === this.selected) { this.actions.workspace(project, group.entryId, target.id); }
		}, 'lp-chat-workspace');
		this.context.append(workspace);
	}

	private async open(group: Group, chat?: Chat, action?: string): Promise<void> {
		if (!this.visible || group.unavailable || !this.groups.some(g => g.key === group.key)) { return; }
		const uri = this.source(group, chat);
		const t = this.t;
		const revision = ++this.navigation;
		const previous = this.frame.value;
		if (previous) {
			const saved = await previous.flush();
			if (revision !== this.navigation || this._store.isDisposed) { return; }
			if (!saved) { this.notifications.warn(t('The draft is not saved yet. Try again.', '草稿尚未保存，请稍后重试。')); this.header(); return; }
		}
		if (!this.visible || !this.projects.has(uri) || !this.groups.some(g => g.key === group.key && g.uris.includes(uri))) { return; }
		this.expanded.add(group.key);
		if (chat) { this.limits.set(group.key, Math.max(this.limits.get(group.key) ?? 10, group.sessions.indexOf(chat) + 1)); }
		if (this.element.clientWidth <= 700) { this.setCollapsed(true); }
		if (previous?.connected && this.selected?.key === group.key && this.selected.uri === uri) {
			if (action || !chat || chat.id !== this.selected.id) { previous.post(action ?? (chat ? 'open' : 'new'), chat?.id); }
			this.render(); return;
		}
		this.frame.clear();
		const draft = !chat ? this.draft.value : '';
		const target: Selection = this.selected = { key: group.key, uri, id: chat?.id };
		this.header(); this.render();
		this.placeholder.hidden = false;
		this.placeholder.replaceChildren(element('span', '', t('Opening conversation…', '正在打开对话…')));
		this.frame.value = new BotChatFrame(this.actions, this.surface, this.name(group), {
			owner: this.owner, uri, projectId: group.projectId, entryId: group.entryId, conversationId: chat?.id, create: !chat,
		}, id => {
			if (this.selected !== target) { return; }
			const changed = target.id !== id || !this.placeholder.hidden;
			if (!target.id && draft) { this.frame.value?.post('draft', id, undefined, draft); this.draft.value = ''; }
			target.id = id; this.placeholder.hidden = true;
			if (action && chat?.id === id) { this.frame.value?.post(action, id); action = undefined; }
			if (changed) { this.render(); this.header(); }
			this.reload.schedule();
		}, reason => {
			if (this.selected !== target) { return; }
			this.frame.clear(); this.placeholder.hidden = false;
			const message = reason === 'upgrade' ? t('Update this project’s CLI to chat in the launchpad.', '请更新项目的 CLI 以在启动台中对话。')
				: t('Cannot open this conversation. Check the Bot, folder trust and runtime.', '无法打开对话，请检查 Bot、目录信任和运行依赖。');
			this.placeholder.replaceChildren(element('p', '', message), button(t('Retry', '重试'), 'refresh', () => void this.open(group, chat)));
		});
	}
}
