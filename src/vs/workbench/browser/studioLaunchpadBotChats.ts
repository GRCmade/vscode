/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/studioLaunchpadBotChats.css';
import { Separator, toAction } from '../../base/common/actions.js';
import { RunOnceScheduler } from '../../base/common/async.js';
import { Disposable, DisposableMap } from '../../base/common/lifecycle.js';
import { CommandsRegistry, type ICommandService } from '../../platform/commands/common/commands.js';
import type { IContextMenuService } from '../../platform/contextview/browser/contextView.js';
import type { INotificationService } from '../../platform/notification/common/notification.js';
import { StorageScope, StorageTarget } from '../../platform/storage/common/storage.js';
import { BotChatActions, BotChatFrame, entryWorkbenches, type BotChatRequest, type WorkbenchKind } from './studioLaunchpadBotChatFrame.js';
import type { BotChatPreview } from './studioLaunchpadBotChatTools.js';
import { edition, LaunchpadProject, projectMark } from './studioLaunchpadCards.js';
import { LaunchpadLibrary } from './studioLaunchpadLibrary.js';
import { compareLibraryRows, displayVersion, libraryGroups, libraryVariants, type LibraryGroup, type LibraryVariant } from './studioLaunchpadVariants.js';
import { projectPurpose } from './studioProjectDetailsView.js';
import { button, element, icon, LaunchpadLabel, LaunchpadPicker, type LaunchpadSearch } from './studioLaunchpadPicker.js';
import { projectAvatarSource } from './studioProjectDetails.js';
import type { LaunchpadState } from './studioLaunchpadView.js';

interface Chat {
	id: string; title: string; im: boolean; updatedAt: number; pinnedAt: number;
	status?: 'running' | 'waiting' | 'background' | 'failed' | 'success' | 'aborted' | 'timed_out' | 'interrupted'; executingUri?: string;
}
interface Group { key: string; uris: string[]; projectId: string; entryId: string; sessions: Chat[]; unavailable?: boolean }
interface Catalogue { groups: Group[]; blocked: { uri: string; entryId?: string }[] }
interface Selection { key: string; uri: string; id?: string; visit: number; saved?: boolean; pending?: BotChatRequest }
interface BotCopy extends LaunchpadProject { group: Group; hostUri: string }
type ChatAction = 'rename' | 'pin' | 'export' | 'delete';
const active = (chat: Chat) => chat.status === 'running' || chat.status === 'waiting' || chat.status === 'background';
const maxIdleFrames = 3;
const recentChatCount = 5;
// History can be shared across editions. Joining a Bot is specific to one copy and entry.
const membershipKey = (uri: string, project: LaunchpadProject, entryId?: string) => JSON.stringify([uri, project.projectId || '', entryId ?? '']);
// A built-in's installation directory can change on upgrade.
const builtinKey = (uri: string, project: LaunchpadProject, entryId?: string) => JSON.stringify([project.projectId || uri, entryId ?? '']);

/** Pin order is for display only. A live turn always belongs to its executing copy. */
function latestChat(groups: Group[], uri?: string): { group: Group; chat: Chat } | undefined {
	let latest: { group: Group; chat: Chat } | undefined;
	for (const group of groups) {
		if (group.unavailable || !group.uris.length) { continue; }
		for (const chat of group.sessions) {
			if (uri && chat.executingUri && chat.executingUri !== uri) { continue; }
			if (!latest || chat.updatedAt > latest.chat.updatedAt) { latest = { group, chat }; }
		}
	}
	return latest;
}

export function workbenchEntries(project: LaunchpadProject, kind: WorkbenchKind) {
	if (project.remote || project.previewOnly || project.missing || kind !== 'bot' && (project.managed || project.kind === 'workspace')) { return []; }
	const entries = project.entries?.filter(entry => entry.type === kind && entry.available !== false);
	return entries?.length ? entries : project.projectType === kind && !project.entries?.length ? [{ entryId: undefined, name: project.name }] : [];
}

