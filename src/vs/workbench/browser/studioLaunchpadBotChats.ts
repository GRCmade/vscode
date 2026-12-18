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
import { LaunchpadLibrary } from './studioLaunchpadLibrary.js';
import { compareLibraryRows, displayVersion, libraryGroups, libraryVariants, type LibraryGroup, type LibraryVariant } from './studioLaunchpadVariants.js';
import { projectPurpose } from './studioProjectDetailsView.js';
import { button, element, icon, LaunchpadLabel, LaunchpadPicker } from './studioLaunchpadPicker.js';
import type { LaunchpadState } from './studioLaunchpadView.js';

interface Chat {
	id: string; title: string; im: boolean; updatedAt: number; pinnedAt: number;
	status?: 'running' | 'waiting' | 'background' | 'failed'; executingUri?: string;
}
interface Group { key: string; uris: string[]; projectId: string; entryId: string; sessions: Chat[]; unavailable?: boolean }
interface Catalogue { groups: Group[]; blocked: { uri: string; entryId?: string }[] }
interface Selection { key: string; uri: string; id?: string }
interface BotCopy extends LaunchpadProject { group: Group; hostUri: string }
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
	private readonly tree = element('div', 'lp-chat-tree lp-index lp-scroll');
	private readonly surface = element('div', 'lp-chat-surface');
	private readonly placeholder = element('div', 'lp-chat-placeholder');
	private readonly frame = this._register(new MutableDisposable<BotChatFrame>());
	private readonly reload = this._register(new RunOnceScheduler(() => void this.refresh(), 150));
	private readonly expansion = new Map<string, boolean>();
	private readonly filteredExpansion = new Map<string, boolean>();
	private readonly limits = new Map<string, number>();
	private linked = new Set<string>();
	private readonly projects = new Map<string, LaunchpadProject>();
	private readonly filterButton: HTMLButtonElement;
	readonly toggleList: HTMLButtonElement;
	private readonly workspace: HTMLButtonElement;
	private readonly newChat: HTMLButtonElement;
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
		const tools = element('div', 'lp-chat-actions');
		this.newChat = this.tool(t('New conversation', '新建对话'), 'add', () => this.create());
		this.newChat.classList.add('lp-chat-new');
		this.workspace = this.tool(t('Open workspace', '打开工作区'), 'open-in-window', () => {
			const target = this.selected;
			const project = target && this.projects.get(target.uri);
			const group = this.groups.find(g => g.key === target?.key);
			if (target && project && group?.uris.includes(target.uri)) { this.actions.workspace(project, group.entryId, target.id); }
		});
		this.workspace.classList.add('lp-chat-workspace');
		this.newChat.hidden = this.workspace.hidden = true;
		tools.append(element('h2', '', t('Bots', 'Bot')), this.newChat, this.workspace);
		this.draft.maxLength = 100000; this.draft.placeholder = t('Write a message', '输入消息'); this.draft.ariaLabel = this.draft.placeholder;
		const search = element('div', 'lp-search-field');
		this.search.type = 'search'; this.search.placeholder = t('Search Bots or conversations', '搜索 Bot 或对话');
		this.search.setAttribute('aria-label', this.search.placeholder);
		this.search.addEventListener('input', () => { this.filteredExpansion.clear(); this.render(); });
		this.filterButton = this.tool(t('Filter conversations', '筛选对话'), 'filter', () => {
			const options = [['all', t('All', '全部')], ['running', t('Running', '正在运行')], ['waiting', t('Waiting for input', '待处理')]] as const;
			this.picker.choices(this.filterButton.title, options.map(([value, label]) => ({ label, glyph: value === this.filter ? 'check' : '', run: () => {
				this.filter = value; this.filteredExpansion.clear(); this.filterButton.setAttribute('aria-pressed', String(value !== 'all')); this.render();
			} })), this.filterButton);
		});
		search.append(this.search, this.filterButton);
		this.rail.append(tools, search, this.tree);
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
		this.rail.id = 'lp-chat-rail'; this.toggleList.setAttribute('aria-controls', this.rail.id);
		const body = element('div', 'lp-chat-body');
		body.append(this.surface, this.placeholder);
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
			this.groups = []; this.blocked = []; this.loaded = false; this.projects.clear(); this.linked.clear(); this.limits.clear();
			this.expansion.clear(); this.filteredExpansion.clear(); this.search.value = this.draft.value = ''; this.filter = 'all'; this.filterButton.removeAttribute('aria-pressed');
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
		this.linked = new Set(state.libraryCategory?.projectUris);
		const key = JSON.stringify([[...this.projects], [...this.linked]]);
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
			this.groups = result.groups.map(group => ({ ...group, sessions: group.sessions ?? this.groups.find(g => g.key === group.key)?.sessions ?? [] }));
			this.loaded = true;
			if (this.selected && !this.groups.some(g => g.key === this.selected?.key && g.uris.includes(this.selected.uri))) {
				this.navigation++; this.frame.clear(); this.selected = undefined;
			}
			this.render();
			if (!this.selected && (!this.placeholder.contains(this.draft) || !this.groups.length || this.draft.disabled)) { this.empty(); }
			const target = this.pending;
			if (target) {
				this.pending = undefined;
				const group = this.groups.find(g => g.uris.includes(target.uri) && (!target.entryId || g.entryId === target.entryId));
				if (group && !group.unavailable) {
					const latest = group.sessions.filter(chat => !chat.executingUri || chat.executingUri === target.uri)
						.reduce<Chat | undefined>((last, chat) => !last || chat.updatedAt > last.updatedAt ? chat : last, undefined);
					if (latest) { void this.open(group, target.uri, latest); } else { void this.selectBot(group, target.uri); }
				} else { this.notifications.warn(this.t('Check the Bot, its dependencies and folder trust.', '请检查 Bot、运行依赖和目录信任状态。')); }
			}
		} finally {
			this.reading = false;
			if (this.dirty && !this._store.isDisposed) { this.dirty = false; this.reload.schedule(); }
		}
	}

	private name(group: Group, uri: string): string {
		const p = this.projects.get(uri);
		const entry = p?.entries?.find(e => e.entryId === group.entryId);
		if (!p) { return group.entryId; }
		if (p.managed || !entry || (p.entries?.length ?? 0) <= 1 || !entry.name.trim()) { return p.name; }
		return entry.name.trim() === p.name.trim() ? p.name : `${p.name} · ${entry.name}`;
	}

	private create(): void {
		const target = this.selected;
		const group = this.groups.find(g => g.key === target?.key);
		if (target && group) { void this.open(group, target.uri); return; }
		if (this.loaded && !this.groups.length) { this.library(); return; }
		this.setCollapsed(false); this.search.focus();
	}

	private empty(): void {
		const t = this.t;
		this.placeholder.hidden = false;
		const empty = this.loaded && !this.groups.length;
		const start = button(empty ? t('Open library', '打开仓库') : this.selected ? t('New conversation', '新建对话') : t('Choose a Bot', '选择 Bot'),
			empty ? 'folder' : this.selected ? 'add' : studioBotIcon, () => this.create(), 'lp-chat-choose');
		start.disabled = !this.loaded;
		const composer = element('div', 'lp-chat-composer');
		this.draft.disabled = !this.loaded;
		if (!empty) { composer.append(this.draft); }
		composer.append(start);
		this.placeholder.replaceChildren(element('h2', '', empty ? t('No available Bots', '暂无可用的 Bot') : t('New conversation', '新建对话')), empty ? start : composer);
	}

	/** Each leaf is a concrete runtime target, even if several leaves share the same history. */
	private copies(): BotCopy[] {
		const copies: BotCopy[] = [];
		const order = new Map([...this.projects.keys()].map((uri, index) => [uri, index]));
		for (const group of this.groups) {
			const uris = group.uris.filter(uri => order.has(uri)).sort((a, b) => order.get(a)! - order.get(b)!);
			if (!uris.length) { continue; }
			const name = this.name(group, uris[0]);
			for (const hostUri of uris) {
				const project = this.projects.get(hostUri)!;
				const entry = project.entries?.find(e => e.entryId === group.entryId);
				const duplicate = entry && project.entries?.some(e => e.type === 'bot' && e.entryId !== entry.entryId && e.name === entry.name);
				copies.push({ ...project, group, hostUri, name: duplicate ? `${name} · ${group.entryId}` : name,
					avatarUrl: entry?.avatarUrl ?? project.avatarUrl, projectType: 'bot', entries: entry ? [entry] : undefined, entryTypes: ['bot'] });
			}
		}
		return copies.sort((a, b) => order.get(a.hostUri)! - order.get(b.hostUri)!);
	}

	private isSelected(copy: BotCopy): boolean {
		return this.selected?.key === copy.group.key && this.selected.uri === copy.hostUri;
	}

	private status(row: HTMLButtonElement, copies: BotCopy[]): void {
		const statuses = element('span', 'lp-index-status');
		const dot = (state: string, label: string) => {
			const mark = element('span', `lp-index-dot lp-index-dot-${state}`); mark.title = label; statuses.append(mark);
		};
		const live = copies.flatMap(p => p.group.sessions.filter(s => active(s) && (!s.executingUri || s.executingUri === p.hostUri)));
		if (live.some(s => s.status === 'waiting')) { dot('waiting', this.t('Waiting for input', '待处理')); }
		if (live.some(s => s.status !== 'waiting')) { dot('running', this.t('Task running', '任务正在运行')); }
		else if (copies.some(p => p.windowId !== undefined)) { dot('open', this.t('Open', '已打开')); }
		if (copies.some(p => this.linked.has(p.uri))) { dot('linked', this.t('Bot linked to chat', 'Bot 已加入对话')); }
		if (statuses.childElementCount) {
			row.setAttribute('aria-description', Array.from(statuses.children, e => e.getAttribute('title')).join(' · ')); row.append(statuses);
		}
	}

	private indexLine(copy: BotCopy, layout: 'root' | 'child' | 'shortcut', chats: Chat[], variant?: LibraryVariant, parent?: LaunchpadProject, location?: string): HTMLElement {
		const line = element('div', 'lp-index-line');
		const row = LaunchpadLibrary.indexRow(copy, this.t, layout, () => void this.selectBot(copy.group, copy.hostUri), parent, variant, location);
		row.dataset.chatFocus = JSON.stringify([layout, copy.group.key, copy.hostUri]);
		row.dataset.uri = copy.hostUri; row.dataset.entry = copy.group.entryId;
		const selected = this.isSelected(copy);
		if (selected) { row.setAttribute('aria-current', 'page'); }
		this.status(row, [copy]); line.append(row);
		if (selected && layout !== 'shortcut') {
			const history = element('div', 'lp-chat-history'); history.setAttribute('role', 'group'); history.ariaLabel = this.t('Conversations', '对话');
			const limit = this.limits.get(copy.group.key) ?? 10;
			if (copy.group.unavailable) { history.append(button(this.t('Retry', '重试'), 'refresh', () => void this.refresh())); }
			else if (!chats.length) { history.append(element('small', 'lp-chat-none', copy.group.sessions.length ? this.t('No results', '没有匹配的结果') : this.t('No conversations yet', '暂无对话'))); }
			for (const chat of chats.slice(0, limit)) { history.append(this.row(copy, chat)); }
			if (chats.length > limit) {
				history.append(button(this.t('Show more', '显示更多'), 'chevron-down', () => { this.limits.set(copy.group.key, limit + 20); this.render(); }, 'lp-chat-more'));
			}
			line.append(history);
		}
		return line;
	}

	private branch(group: LibraryGroup<BotCopy>, members: BotCopy[], matches: Map<BotCopy, Chat[]>, expansion: Map<string, boolean>, filtered: boolean): HTMLElement {
		const first = group.roots[0];
		const variants = libraryVariants(group.projects, this.t);
		const key = `copies:${group.title}`;
		const branch = element('div', 'lp-index-branch'), header = element('div', 'lp-index-header');
		const children = element('div', 'lp-index-children');
		const title = button('', '', () => toggle.click(), 'lp-variants-toggle');
		title.append(projectMark(first), element('span', 'lp-project-name lp-ellipsis', group.title), element('small', 'lp-purpose lp-ellipsis', projectPurpose(first, this.t)));
		title.title = group.title; title.ariaLabel = group.title; title.dataset.chatFocus = key;
		const selected = members.some(p => this.isSelected(p));
		const toggle = button('', '', () => { const expanded = !!children.hidden; expansion.set(key, expanded); update(expanded); }, 'lp-index-toggle');
		const update = (expanded: boolean) => {
			children.hidden = !expanded;
			toggle.replaceChildren(icon(expanded ? 'chevron-down' : 'chevron-right'));
			toggle.title = `${expanded ? this.t('Collapse', '收起') : this.t('Expand', '展开')}: ${group.title}`;
			toggle.ariaLabel = toggle.title;
			for (const b of [title, toggle]) { b.setAttribute('aria-expanded', String(expanded)); }
			if (!expanded && selected) { title.setAttribute('aria-current', 'page'); } else { title.removeAttribute('aria-current'); }
			title.querySelector('.lp-index-status')?.remove(); title.removeAttribute('aria-description');
			if (!expanded) { this.status(title, members); }
		};
		update(expansion.get(key) ?? (filtered || selected));
		const identity = (p: BotCopy) => p.managed ? p.name : `${edition(p, this.t)}:${displayVersion(p.version) ?? ''}`;
		for (const copy of members.sort(compareLibraryRows)) {
			const variant = variants.get(copy.uri);
			const ambiguous = group.projects.some(other => other !== copy && identity(copy) === identity(other));
			const parent = copy.managed ? group.roots.find(p => p.uri === copy.parentUri) : undefined;
			children.append(this.indexLine(copy, 'child', matches.get(copy)!, variant, parent, ambiguous ? variant?.location ?? copy.path : undefined));
		}
		header.append(toggle, title); branch.append(header, children); return branch;
	}

	private render(): void {
		const t = this.t;
		const query = this.search.value.trim().toLocaleLowerCase();
		const filtered = !!query || this.filter !== 'all';
		const previous = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.chatFocus : undefined;
		const nodes = document.createDocumentFragment();
		const expansion = filtered ? this.filteredExpansion : this.expansion;
		const copies = this.copies();
		const selection = copies.find(p => this.isSelected(p));
		this.workspace.hidden = this.newChat.hidden = !selection;
		this.newChat.disabled = !selection || !!selection.group.unavailable;
		const matches = new Map<BotCopy, Chat[]>();
		for (const copy of copies) {
			const match = [copy.name, copy.path, copy.group.entryId, edition(copy, t), displayVersion(copy.version)].join(' ').toLocaleLowerCase().includes(query);
			const rows = copy.group.sessions.filter(chat => {
				if (!match && !chat.title.toLocaleLowerCase().includes(query)) { return false; }
				if (this.filter === 'all') { return true; }
				if (chat.executingUri && chat.executingUri !== copy.hostUri) { return false; }
				return this.filter === 'waiting' ? chat.status === 'waiting' : active(chat) && chat.status !== 'waiting';
			});
			if (rows.length || match && this.filter === 'all') { matches.set(copy, rows); }
		}
		const section = (key: string, title: string, entries: HTMLElement[]) => {
			if (entries.length) { nodes.append(LaunchpadLibrary.section(key, title, entries, expansion, filtered, 'lp-chat-')); }
		};
		const mine = copies.filter(p => !p.builtin);
		if (!filtered) {
			const pinned = mine.filter(p => p.pinnedAt).sort((a, b) => b.pinnedAt! - a.pinnedAt!);
			const variants = libraryVariants(mine, t);
			section('pinned', t('Pinned', '已固定'), pinned.map(p => this.indexLine(p, 'shortcut', [], variants.get(p.uri), undefined, variants.get(p.uri)?.location)));
		}
		const entries: HTMLElement[] = [];
		for (const group of libraryGroups(mine)) {
			const members = group.projects.filter(copy => matches.has(copy));
			if (!members.length) { continue; }
			entries.push(group.projects.length === 1 ? this.indexLine(members[0], 'root', matches.get(members[0])!) : this.branch(group, members, matches, expansion, filtered));
		}
		for (const item of this.blocked) {
			const p = this.projects.get(item.uri);
			if (p && this.filter === 'all' && p.name.toLocaleLowerCase().includes(query)) {
				const check = button(p.name, 'lock', () => this.actions.workspace(p, item.entryId), 'lp-chat-blocked');
				check.title = t('Open workspace to check folder trust and Bot availability', '打开工作区检查目录信任和 Bot 可用性'); entries.push(check);
			}
		}
		section('projects', t('My projects', '我的项目'), entries);
		section('builtin', t('Built-in projects', '内置项目'), copies.filter(p => p.builtin && matches.has(p)).map(p => this.indexLine(p, 'root', matches.get(p)!)));
		if (!nodes.childElementCount) { nodes.append(element('p', '', !this.loaded ? t('Loading…', '正在加载…') : filtered ? t('No results', '没有匹配的结果') : t('No Bots in your library', '仓库中暂无 Bot'))); }
		this.tree.replaceChildren(nodes);
		if (previous) { this.tree.querySelector<HTMLElement>(`[data-chat-focus="${CSS.escape(previous)}"]`)?.focus({ preventScroll: true }); }
	}

	private row(copy: BotCopy, chat: Chat): HTMLElement {
		const group = copy.group;
		const t = this.t;
		const row = element('div', 'lp-chat-row');
		const selected = this.selected?.key === group.key && this.selected.id === chat.id;
		const title = chat.title || t('New conversation', '新建对话');
		const open = button('', '', () => void this.open(group, copy.hostUri, chat), 'lp-chat-link');
		open.dataset.chatFocus = `${group.key}:${chat.id}`;
		open.setAttribute('aria-current', String(selected)); open.title = title;
		const text = element('span', 'lp-chat-text');
		if (chat.pinnedAt) { open.append(icon('pinned')); }
		text.append(element('span', '', title)); open.append(text);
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
		if (!chat.im) {
			const more = this.tool(t('Conversation actions', '对话操作'), 'ellipsis', () => {
				const options = [['pin', chat.pinnedAt ? t('Unpin', '取消固定') : t('Pin', '固定'), 'pin'], ['rename', t('Rename', '重命名'), 'edit'], ['delete', t('Delete…', '删除…'), 'trash']];
				this.picker.choices(title, options.map(([action, label, glyph]) => ({ label, glyph, run: () => void this.open(group, copy.hostUri, chat, action) })), more);
			});
			row.append(more);
		}
		return row;
	}

	private revealSelection(): void {
		this.render();
		const row = this.tree.querySelector<HTMLElement>('.lp-chat-history')?.previousElementSibling;
		if (!row) { return; }
		for (const list of [row.closest('.lp-index-list'), row.closest('.lp-index-children')]) {
			if (list?.hasAttribute('hidden')) { list.previousElementSibling?.querySelector('button')?.click(); }
		}
		row.scrollIntoView({ block: 'nearest' });
	}

	private async canLeave(group: Group, uri: string): Promise<boolean> {
		if (!this.visible) { return false; }
		const revision = ++this.navigation;
		if (this.frame.value) {
			const saved = await this.frame.value.flush();
			if (revision !== this.navigation || this._store.isDisposed) { return false; }
			if (!saved) { this.notifications.warn(this.t('The draft is not saved yet. Try again.', '草稿尚未保存，请稍后重试。')); return false; }
		}
		return this.visible && this.projects.has(uri) && this.groups.some(g => g.key === group.key && g.uris.includes(uri));
	}

	private async selectBot(group: Group, uri: string): Promise<void> {
		this.pending = undefined;
		if (this.selected?.key === group.key && this.selected.uri === uri) { this.revealSelection(); return; }
		if (!await this.canLeave(group, uri)) { return; }
		this.frame.clear();
		this.selected = { key: group.key, uri };
		this.revealSelection(); this.empty();
	}

	private async open(group: Group, requested: string, chat?: Chat, action?: string): Promise<void> {
		const uri = chat?.executingUri ?? requested;
		if (group.unavailable || !await this.canLeave(group, uri)) { return; }
		const t = this.t;
		const previous = this.frame.value;
		if (chat) { this.limits.set(group.key, Math.max(this.limits.get(group.key) ?? 10, group.sessions.indexOf(chat) + 1)); }
		if (this.element.clientWidth <= 700) { this.setCollapsed(true); }
		if (previous?.connected && this.selected?.key === group.key && this.selected.uri === uri) {
			if (action || !chat || chat.id !== this.selected.id) { previous.post(action ?? (chat ? 'open' : 'new'), chat?.id); }
			this.render(); return;
		}
		this.frame.clear();
		const draft = !chat ? this.draft.value : '';
		const target: Selection = this.selected = { key: group.key, uri, id: chat?.id };
		this.revealSelection();
		this.placeholder.hidden = false;
		this.placeholder.replaceChildren(element('span', '', t('Opening conversation…', '正在打开对话…')));
		this.frame.value = new BotChatFrame(this.actions, this.surface, this.name(group, uri), {
			owner: this.owner, uri, projectId: group.projectId, entryId: group.entryId, conversationId: chat?.id, create: !chat,
		}, id => {
			if (this.selected !== target) { return; }
			const changed = target.id !== id || !this.placeholder.hidden;
			if (!target.id && draft) { this.frame.value?.post('draft', id, undefined, draft); this.draft.value = ''; }
			target.id = id; this.placeholder.hidden = true;
			if (action && chat?.id === id) { this.frame.value?.post(action, id); action = undefined; }
			if (changed) { this.render(); }
			this.reload.schedule();
		}, reason => {
			if (this.selected !== target) { return; }
			this.frame.clear(); this.placeholder.hidden = false;
			const message = reason === 'upgrade' ? t('Update this project’s CLI to chat in the launchpad.', '请更新项目的 CLI 以在启动台中对话。')
				: t('Cannot open this conversation. Check the Bot, folder trust and runtime.', '无法打开对话，请检查 Bot、目录信任和运行依赖。');
			this.placeholder.replaceChildren(element('p', '', message), button(t('Retry', '重试'), 'refresh', () => void this.open(group, uri, chat)));
		});
	}
}