function workbenchLabels(kind: WorkbenchKind, t: LaunchpadLabel) {
	switch (kind) {
		case 'bot': return {
			title: t('Bot Workbench', 'Bot 工作台'), heading: t('Bots', 'Bot'), add: t('Add Bot', '添加 Bot'),
			open: t('Open chat', '打开对话'), join: t('Add to Bot Workbench', '加入 Bot 工作台'), remove: t('Remove from Bot Workbench', '从 Bot 工作台移除'),
			choose: t('Choose a Bot', '选择 Bot'), empty: t('No available Bots', '暂无可用的 Bot'), pinned: t('Pinned Bots', '已固定 Bot'),
			search: t('Search Bots', '搜索 Bot'), query: t('Search Bots or chats', '搜索 Bot 或对话'),
			picker: t('Add Bot: search by name or path', '添加 Bot：按名称或路径搜索'), none: t('No Bots available to add', '暂无可加入的 Bot'),
			preview: t('Chat preview', '对话预览'), loading: t('Opening conversation…', '正在打开对话…'), retry: t('Retry loading conversations', '重新加载对话'),
			check: t('Check the Bot, its dependencies and folder trust.', '请检查 Bot、运行依赖和目录信任状态。'),
			blocked: t('Open workspace to check folder trust and Bot availability', '打开工作区检查目录信任和 Bot 可用性'),
			busy: t('Wait for the Bot to finish and save any edits before removing it.', '请等待 Bot 运行结束并保存修改后再移除。'),
			failed: t('Cannot open this conversation. Check the Bot, folder trust and runtime.', '无法打开对话，请检查 Bot、目录信任和运行依赖。'),
		};
		case 'workflow': return {
			title: t('Workflow Workbench', 'Workflow 工作台'), heading: t('Workflows', 'Workflow'), add: t('Add Workflow', '添加 Workflow'),
			open: t('Open workflow', '打开 Workflow'), join: t('Add to Workflow Workbench', '加入 Workflow 工作台'), remove: t('Remove from Workflow Workbench', '从 Workflow 工作台移除'),
			choose: t('Choose a workflow', '选择 Workflow'), empty: t('No available workflows', '暂无可用的 Workflow'), pinned: t('Pinned workflows', '已固定 Workflow'),
			search: t('Search workflows', '搜索 Workflow'), query: t('Search workflows or runs', '搜索 Workflow 或运行记录'),
			picker: t('Add Workflow: search by name or path', '添加 Workflow：按名称或路径搜索'), none: t('No workflows available to add', '暂无可加入的 Workflow'),
			preview: t('Workflow preview', 'Workflow 预览'), loading: t('Opening workflow…', '正在打开 Workflow…'), retry: t('Retry loading runs', '重新加载运行记录'),
			check: t('Check the workflow, its dependencies and folder trust.', '请检查 Workflow、运行依赖和目录信任状态。'),
			blocked: t('Open workspace to check folder trust and workflow availability', '打开工作区检查目录信任和 Workflow 可用性'),
			busy: t('Wait for the workflow to finish and save any edits before removing it.', '请等待 Workflow 运行结束并保存修改后再移除。'),
			failed: t('Cannot open this workflow. Check the entry, folder trust and runtime.', '无法打开 Workflow，请检查入口、目录信任和运行依赖。'),
		};
		case 'kanban': return {
			title: t('Kanban Workbench', 'Kanban 工作台'), heading: 'Kanban', add: t('Add Kanban', '添加 Kanban'),
			open: t('Open board', '打开看板'), join: t('Add to Kanban Workbench', '加入 Kanban 工作台'), remove: t('Remove from Kanban Workbench', '从 Kanban 工作台移除'),
			choose: t('Choose a board', '选择看板'), empty: t('No available boards', '暂无可用的看板'), pinned: t('Pinned boards', '已固定看板'),
			search: t('Search boards', '搜索看板'), query: t('Search boards', '搜索看板'),
			picker: t('Add Kanban: search by name or path', '添加 Kanban：按名称或路径搜索'), none: t('No boards available to add', '暂无可加入的看板'),
			preview: t('Kanban preview', '看板预览'), loading: t('Opening board…', '正在打开看板…'), retry: t('Retry loading boards', '重新加载看板'),
			check: t('Check the board, its dependencies and folder trust.', '请检查看板、运行依赖和目录信任状态。'),
			blocked: t('Open workspace to check folder trust and board availability', '打开工作区检查目录信任和看板可用性'),
			busy: t('Wait for the board to load and save any edits before removing it.', '请等待看板加载完成并保存修改后再移除。'),
			failed: t('Cannot open this board. Check the entry, folder trust and runtime.', '无法打开看板，请检查入口、目录信任和运行依赖。'),
		};
	}
}

export class LaunchpadEntryWorkbench extends Disposable {
	readonly labels: ReturnType<typeof workbenchLabels>;
	get config() { return entryWorkbenches[this.kind]; }
	private get board(): boolean { return this.kind === 'kanban'; }
	private get workflow(): boolean { return this.kind === 'workflow'; }
	readonly element = element('div', 'lp-chats');
	private readonly search = element('input', 'lp-query');
	private readonly tree = element('div', 'lp-chat-tree lp-index lp-scroll');
	private readonly body = element('div', 'lp-chat-body');
	private readonly placeholder = element('div', 'lp-chat-placeholder');
	private readonly frames = this._register(new DisposableMap<Selection, BotChatFrame>());
	private readonly reload = this._register(new RunOnceScheduler(() => void this.refresh(), 150));
	private readonly expansion = new Map<string, boolean>();
	private readonly filteredExpansion = new Map<string, boolean>();
	private expandedHistory = false;
	private storageKey = '';
	private joined = new Set<string>();
	private excludedBuiltins = new Set<string>();
	private linked = new Set<string>();
	private readonly projects = new Map<string, LaunchpadProject>();
	private readonly filterButton: HTMLButtonElement;
	private readonly workspace: HTMLButtonElement;
	private readonly addBot: HTMLButtonElement;
	private groups: Group[] = [];
	private blocked: Catalogue['blocked'] = [];
	private owner: string | null = null;
	private visible = false;
	private filter: 'all' | 'running' | 'waiting' = 'all';
	private fingerprint = '';
	private version = 0;
	private navigation = 0;
	private reading?: { again: boolean };
	private loaded = false;
	private listFailed = false;
	private selected?: Selection;
	private pending?: { uri: string; entryId?: string };
	private lastResult = '';

	constructor(readonly kind: WorkbenchKind, private readonly t: LaunchpadLabel, private readonly commands: ICommandService, private readonly picker: LaunchpadPicker, private readonly commandCenter: LaunchpadSearch, private readonly contextMenu: IContextMenuService,
		private readonly actions: BotChatActions, private readonly notifications: INotificationService) {
		super();
		this.labels = workbenchLabels(kind, t);
		this.element.dataset.kind = kind;
		const rail = element('aside', 'lp-rail lp-chat-rail');
		const tools = element('div', 'lp-rail-heading lp-chat-actions');
		this.workspace = this.tool(t('Open workspace', '打开工作区'), 'open-in-window', () => {
			const target = this.selected;
			const project = target && this.projects.get(target.uri);
			const group = this.groups.find(g => g.key === target?.key);
			if (target && project && group?.uris.includes(target.uri)) { this.actions.workspace(project, group.entryId, kind === 'bot' ? target.id : undefined); }
		});
		this.workspace.classList.add('lp-chat-workspace');
		this.workspace.hidden = true;
		this.addBot = this.tool(this.labels.add, 'add', () => this.showAdd());
		this.addBot.classList.add('lp-chat-add');
		this.addBot.setAttribute('aria-haspopup', 'listbox');
		this.addBot.setAttribute('aria-expanded', 'false');
		tools.append(element('h2', '', this.labels.heading), this.workspace, this.addBot);
		const search = element('div', 'lp-search-field');
		this.search.type = 'search'; this.search.placeholder = this.labels.query;
		this.search.setAttribute('aria-label', this.search.placeholder);
		this.search.addEventListener('input', () => { this.expandedHistory = false; this.filteredExpansion.clear(); this.render(); });
		this.filterButton = this.tool(this.workflow ? t('Filter runs', '筛选运行记录') : t('Filter conversations', '筛选对话'), 'filter', () => {
			const options = [['all', t('All', '全部')], ['running', t('Running', '正在运行')], ['waiting', t('Waiting for input', '待处理')]] as const;
			this.picker.choices(this.filterButton.title, options.map(([value, label]) => ({ label, glyph: value === this.filter ? 'check' : '', run: () => {
				this.filter = value; this.expandedHistory = false; this.filteredExpansion.clear(); this.filterButton.setAttribute('aria-pressed', String(value !== 'all')); this.render();
			} })), this.filterButton);
		});
		this.filterButton.classList.add('lp-quick-filter');
		search.append(icon('search'), this.search);
		if (!this.board) { search.append(this.filterButton); }
		rail.append(tools, search, this.tree);
		this.body.append(this.placeholder);
		const area = element('div', 'lp-chat-area');
		area.append(this.body);
		this.element.append(rail, area);
		this._register(CommandsRegistry.registerCommand(this.config.preview, (accessor, id: string, target: BotChatPreview) => {
			const frame = this.visible && this.selected ? this.frames.get(this.selected) : undefined;
			if (frame && frame.request === id) { return frame.preview(accessor, target, area, this.labels.preview); }
			return undefined;
		}));
		this._register(CommandsRegistry.registerCommand(this.config.failed, (_accessor, id: string, reason: string) => {
			for (const [target, frame] of this.frames) {
				if (frame.request === id) { this.failed(target, reason); break; }
			}
		}));
		this.empty();
	}

	private tool(label: string, glyph: string, run: () => void) {
		const b = button('', glyph, run, 'lp-tool'); b.title = label; b.setAttribute('aria-label', label); return b;
	}

	update(state: LaunchpadState, visible: boolean): void {
		const owner = state.account?.workspaceOwner ?? null;
		if (!this.storageKey || owner !== this.owner) {
			this.storageKey = `studio.launchpad.${this.kind === 'bot' ? 'botChats' : this.config.tab}.joined:${JSON.stringify(owner)}`;
			const read = (key: string) => {
				try {
					const saved = this.actions.storage.getObject<string[]>(key, StorageScope.PROFILE, []);
					return new Set(Array.isArray(saved) ? saved.filter(key => typeof key === 'string') : []);
				} catch { return new Set<string>(); }
			};
			this.joined = read(this.storageKey);
			this.excludedBuiltins = read(this.storageKey + '.excludedBuiltins');
		}
		if (this.addBot.getAttribute('aria-expanded') === 'true' && (!visible || owner !== this.owner || state.libraryPreview || state.libraryLoading)) { this.commandCenter.close(); }
		if (owner !== this.owner || state.libraryPreview || state.libraryLoading) {
			// Do not serialize a new account's reads behind work that belongs to a retired scope.
			this.reading = undefined;
			this.owner = owner; this.version++; this.navigation++; this.frames.clearAndDisposeAll(); this.selected = this.pending = undefined;
			this.groups = []; this.blocked = []; this.loaded = false; this.listFailed = false; this.projects.clear(); this.linked.clear(); this.expandedHistory = false;
			this.expansion.clear(); this.filteredExpansion.clear(); this.search.value = ''; this.filter = 'all'; this.filterButton.removeAttribute('aria-pressed');
			this.lastResult = this.fingerprint = ''; this.render(); this.empty();
		}
		const before = this.visible;
		this.visible = visible && !state.libraryLoading && !state.libraryPreview;
		if (this.selected && before !== this.visible) { this.frames.get(this.selected)?.setVisible(this.visible); }
		if (!this.visible) { this.reload.cancel(); this.navigation++; return; }
		this.projects.clear();
		for (const project of [...state.recent, ...state.builtinProjects ?? [], ...state.windows]) {
			const uri = this.actions.localUri(project);
			if (uri && workbenchEntries(project, this.kind).length && (project.builtin || !this.projects.has(uri))) { this.projects.set(uri, project); }
		}
		this.linked = new Set(this.kind === 'bot' ? state.libraryCategory?.projectUris : []);
		const key = JSON.stringify([[...this.projects], [...this.linked]]);
		if (this.fingerprint !== key || !before) {
			this.version++; this.fingerprint = key; this.lastResult = ''; this.reload.schedule(0);
		}
	}

	isJoined(project: LaunchpadProject, entryId?: string): boolean {
		const uri = this.actions.localUri(project);
		return !!uri && (project.builtin ? !this.excludedBuiltins.has(builtinKey(uri, project, entryId)) : this.joined.has(membershipKey(uri, project, entryId)));
	}

	private setJoined(uri: string, project: LaunchpadProject, entryId: string | undefined, joined: boolean): void {
		const keys = project.builtin ? this.excludedBuiltins : this.joined;
		const key = project.builtin ? builtinKey(uri, project, entryId) : membershipKey(uri, project, entryId);
		if (project.builtin ? !joined : joined) { keys.add(key); } else { keys.delete(key); }
		this.actions.storage.store(project.builtin ? this.storageKey + '.excludedBuiltins' : this.storageKey, [...keys], StorageScope.PROFILE, StorageTarget.MACHINE);
		this.version++;
		this.lastResult = '';
		this.reload.schedule(0);
	}

	joinAndReveal(project: LaunchpadProject, entryId?: string): void {
		const uri = this.actions.localUri(project);
		const current = uri && this.projects.get(uri);
		if (!this.visible || !uri || !current || current.projectId !== project.projectId || !workbenchEntries(current, this.kind).some(entry => entry.entryId === entryId)) { return; }
		this.pending = { uri, entryId }; this.search.value = ''; this.filter = 'all'; this.filterButton.removeAttribute('aria-pressed');
		if (!this.isJoined(current, entryId)) {
			this.setJoined(uri, current, entryId, true);
		} else {
			this.reload.schedule(0);
		}
	}

	async refresh(): Promise<void> {
		if (!this.visible || this._store.isDisposed) { return; }
		if (this.reading) { this.reading.again = true; return; }
		const version = this.version, navigation = this.navigation;
		const reading = this.reading = { again: false };
		try {
			const targets = [...this.projects].flatMap(([uri, p]) => workbenchEntries(p, this.kind)
				.filter(entry => this.isJoined(p, entry.entryId))
				.map(entry => ({ uri, projectId: p.projectId, entryId: entry.entryId })));
			const result = targets.length ? await this.commands.executeCommand<Catalogue>(this.config.list, this.owner, targets).catch(() => undefined) : { groups: [], blocked: [] };
			if (this._store.isDisposed || version !== this.version || !this.visible) { return; }
			if (!result) {
				// Keep both the current page and the requested selection while the catalogue is unavailable.
				if (!this.listFailed) { this.listFailed = true; this.lastResult = ''; this.render(); }
				return;
			}
			this.listFailed = false;
			const signature = JSON.stringify(result);
			if (!this.pending && signature === this.lastResult) {
				this.trimFrames(navigation);
				for (const time of this.tree.querySelectorAll<HTMLTimeElement>('time[data-timestamp]')) { this.updateTime(time); }
				return;
			}
			this.lastResult = signature;
			this.blocked = result.blocked;
			this.groups = result.groups.map(group => ({ ...group, sessions: this.board ? [] : group.sessions ?? this.groups.find(g => g.key === group.key)?.sessions ?? [] }));
			this.loaded = true;
			this.trimFrames(navigation);
			if (this.selected && !this.groups.some(g => g.key === this.selected?.key && g.uris.includes(this.selected.uri))) {
				this.navigation++; this.selected = undefined;
			}
			this.render();
			const target = this.pending;
			if (target) {
				this.pending = undefined;
				const group = this.groups.find(g => g.uris.includes(target.uri) && (!target.entryId || g.entryId === target.entryId));
				if (group && !group.unavailable) {
					this.selectBot(group, target.uri);
					return;
				} else { this.notifications.warn(this.labels.check); }
			} else if (this.board && !this.selected) {
				const first = this.copies().find(copy => !copy.group.unavailable);
				if (first) { this.selectBot(first.group, first.hostUri); return; }
			} else if (!this.selected) {
				const latest = latestChat(this.groups);
				if (latest) {
					const { group, chat } = latest;
					const uri = group.uris.reduce((a, b) => (this.projects.get(b)?.lastOpened ?? 0) > (this.projects.get(a)?.lastOpened ?? 0) ? b : a);
					void this.open(group, uri, chat);
					return;
				}
			}
			if (!this.selected) { this.empty(); }
		} finally {
			if (this.reading === reading) {
				this.reading = undefined;
				if (reading.again && this.visible && !this._store.isDisposed) { this.reload.schedule(); }
			}
		}
	}

	private entryName(project: LaunchpadProject, entryId?: string, showSingleEntry = false): string {
		const entry = project.entries?.find(e => e.entryId === entryId && e.type === this.kind);
		if (!entry || project.managed || !showSingleEntry && project.entries?.length === 1) { return project.name; }
		const name = entry.name.trim() && entry.name.trim() !== project.name.trim() ? `${project.name} · ${entry.name}` : project.name;
		const duplicate = project.entries?.some(e => e.type === this.kind && e.entryId !== entryId && e.name === entry.name);
		return duplicate ? `${name} · ${entryId}` : name;
	}

	private empty(): void {
		this.placeholder.hidden = false;
		if (!this.loaded) { this.placeholder.replaceChildren(); return; }
		this.placeholder.replaceChildren(element('h2', '', this.labels.choose), this.botChoices());
	}

	/** Candidates come from project metadata only. History is requested after joining. */
	private candidates() {
		return [...this.projects.values()].flatMap(project => workbenchEntries(project, this.kind).flatMap(entry => {
			if (this.isJoined(project, entry.entryId)) { return []; }
			return [{ ...project, projectType: this.kind, name: this.entryName(project, entry.entryId, !this.board), entryId: entry.entryId,
				avatarUrl: project.entries?.find(e => e.entryId === entry.entryId)?.avatarUrl ?? project.avatarUrl }];
		}));
	}

	showAdd(): void {
		if (!this.visible || this._store.isDisposed) { return; }
		const membership = this.joined, t = this.t;
		this.commandCenter.show(false, {
			origin: this.addBot,
			placeholder: this.labels.picker, empty: this.labels.none,
			options: () => this.candidates().map(project => ({
				id: membershipKey(project.uri, project, project.entryId), label: project.name,
				description: [project.builtin ? t('Built-in', '内置项目') : edition(project, t), displayVersion(project.version), project.path].filter(Boolean).join(' · '),
				glyph: this.config.glyph, avatarUrl: projectAvatarSource(project.avatarUrl, this.kind),
				run: () => { if (this.joined === membership && !this.isJoined(project, project.entryId)) { this.joinAndReveal(project, project.entryId); } },
			})),
		});
	}

	private botChoices(): HTMLElement {
		const t = this.t, membership = this.joined;
		const choices = element('div', 'lp-chat-choices');
		const field = element('div', 'lp-search-field');
		const search = element('input', 'lp-query');
		search.type = 'search'; search.placeholder = this.labels.search; search.ariaLabel = search.placeholder;
		field.append(icon('search'), search);
		const list = element('div', 'lp-chat-options lp-index lp-scroll');
		const joined = this.copies().filter(copy => !copy.group.unavailable);
		const candidates = this.candidates();
		const variants = libraryVariants([...joined, ...candidates], t);
		const render = () => {
			const query = search.value.trim().toLocaleLowerCase();
			list.replaceChildren();
			const section = <P extends LaunchpadProject>(label: string, projects: P[], joining: boolean, select: (project: P) => void) => {
				let first = true;
				for (const project of projects) {
					const location = variants.get(project.uri)?.location;
					const detail = project.builtin ? t('Built-in', '内置项目') : project.managed ? project.path : [edition(project, t), displayVersion(project.version), location].filter(Boolean).join(' · ');
					if (![project.name, project.path, detail].join(' ').toLocaleLowerCase().includes(query)) { continue; }
					if (first) { list.append(element('small', 'lp-chat-option-heading', label)); }
					first = false;
					const row = button('', '', () => {
						if (this.joined !== membership || !this.visible || !row.isConnected) { return; }
						select(project);
					}, 'lp-index-row');
					const caption = element('span', 'lp-chat-option-caption');
					caption.append(element('span', 'lp-ellipsis', project.name), element('small', 'lp-ellipsis', detail));
					row.append(projectMark(project), caption, joining ? element('span', 'lp-chat-join', t('Add', '加入')) : icon('chevron-right'));
					row.title = [project.name, detail, project.path].filter(Boolean).join('\n');
					list.append(row);
				}
			};
			section(t('Added', '已加入'), joined, false, copy => this.selectBot(copy.group, copy.hostUri));
			section(t('Available', '可加入'), candidates, true, project => this.joinAndReveal(project, project.entryId));
			if (!list.childElementCount) { list.append(element('p', 'lp-chat-none', query ? t('No results', '没有匹配的结果') : this.labels.empty)); }
		};
		search.addEventListener('input', render);
		if (candidates.length + joined.length > 5) { choices.append(field); }
		choices.append(list); render();
		return choices;
	}

	/** Each leaf is a concrete runtime target, even if several leaves share the same history. */
	private copies(): BotCopy[] {
		const copies: BotCopy[] = [];
		const order = new Map([...this.projects.keys()].map((uri, index) => [uri, index]));
		for (const group of this.groups) {
			const uris = group.uris.filter(uri => order.has(uri)).sort((a, b) => order.get(a)! - order.get(b)!);
			if (!uris.length) { continue; }
			const name = this.entryName(this.projects.get(uris[0])!, group.entryId);
			for (const hostUri of uris) {
				const project = this.projects.get(hostUri)!;
				const entry = project.entries?.find(e => e.entryId === group.entryId);
				copies.push({ ...project, group, hostUri, name,
					avatarUrl: entry?.avatarUrl ?? project.avatarUrl, projectType: this.kind, entries: entry ? [entry] : undefined, entryTypes: [this.kind] });
			}
		}
		return copies.sort((a, b) => order.get(a.hostUri)! - order.get(b.hostUri)!);
	}

	private isSelected(copy: BotCopy): boolean {
		return this.selected?.key === copy.group.key && this.selected.uri === copy.hostUri;
	}

	private bindRemoval(row: HTMLButtonElement, uri: string, entryId?: string): void {
		const owner = this.owner;
		const menu = (point?: { x: number; y: number }) => {
			const remove = toAction({ id: `studio.${this.kind === 'bot' ? 'botChat' : this.kind}.remove${this.config.name}`, label: this.labels.remove, run: async () => {
				const project = this.projects.get(uri);
				if (!this.visible || owner !== this.owner || !project || !row.isConnected) { return; }
				const group = this.groups.find(g => g.uris.includes(uri) && (!entryId || g.entryId === entryId));
				const target = group && this.cached(group, uri);
				const frame = target && this.frames.get(target);
				if (frame) {
					const inUse = () => !frame.connected || frame.dirty || group?.unavailable || group?.sessions.some(s => active(s) && (!s.executingUri || s.executingUri === uri));
					const saved = !inUse() && await frame.flush();
					// The flush receipt can be the first notification that a run started.
					if (inUse()) {
						this.notifications.warn(this.labels.busy); return;
					}
					if (!saved) { this.notifications.warn(this.t('The draft is not saved yet. Try again.', '草稿尚未保存，请稍后重试。')); return; }
				}
				if (!this.visible || owner !== this.owner || !row.isConnected || !this.isJoined(project, entryId)) { return; }
				this.setJoined(uri, project, entryId, false);
				if (target) { this.frames.deleteAndDispose(target); }
				if (target && this.selected === target) { this.selected = undefined; this.navigation++; }
				if (group) {
					group.uris = group.uris.filter(value => value !== uri);
					group.sessions = group.sessions.filter(s => s.executingUri !== uri);
					this.groups = this.groups.filter(g => g.uris.length);
				}
				this.blocked = this.blocked.filter(item => item.uri !== uri || item.entryId !== entryId);
				this.render();
				if (!this.selected) { this.empty(); }
			} });
			this.contextMenu.showContextMenu({ getAnchor: () => point ?? row, getActions: () => [remove], autoSelectItem: !point });
		};
		row.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); menu(e.button === 2 ? { x: e.clientX, y: e.clientY } : undefined); });
		row.addEventListener('keydown', e => { if (e.key === 'ContextMenu' || e.shiftKey && e.key === 'F10') { e.preventDefault(); e.stopPropagation(); menu(); } });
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
		const row = LaunchpadLibrary.indexRow(copy, this.t, layout, () => this.selectBot(copy.group, copy.hostUri), parent, variant, location);
		row.dataset.chatFocus = JSON.stringify([layout, copy.group.key, copy.hostUri]);
		row.dataset.uri = copy.hostUri; row.dataset.entry = copy.group.entryId;
		this.bindRemoval(row, copy.hostUri, copy.entries?.[0]?.entryId);
		const selected = this.isSelected(copy);
		if (selected) { row.setAttribute('aria-current', 'page'); }
		this.status(row, [copy]); line.append(row);
		if (!this.board && selected && layout !== 'shortcut') {
			const history = element('div', 'lp-chat-history'); history.setAttribute('role', 'group'); history.ariaLabel = this.workflow ? this.t('Runs', '运行记录') : this.t('Conversations', '对话');
			if (copy.group.unavailable) { history.append(button(this.t('Retry', '重试'), 'refresh', () => void this.refresh())); }
			else if (!chats.length) { history.append(element('small', 'lp-chat-none', copy.group.sessions.length ? this.t('No results', '没有匹配的结果') : this.workflow ? this.t('No runs yet', '暂无运行记录') : this.t('No conversations yet', '暂无对话'))); }
			for (const chat of this.expandedHistory ? chats : chats.slice(0, recentChatCount)) { history.append(this.row(copy, chat)); }
			if (chats.length > recentChatCount) {
				const more = button(this.expandedHistory ? this.t('Show less', '收起') : this.t('Show more', '查看更多'), this.expandedHistory ? 'chevron-up' : 'chevron-down', () => {
					this.expandedHistory = !this.expandedHistory; this.render();
				}, 'lp-chat-more');
				more.setAttribute('aria-expanded', String(this.expandedHistory)); more.dataset.chatFocus = 'show-more'; history.append(more);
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
		if (this.listFailed) { nodes.append(button(this.labels.retry, 'refresh', () => void this.refresh())); }
		const expansion = filtered ? this.filteredExpansion : this.expansion;
		const copies = this.copies();
		const selection = copies.find(p => this.isSelected(p));
		this.workspace.hidden = !selection;
		const matches = new Map<BotCopy, Chat[]>();
		for (const copy of copies) {
			const match = [copy.name, copy.entries?.[0]?.name, copy.path, copy.group.entryId, edition(copy, t), displayVersion(copy.version)].join(' ').toLocaleLowerCase().includes(query);
			const rows = copy.group.sessions.filter(chat => {
				if (!match && !chat.title.toLocaleLowerCase().includes(query)) { return false; }
				if (this.filter === 'all') { return true; }
				if (chat.executingUri && chat.executingUri !== copy.hostUri) { return false; }
				return this.filter === 'waiting' ? chat.status === 'waiting' : active(chat) && chat.status !== 'waiting';
			});
			if (rows.length || match && this.filter === 'all') { matches.set(copy, rows); }
		}
		const section = (key: string, title: string, entries: HTMLElement[]) => {
			if (entries.length) { nodes.append(LaunchpadLibrary.section(key, title, entries, expansion, filtered, this.kind === 'bot' ? 'lp-chat-' : `lp-${this.kind}-`)); }
		};
		// Copies in one group share the same session objects, including their persisted pins.
		const pinnedChats = new Map<Chat, BotCopy>();
		for (const [copy, chats] of matches) {
			if (copy.group.unavailable) { continue; }
			for (const chat of chats) {
				if (!(chat.pinnedAt > 0) || chat.executingUri && chat.executingUri !== copy.hostUri) { continue; }
				const previous = pinnedChats.get(chat);
				if (!previous || copy === selection || previous !== selection && (copy.lastOpened ?? 0) > (previous.lastOpened ?? 0)) {
					pinnedChats.set(chat, copy);
				}
			}
		}
		section('pinned-chats', this.workflow ? t('Pinned runs', '已固定运行记录') : t('Pinned conversations', '已固定对话'), [...pinnedChats]
			.sort(([a], [b]) => b.pinnedAt - a.pinnedAt || b.updatedAt - a.updatedAt)
			.map(([chat, copy]) => this.row(copy, chat, true)));
		const mine = copies.filter(p => !p.builtin);
		if (!filtered) {
			const pinned = mine.filter(p => p.pinnedAt).sort((a, b) => b.pinnedAt! - a.pinnedAt!);
			const variants = libraryVariants(mine, t);
			section('pinned', this.labels.pinned, pinned.map(p => this.indexLine(p, 'shortcut', [], variants.get(p.uri), undefined, variants.get(p.uri)?.location)));
		}
		const entries: HTMLElement[] = [];
		for (const group of libraryGroups(mine)) {
			const members = group.projects.filter(copy => matches.has(copy));
			if (!members.length) { continue; }
			entries.push(group.projects.length === 1 ? this.indexLine(members[0], 'root', matches.get(members[0])!) : this.branch(group, members, matches, expansion, filtered));
		}
		for (const item of this.blocked) {
			const p = this.projects.get(item.uri);
			if (!p) { continue; }
			const name = this.entryName(p, item.entryId);
			if (this.filter === 'all' && [name, p.path, item.entryId].join(' ').toLocaleLowerCase().includes(query)) {
				const check = button(name, 'lock', () => this.actions.workspace(p, item.entryId), 'lp-chat-blocked');
				this.bindRemoval(check, item.uri, item.entryId);
				check.title = this.labels.blocked; entries.push(check);
			}
		}
		section('projects', t('My projects', '我的项目'), entries);
		if (!expansion.has('builtin')) { expansion.set('builtin', true); }
		section('builtin', t('Built-in projects', '内置项目'), copies.filter(p => p.builtin && matches.has(p)).map(p => this.indexLine(p, 'root', matches.get(p)!)));
		if (!nodes.childElementCount && (!this.loaded || filtered)) { nodes.append(element('p', '', !this.loaded ? t('Loading…', '正在加载…') : t('No results', '没有匹配的结果'))); }
		this.tree.replaceChildren(nodes);
		if (previous) { this.tree.querySelector<HTMLElement>(`[data-chat-focus="${CSS.escape(previous)}"]`)?.focus({ preventScroll: true }); }
	}

	private updateTime(time: HTMLTimeElement): void {
		const t = this.t;
		const minutes = Math.max(0, Math.floor((Date.now() - Number(time.dataset.timestamp)) / 60000));
		const label = minutes < 1 ? t('Now', '刚刚') : minutes < 60 ? minutes + t('m', '分') : minutes < 1440 ? Math.floor(minutes / 60) + t('h', '小时') : Math.floor(minutes / 1440) + t('d', '天');
		if (time.textContent !== label) { time.textContent = label; }
	}

	private row(copy: BotCopy, chat: Chat, shortcut = false): HTMLElement {
		const group = copy.group;
		const t = this.t;
		const row = element('div', 'lp-chat-row');
		const selected = this.selected?.key === group.key && this.selected.id === chat.id;
		const title = chat.title || (this.workflow ? t('Untitled run', '未命名运行') : t('New conversation', '新建对话'));
		const open = button('', '', () => void this.open(group, copy.hostUri, chat), 'lp-chat-link');
		open.dataset.chatFocus = `${shortcut ? 'pin' : 'chat'}:${group.key}:${chat.id}`;
		open.setAttribute('aria-current', String(selected)); open.title = shortcut ? `${title} · ${copy.name}` : title;
		open.setAttribute('aria-haspopup', 'menu');
		const text = element('span', 'lp-chat-text');
		text.append(element('span', '', title));
		if (shortcut) {
			open.append(projectMark(copy));
			text.append(element('small', '', chat.im ? `${copy.name} · ${t('IM · Read-only', 'IM · 只读')}` : copy.name));
		} else if (chat.pinnedAt) { open.append(icon('pinned')); }
		open.append(text);
		if (chat.im && !shortcut) { open.append(element('small', '', t('IM · Read-only', 'IM · 只读'))); }
		if (chat.status) {
			const [glyph, label] = { running: ['loading', t('Running', '正在运行')], waiting: ['question', t('Waiting for input', '待处理')],
				background: ['server-process', t('Background task', '后台任务')], failed: ['error', t('Failed', '失败')],
				success: ['pass', t('Completed', '已完成')], aborted: ['debug-stop', t('Stopped', '已停止')],
				timed_out: ['watch', t('Timed out', '已超时')], interrupted: ['debug-disconnect', t('Interrupted', '已中断')] }[chat.status];
			const status = icon(glyph); status.classList.add(`lp-chat-${chat.status}`); status.title = label; open.ariaLabel = `${open.title} · ${label}`;
			if (this.workflow) { text.before(status); } else { open.append(status); }
		}
		if (chat.updatedAt && (this.workflow || !chat.status)) {
			const time = element('time');
			time.dataset.timestamp = String(chat.updatedAt);
			this.updateTime(time);
			open.append(time);
		}
		row.append(open);
		const menu = (origin: HTMLElement, point?: { x: number; y: number }) => {
			const membership = this.joined;
			const canDelete = (item: Chat) => !this.workflow || !active(item);
			const action = (id: ChatAction, label: string) => toAction({ id: `studio.${this.workflow ? 'workflowRun' : 'botChat'}.${id}`, label, enabled: id !== 'delete' || canDelete(chat), run: () => {
				const current = this.groups.find(g => g.key === group.key && !g.unavailable && g.uris.includes(copy.hostUri));
				const target = current?.sessions.find(item => item.id === chat.id);
				if (!this.visible || this.joined !== membership || !current || !target || target.im && id !== 'export') { return; }
				if (id === 'delete' && !canDelete(target)) { return; }
				if (id === 'pin' && !!target.pinnedAt !== !!chat.pinnedAt) { return; }
				return this.open(current, copy.hostUri, target, id);
			} });
			const download = action('export', this.workflow ? t('Export run', '导出运行记录') : t('Export conversation', '导出对话'));
			const items = chat.im ? [download] : [action('rename', t('Rename', '重命名')),
				action('pin', chat.pinnedAt ? t('Unpin', '取消置顶') : t('Pin to top', '置顶')), download,
				new Separator(), action('delete', this.workflow ? t('Delete run', '删除运行记录') : t('Delete conversation', '删除对话'))];
			this.contextMenu.showContextMenu({ getAnchor: () => point ?? origin, getActions: () => items, autoSelectItem: !point });
		};
		row.addEventListener('contextmenu', e => {
			e.preventDefault(); e.stopPropagation(); open.focus({ preventScroll: true });
			menu(open, e.button === 2 ? { x: e.clientX, y: e.clientY } : undefined);
		});
		row.addEventListener('keydown', e => {
			if (e.key === 'ContextMenu' || e.shiftKey && e.key === 'F10') { e.preventDefault(); e.stopPropagation(); menu(open); }
		});
		if (!chat.im) {
			const more = this.tool(this.workflow ? t('Run actions', '运行记录操作') : t('Conversation actions', '对话操作'), 'ellipsis', () => menu(more));
			more.setAttribute('aria-haspopup', 'menu');
			row.append(more);
		}
		return row;
	}

	private revealSelection(): void {
		this.render();
		const row = this.tree.querySelector<HTMLElement>(':is(.lp-index-projects,.lp-index-builtin) .lp-index-row[aria-current=page]');
		if (!row) { return; }
		for (const list of [row.closest('.lp-index-list'), row.closest('.lp-index-children')]) {
			if (list?.hasAttribute('hidden')) { list.previousElementSibling?.querySelector('button')?.click(); }
		}
		row.scrollIntoView({ block: 'nearest' });
	}

	private cached(group: Group, uri: string): Selection | undefined {
		for (const target of this.frames.keys()) {
			if (target.key === group.key && target.uri === uri) { return target; }
		}
		return undefined;
	}

	/** Only a fresh catalogue can confirm that an inactive page is safe to retire. */
	private trimFrames(navigation: number): void {
		const idle: Selection[] = [];
		for (const target of this.frames.keys()) {
			const group = this.groups.find(g => g.key === target.key && g.uris.includes(target.uri));
			if (!group) { this.frames.deleteAndDispose(target); continue; }
			if (target === this.selected || this.navigation !== navigation || !target.saved || group.unavailable || this.frames.get(target)?.dirty) { continue; }
			if (!group.sessions.some(chat => active(chat) && (!chat.executingUri || chat.executingUri === target.uri))) { idle.push(target); }
		}
		idle.sort((a, b) => b.visit - a.visit);
		for (const target of idle.slice(maxIdleFrames)) { this.frames.deleteAndDispose(target); }
	}

	private park(target: Selection): void {
		const frame = this.frames.get(target);
		if (!frame) { return; }
		const visit = target.visit;
		// A Workflow selects its initial run only after the form is ready. Never defer mutations off screen.
		if (!this.workflow || target.pending?.action !== 'open') { target.pending = undefined; }
		frame.setVisible(false);
		// Keeping the document alive lets the new Bot appear without a draft round trip.
		void frame.flush(true).then(saved => {
			if (target.visit !== visit || this.frames.get(target) !== frame) { return; }
			target.saved = saved;
			if (this.board) { this.trimFrames(this.navigation); }
			else if (this.visible) { this.reload.schedule(); }
		});
	}

	private selectBot(group: Group, uri: string): void {
		this.pending = undefined;
		if (group.unavailable) { void this.refresh(); return; }
		void this.open(group, uri, this.cached(group, uri) ? undefined : latestChat([group], uri)?.chat);
	}

	private dispatchHistory(target: Selection, request: BotChatRequest): void {
		// An initial selection can finish in a parked page. Menu commands belong to one foreground visit.
		if (request.action !== 'open' && (!this.visible || this.selected !== target || this.navigation !== target.visit)) { return; }
		const group = this.groups.find(g => g.key === target.key && !g.unavailable && g.uris.includes(target.uri));
		const chat = group?.sessions.find(item => item.id === request.id);
		if (!chat || chat.executingUri && chat.executingUri !== target.uri) { return; }
		if (request.action === 'open' && chat.id === target.id) { return; }
		if (chat.im && request.action !== 'open' && request.action !== 'export') { return; }
		if (request.action === 'pin' && !!chat.pinnedAt === request.pinned) { return; }
		if (request.action === 'delete' && this.workflow && active(chat)) { return; }
		this.frames.get(target)?.post(request);
	}

	private async open(group: Group, requested: string, chat?: Chat, action?: ChatAction): Promise<void> {
		const uri = chat?.executingUri ?? requested;
		if (!this.visible || this._store.isDisposed || group.unavailable || !this.projects.has(uri) || !group.uris.includes(uri)) { return; }
		const visit = ++this.navigation;
		const target = this.cached(group, uri) ?? { key: group.key, uri, id: chat?.id, visit };
		const frame = this.frames.get(target);
		const request = { action: action ?? 'open', id: chat?.id, pinned: action === 'pin' ? !chat?.pinnedAt : undefined, title: this.workflow && action === 'rename' ? chat?.title : undefined };
		if (this.selected !== target) { this.expandedHistory = false; }
		if (this.selected && this.selected !== target) { this.park(this.selected); }
		this.selected = target;
		target.visit = visit; target.saved = false;
		this.revealSelection();
		if (frame?.connected) {
			frame.setVisible(true);
			this.placeholder.hidden = true;
			if (!chat || !action && chat.id === target.id) { return; }
			const saved = await frame.flush();
			if (visit !== this.navigation || this.frames.get(target) !== frame) { return; }
			if (!saved) { this.notifications.warn(this.t('The draft is not saved yet. Try again.', '草稿尚未保存，请稍后重试。')); return; }
			this.dispatchHistory(target, request);
			return;
		}
		if (chat) { target.pending = this.workflow || action || chat.id !== target.id ? request : undefined; }
		else if (target.pending?.action !== 'open') { target.pending = undefined; }
		this.placeholder.hidden = false;
		this.placeholder.replaceChildren(element('span', '', this.labels.loading));
		if (frame) { frame.setVisible(true); return; }
		this.frames.set(target, new BotChatFrame(this.kind, this.actions, this.body, this.entryName(this.projects.get(uri)!, group.entryId), {
			owner: this.owner, uri, projectId: group.projectId, entryId: group.entryId, conversationId: this.kind === 'bot' ? chat?.id : undefined,
		}, id => {
			const changed = target.id !== id;
			target.id = id;
			const pending = target.pending; target.pending = undefined;
			if (pending) { this.dispatchHistory(target, pending); }
			if (this.selected === target) {
				this.placeholder.hidden = true;
				if (changed) { this.render(); }
			}
			if (!this.board && this.visible) { this.reload.schedule(); }
		}, reason => this.failed(target, reason)));
	}

	private failed(target: Selection, reason: string): void {
		this.frames.deleteAndDispose(target);
		if (target !== this.selected || this._store.isDisposed) { return; }
		const t = this.t;
		const message = reason !== 'upgrade' || this.board ? this.labels.failed : this.workflow
			? t('Update this project’s CLI to open the Workflow Workbench.', '请更新项目的 CLI 以使用 Workflow 工作台。')
			: t('Update this project’s CLI to chat in the launchpad.', '请更新项目的 CLI 以在启动台中对话。');
		this.placeholder.hidden = false;
		this.placeholder.replaceChildren(element('p', '', message), button(t('Retry', '重试'), 'refresh', () => {
			const group = this.groups.find(g => g.key === target.key && g.uris.includes(target.uri));
			if (group) { void this.open(group, target.uri, group.sessions.find(chat => chat.id === target.id)); }
		}));
	}
}
