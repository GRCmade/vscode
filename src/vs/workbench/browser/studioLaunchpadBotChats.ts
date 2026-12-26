/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/studioHistoryRow.css';
import './media/studioLaunchpadBotChats.css';
import { bindHistoryMenu, createHistoryRow, historyBusy, historyLimitFor, historyPager, historyPageSize, historyResult, renderHistoryResult } from './studioHistoryRow.js';
import { type IAction, Separator, toAction } from '../../base/common/actions.js';
import { mainWindow } from '../../base/browser/window.js';
import { RunOnceScheduler } from '../../base/common/async.js';
import { Disposable, DisposableMap } from '../../base/common/lifecycle.js';
import { Schemas } from '../../base/common/network.js';
import { basename } from '../../base/common/resources.js';
import { URI } from '../../base/common/uri.js';
import { CommandsRegistry, type ICommandService } from '../../platform/commands/common/commands.js';
import type { IContextMenuService } from '../../platform/contextview/browser/contextView.js';
import type { ServicesAccessor } from '../../platform/instantiation/common/instantiation.js';
import { StorageScope, StorageTarget } from '../../platform/storage/common/storage.js';
import type { INotificationService } from '../../platform/notification/common/notification.js';
import { IEditorGroupsService } from '../services/editor/common/editorGroupsService.js';
import { entryKinds, workbenchEntries, WorkbenchCatalogue, type Chat, type EntryKind, type Group, type WorkbenchEntry } from './studioLaunchpadWorkbenchCatalogue.js';
import { LaunchpadFolderFrame } from './studioLaunchpadFolderFrame.js';
import { BotChatActions, BotChatFrame, entryWorkbenches, type BotChatRequest, type WorkbenchKind } from './studioLaunchpadBotChatFrame.js';
import type { EntryNavigation, BotChatPreview, BotChatToolsContext, BotChatToolsFolder } from './studioLaunchpadBotChatTools.js';
import { edition, LaunchpadProject, projectMark, typeLabel } from './studioLaunchpadCards.js';
import { STEAMHARNESS_ICON_DATA_URI } from '../common/studioBranding.js';
import { studioBotIcon } from '../common/studioProjectIcons.js';
import { WorkbenchHover, tipLine } from './studioWorkbenchHover.js';
import { StudioLoading } from './studioLoading.js';
import { newTaskLabel, WorkbenchHome, type WorkbenchHomeItem } from './studioLaunchpadHome.js';
import { LaunchpadLibrary } from './studioLaunchpadLibrary.js';
import { compareLibraryRows, displayVersion, libraryGroups, libraryVariants, type LibraryGroup, type LibraryVariant } from './studioLaunchpadVariants.js';
import { button, element, icon, LaunchpadLabel, LaunchpadPicker, type LaunchpadSearch, type LaunchpadSearchOption, type HistoryHit } from './studioLaunchpadPicker.js';
import { onDidChangeStoreUpgrade, projectAvatarSource, storeInstallation } from './studioProjectDetails.js';
import type { LaunchpadState } from './studioLaunchpadView.js';

import { readWorkbenchSnapshot, writeWorkbenchSnapshot, type PreviewEntry, type WorkbenchLocation } from './studioWorkbenchSnapshot.js';

interface Selection {
	kind: EntryKind; key: string; uri: string; id?: string; visit: number; shortcut?: boolean;
	explicit?: boolean;
	waitingForInstall?: boolean;
	clickedCopy?: { uri: string; id: string };
	revealRecord?: boolean;
	saved?: boolean; standby?: boolean; pending?: BotChatRequest; pinPending?: boolean;
}
interface EntryCopy extends LaunchpadProject {
	group: Group;
	hostUri: string;
}
type ChatAction = 'rename' | 'pin' | 'export' | 'new';
const active = (chat: Chat) => historyBusy(chat.status);
const maxIdleFrames = 3;
const recentHistoryCount = 10;
const hasHistory = (kind: EntryKind) => kind === 'bot' || kind === 'workflow';

function validTimestamp(value: number | undefined): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function formatHoverTimestamp(timestamp: number, t: LaunchpadLabel): string {
	const date = new Date(timestamp);
	const sameYear = date.getFullYear() === new Date().getFullYear();
	return date.toLocaleString(t('en', 'zh-CN'), {
		...(sameYear ? {} : { year: 'numeric' }),
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
		second: '2-digit',
		hour12: false,
	});
}

function formatHoverDuration(ms: number, t: LaunchpadLabel): string {
	const clamped = Math.max(0, ms);
	if (clamped < 1000) {
		return clamped === 0 ? t('0s', '0秒') : t('< 1s', '< 1秒');
	}
	const totalSeconds = Math.round(clamped / 1000);
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	if (hours > 0) {
		return minutes > 0 ? t(`${hours}h ${minutes}m`, `${hours}小时 ${minutes}分`) : t(`${hours}h`, `${hours}小时`);
	}
	if (minutes > 0) {
		return seconds > 0 ? t(`${minutes}m ${seconds}s`, `${minutes}分 ${seconds}秒`) : t(`${minutes}m`, `${minutes}分`);
	}
	return t(`${seconds}s`, `${seconds}秒`);
}

function hoverStatusLabel(status: Chat['status'], t: LaunchpadLabel): string | undefined {
	return historyResult(status, t) ?? (status === 'success' ? t('Completed', '已完成') : undefined);
}

function historyKey(entry: Pick<WorkbenchLocation, 'kind' | 'projectId' | 'entryId'>, uri: string): string {
	return JSON.stringify([entry.kind, entry.projectId, entry.entryId, uri]);
}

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

function workbenchLabels(kind: WorkbenchKind, t: LaunchpadLabel) {
	switch (kind) {
		case 'bot': return {
			open: t('Open chat', '打开对话'),
			preview: t('Chat preview', '对话预览'), retry: t('Retry loading conversations', '重新加载对话'),
			check: t('Check the Bot, its dependencies and folder trust.', '请检查 Bot、运行依赖和目录信任状态。'),
			blocked: t('Open workspace to check folder trust and Bot availability', '打开工作区检查目录信任和 Bot 可用性'),
			failed: t('Cannot open this conversation. Check the Bot, folder trust and runtime.', '无法打开对话，请检查 Bot、目录信任和运行依赖。'),
		};
		case 'workflow': return {
			open: t('Open workflow', '打开 Workflow'),
			preview: t('Workflow preview', 'Workflow 预览'), retry: t('Retry loading runs', '重新加载运行记录'),
			check: t('Check the workflow, its dependencies and folder trust.', '请检查 Workflow、运行依赖和目录信任状态。'),
			blocked: t('Open workspace to check folder trust and workflow availability', '打开工作区检查目录信任和 Workflow 可用性'),
			failed: t('Cannot open this workflow. Check the entry, folder trust and runtime.', '无法打开 Workflow，请检查入口、目录信任和运行依赖。'),
		};
		case 'kanban': return {
			open: t('Open board', '打开看板'),
			preview: t('Kanban preview', '看板预览'), retry: t('Retry loading boards', '重新加载看板'),
			check: t('Check the board, its dependencies and folder trust.', '请检查看板、运行依赖和目录信任状态。'),
			blocked: t('Open workspace to check folder trust and board availability', '打开工作区检查目录信任和看板可用性'),
			failed: t('Cannot open this board. Check the entry, folder trust and runtime.', '无法打开看板，请检查入口、目录信任和运行依赖。'),
		};
	}
}

export class LaunchpadEntryWorkbench extends Disposable {
	readonly addLabel: string;
	readonly rail = element('aside', 'lp-rail lp-chat-rail');
	private contentVisible = false;
	private restoring = true;
	private suspended = false;
	private incomplete = false;
	private scope?: string;
	private preview: PreviewEntry[] = [];
	private intent?: WorkbenchLocation;
	private readonly persist = this._register(new RunOnceScheduler(() => this.saveSnapshot(), 200));
	private readonly area = element('div', 'lp-chat-area');
	private sources = new Map<EntryKind, WorkbenchCatalogue>();
	private get groups(): Group[] { return [...this.sources.values()].flatMap(source => source.groups); }
	get hasStartupContent(): boolean { return !!this.preview.length || this.visible && this.projects.size > 0; }
	private get loaded(): boolean { return [...this.sources.values()].every(source => source.loaded); }
	readonly element = element('div', 'lp-chats');
	private readonly tree = element('div', 'lp-chat-tree lp-index');
	private readonly body = element('div', 'lp-chat-body');
	private readonly placeholder = element('div', 'lp-chat-placeholder');
	private readonly transition = new StudioLoading();
	private previewRendered = false;
	private get previewTarget(): PreviewEntry | undefined {
		const requested = this.intent ?? this.pending;
		if (requested) {
			return this.preview.find(p => p.kind === requested.kind && p.uri === requested.uri && (!requested.entryId || requested.entryId === p.entryId));
		}
		if (this.selected) {
			const group = this.groups.find(g => g.key === this.selected?.key);
			return this.preview.find(p => p.kind === this.selected?.kind && p.uri === this.selected.uri && p.entryId === group?.entryId);
		}
		return this.preview.find(p => p.selected);
	}
	private readonly offerChoices = this._register(new RunOnceScheduler(() => {
		if (this.visible && this.home.element.hidden && !this.selected && !this.pending && !this.intent && !this.preview.length && this.projects.size &&
			!this.loaded && !this.actions.storage.get(this.selectionKey, StorageScope.PROFILE)) {
			this.showChoices();
		}
	}, 220));
	private readonly frames = this._register(new DisposableMap<Selection, BotChatFrame | LaunchpadFolderFrame>());
	private refreshAll = false;
	private readonly reload = this._register(new RunOnceScheduler(() => this.refreshActivity(), 150));
	private readonly expansion = new Map<string, boolean>();
	private readonly historyLimits = new Map<string, number>();
	private readonly expandedProjects = new Set<string>();
	private readonly tips = this._register(new WorkbenchHover(this.rail));
	private linked = new Set<string>();
	private readonly projects = new Map<string, LaunchpadProject>();
	readonly workspace: HTMLButtonElement;
	private readonly toolsDock = element('div', 'lp-chat-tools-dock');
	private readonly toolsToggle: HTMLButtonElement;
	private readonly toolsToggleIcon = icon('layout-sidebar-right-off');
	readonly workingFolder: HTMLButtonElement;
	private readonly workingFolderName = element('span', 'lp-chat-working-folder-name');
	readonly folderBot: HTMLButtonElement;
	private folderBotsAvailable = false;
	private platform = false;
	readonly currentName = button('', '', () => this.showCurrentMenu(), 'lp-current-project');
	private readonly currentLabel = element('span');
	private readonly home: WorkbenchHome;
	readonly homeButton: HTMLButtonElement;
	private readonly addButton: HTMLButtonElement;
	private newTask = false;
	private owner: string | null = null;
	private visible = false;
	private fingerprint = '';
	private navigation = 0;
	private selected?: Selection;
	private readonly prepare = this._register(new RunOnceScheduler(() => this.prewarm(), 800));
	private readonly attempted = new Set<string>();
	private readonly failedStandby = new Set<string>();
	private readonly fallback = this._register(new RunOnceScheduler(() => {
		if (this.visible && (this.preview.length || this.contentVisible && this.restoring && !this.selected && !this.pending)) {
			this.preview = [];
			this.restoring = false;
			this.intent = undefined;
			this.reconcile();
		}
	}, 5000));
	private readonly hover = this._register(new RunOnceScheduler(() => this.prewarm(this.pointed), 160));
	private pointed?: { key: string; uri: string };
	private readonly temporary = new Set<string>();
	private back?: { group: Group; uri: string; id?: string };
	private pending?: { kind: EntryKind; uri: string; entryId?: string; newTask?: boolean; navigation?: EntryNavigation; complete?(result?: number): void };
	private readonly imports = new Map<string, { added: number; reveal: boolean }>();
	private readonly retryImports = this._register(new RunOnceScheduler(() => this.applyImports(), 0));

	constructor(private readonly t: LaunchpadLabel, sidebarScroll: HTMLElement, private readonly commands: ICommandService, private readonly picker: LaunchpadPicker, private readonly commandCenter: LaunchpadSearch, private readonly contextMenu: IContextMenuService,
		private readonly actions: BotChatActions, private readonly notifications: INotificationService, private readonly activate: () => void, private readonly library: (uri?: string) => void, private readonly reveal: ((p: LaunchpadProject) => void) | undefined,
		private readonly copyPath: (p: LaunchpadProject) => void, private readonly membershipChanged: () => void,
		importProjects: (fromLibrary: () => void) => void,
		private readonly createFolderBot: (project: LaunchpadProject) => Promise<void>) {
		super();
		this.addLabel = t('Add to Workbench', '加入工作台');
		this._register(CommandsRegistry.registerCommand('studio.internalRefreshArchivedChats', () => this.refreshActivity()));
		this._register(onDidChangeStoreUpgrade(uri => {
			const target = this.selected;
			if (!target || target.kind === 'folder' || target.uri !== uri) { return; }
			if (this.showInstallation(target)) { return; }
			if (target.waitingForInstall) {
				// A read while the project directory was being swapped may be incomplete.
				const source = this.sources.get(target.kind)!;
				source.invalidate();
				if (!this.contentVisible) { return; }
				this.refresh(source);
				if (!source.refreshing) { this.reconcile(); }
			}
		}));
		const rail = this.rail;
		const tools = element('div', 'lp-rail-heading lp-chat-actions');
		this.currentName.hidden = true;
		this.currentName.append(this.currentLabel, icon('chevron-down'));
		this.currentName.setAttribute('aria-haspopup', 'menu');
		this.currentName.setAttribute('aria-expanded', 'false');
		this.bindMenuKeys(this.currentName, () => this.showCurrentMenu());
		this.workspace = this.tool(t('Open workspace', '打开工作区'), 'open-in-window', () => {
			const target = this.selected;
			const project = target && this.projects.get(target.uri);
			const group = this.groups.find(g => g.key === target?.key);
			if (target && project && group?.uris.includes(target.uri)) { this.actions.workspace(project, group.entryId || undefined); }
		});
		this.workspace.classList.add('lp-chat-workspace');
		this.workspace.hidden = true;
		this.toolsToggle = button('', '', () => this.toggleActiveTools(), 'lp-tool lp-chat-tools-toggle');
		this.toolsToggle.append(this.toolsToggleIcon);
		this.toolsToggle.title = this.toolsToggle.ariaLabel = t('Show Tools', '显示工具');
		this.toolsToggle.setAttribute('aria-expanded', 'false');
		this.toolsToggle.hidden = true;
		this.toolsDock.hidden = true;
		this.toolsDock.append(this.toolsToggle);
		this.workingFolder = this.tool(t('Open working folder', '打开工作文件夹'), 'folder', () => {
			const folder = this.selectedFolderPath();
			if (folder) { this.openFolderInTools(folder); }
		});
		this.workingFolder.classList.add('lp-chat-working-folder');
		this.workingFolder.append(this.workingFolderName);
		this.workingFolder.hidden = true;
		const label = t('Open folder with Bot', '用 Bot 打开文件夹');
		this.folderBot = button('', studioBotIcon, () => this.chooseFolderBot(), 'lp-open-folder-bot');
		this.folderBot.append(element('span', '', label));
		this.folderBot.ariaLabel = label;
		this.folderBot.hidden = true;
		const importToWorkbench = () => importProjects(() => this.showAdd());
		this.home = this._register(new WorkbenchHome(t, importToWorkbench, origin => this.showAdd(origin), commands));
		this.homeButton = button(t('New task', '新任务'), 'new-session', () => this.showHome(true), 'lp-workbench-new');
		this.homeButton.id = 'lp-tab-workbench';
		this.homeButton.setAttribute('aria-controls', 'lp-page-workbench');
		this.addButton = this.tool(t('Import to Workbench', '导入到工作台'), 'folder-opened', importToWorkbench);
		this.addButton.classList.add('lp-chat-add');
		this.addButton.setAttribute('aria-haspopup', 'dialog');
		tools.append(this.homeButton, this.addButton);
		sidebarScroll.append(this.tree);
		rail.append(tools, sidebarScroll);
		this.transition.element.classList.add('lp-workbench-transition');
		this.body.append(this.placeholder, this.toolsDock);
		this.area.append(this.body);
		this.element.append(this.area, this.home.element);
		for (const kind of entryKinds) {
			if (kind === 'folder') { continue; }
			const config = entryWorkbenches[kind];
			this._register(CommandsRegistry.registerCommand(config.preview, (accessor, id: string, target: BotChatPreview) => {
				const frame = this.contentVisible && this.selected?.kind === kind ? this.frames.get(this.selected) : undefined;
				if (frame instanceof BotChatFrame && frame.request === id && this.selected) {
					if (target.kind === 'workbench') { return this.navigate(this.selected, target.target); }
					return frame.preview(accessor, target, this.area);
				}
				return undefined;
			}));
			this._register(CommandsRegistry.registerCommand(config.failed, (_accessor, id: string, reason: string) => {
				for (const [target, frame] of this.frames) {
					if (target.kind === kind && frame instanceof BotChatFrame && frame.request === id) { this.failed(target, reason); break; }
				}
			}));
		}
		this._register(CommandsRegistry.registerCommand('studio.internalOpenLaunchpadTrace', (accessor, projectKey?: string) => {
			if (!this.contentVisible || !this.selected || !this.home.element.hidden) { return false; }
			const frame = this.frames.get(this.selected);
			if (!(frame instanceof BotChatFrame) || (this.selected.kind !== 'bot' && this.selected.kind !== 'workflow')) { return false; }
			const group = this.groups.find(g => g.key === this.selected?.key);
			const activeKey = group?.entryId ? `${this.selected.uri}#entry=${group.entryId}` : this.selected.uri;
			if (projectKey && projectKey !== activeKey && projectKey !== this.selected.uri) { return false; }
			void frame.openTool(accessor, this.area, 'trace');
			return true;
		}));
		this.empty();
	}

	private tool(label: string, glyph: string, run: () => void) {
		const b = button('', glyph, run, 'lp-tool'); b.title = label; b.setAttribute('aria-label', label); return b;
	}

	update(state: LaunchpadState, visible: boolean, active = visible): void {
		const owner = state.account?.workspaceOwner ?? null;
		const suspended = !!(state.libraryPreview || state.libraryLoading);
		const platformChanged = this.platform !== state.platform;
		this.platform = state.platform;
		this.addButton.disabled = suspended;
		this.folderBotsAvailable = state.platform && !suspended;
		this.updateFolderBot();
		if (platformChanged) {
			for (const frame of this.frames.values()) { frame.refreshTools(); }
		}
		if ((!visible || owner !== this.owner || suspended) && this.commandCenter.isOpen) { this.commandCenter.close(); }
		const scopeChanged = state.workbenchScope !== this.scope;
		const completeChanged = this.incomplete !== !!state.workbenchPending;
		this.incomplete = !!state.workbenchPending;
		if (!this.sources.size || owner !== this.owner || this.suspended !== suspended || scopeChanged && (suspended || !!this.scope)) {
			if (owner !== this.owner || scopeChanged && this.scope !== undefined) {
				this.imports.clear();
				this.retryImports.cancel();
			}
			this.persist.cancel();
			this.offerChoices.cancel();
			this.fallback.cancel();
			this.failedStandby.clear();
			this.clearStandby();
			if (scopeChanged || !this.suspended && owner !== this.owner) { this.intent = undefined; }
			this.suspended = suspended;
			this.scope = state.workbenchScope;
			if (scopeChanged || !this.preview.length) {
				this.preview = this.scope ? readWorkbenchSnapshot(this.actions.storage, this.scope) : [];
				// Older snapshots moved the active entry to the front. Restore the library order for those rows.
				if (this.preview.length && this.preview[0].selected === undefined) {
					this.preview[0].selected = true;
					const order = new Map([...state.recent, ...state.builtinProjects ?? []].map((project, i) => [this.actions.localUri(project), i]));
					for (const item of this.preview) {
						const index = order.get(item.uri);
						if (index !== undefined && state.recent[index]?.managed) { item.managed = true; }
					}
					this.preview.sort((a, b) => (order.get(a.uri) ?? Infinity) - (order.get(b.uri) ?? Infinity));
				}
				this.previewRendered = false;
			}
			for (const source of this.sources.values()) { source.invalidate(); }
			this.sources = new Map(entryKinds.map(kind => [kind, new WorkbenchCatalogue(kind, owner, this.actions.storage)]));
			this.restoring = true;
			this.owner = owner; this.navigation++; this.frames.clearAndDisposeAll(); this.selected = this.pending = undefined;
			this.temporary.clear(); this.back = undefined; this.projects.clear(); this.linked.clear(); this.expandedProjects.clear(); this.historyLimits.clear();
			if (!this.previewRendered) { this.expansion.clear(); }
			this.fingerprint = ''; this.render(); this.empty();
		}
		this.scope = state.workbenchScope;
		const before = this.visible;
		this.visible = visible && !suspended;
		const wasActive = this.contentVisible;
		this.contentVisible = active && this.visible;
		this.home.setStoreUpdatesEnabled(this.contentVisible && state.platform);
		this.updateHomeButton();
		if (wasActive && !this.contentVisible) {
			this.cancelReveal(); this.navigation++; this.pending = undefined; this.fallback.cancel();
		}
		if (this.selected && !this.selected.waitingForInstall && wasActive !== this.contentVisible) { this.frames.get(this.selected)?.setVisible(this.contentVisible); }
		if (!wasActive && this.contentVisible && !this.selected) { this.load.schedule(); }
		if (!this.visible) {
			if (before) {
				this.clearStandby();
				this.load.cancel(); this.reload.cancel(); this.navigation++; this.pending = undefined;
				for (const source of this.sources.values()) { source.invalidate(); }
			}
			return;
		}
		this.projects.clear();
		for (const project of [...state.recent, ...state.builtinProjects ?? [], ...state.windows]) {
			const uri = this.actions.localUri(project);
			if (uri && workbenchEntries(project).length && (project.builtin || !this.projects.has(uri))) { this.projects.set(uri, project); }
		}
		if (this.imports.size) { this.applyImports(); }
		this.linked = new Set(state.libraryCategory?.projectUris);
		const key = JSON.stringify([[...this.projects], [...this.linked]]);
		if (!before || !wasActive && this.contentVisible) { this.refreshAll = true; }
		if (this.fingerprint !== key || this.refreshAll || completeChanged || scopeChanged) {
			this.fingerprint = key;
			for (const source of this.sources.values()) { this.updateTargets(source); }
			// Let a direct Library action choose its entry before considering a default.
			if (!this.load.isScheduled()) { this.load.schedule(); }
		}
	}

	/** Only explicit opens and committed imports can add projects. History refreshes never undo a removal. */
	addProjects(uris: readonly string[], reveal: boolean): void {
		if (!uris.length) { return; }
		if (reveal) { this.cancelReveal(); this.pending = undefined; }
		for (const uri of new Set(uris)) {
			this.imports.set(uri, { added: Date.now(), reveal: reveal && uri === uris[0] });
		}
		this.applyImports();
		if (reveal && this.contentVisible) {
			const source = this.pending && this.sources.get(this.pending.kind);
			if (source?.loaded && !source.failed) { this.reconcile(); }
			else if (this.pending || this.imports.get(uris[0])?.reveal) { this.beginSwitch(); }
		}
	}

	private cancelReveal(): void {
		for (const request of this.imports.values()) { request.reveal = false; }
	}

	private joinParentFolder(project: LaunchpadProject): WorkbenchCatalogue | undefined {
		const uri = project.managed && project.parentUri;
		const folder = uri && this.projects.get(uri);
		if (!uri || !folder || !workbenchEntries(folder).some(entry => entry.type === 'folder')) { return; }
		// Choosing an instance already answers the folder's first-open prompt.
		this.actions.storage.remove(this.folderPromptKey(folder), StorageScope.PROFILE);
		const source = this.sources.get('folder')!;
		if (source.isJoined(uri, folder)) { return; }
		source.setJoined(uri, folder, undefined, true);
		return source;
	}

	private applyImports(): void {
		if (!this.visible) { return; }
		const changed = new Set<WorkbenchCatalogue>();
		const now = Date.now();
		let retry = Infinity;
		for (const [uri, request] of this.imports) {
			const project = this.projects.get(uri);
			const age = now - request.added;
			// A native history event can precede both the manifest and the account's managed Bot catalogue.
			if (!project || !project.artwork && !project.managed && !project.entries?.length && !project.projectType) {
				if (age < 60000) { retry = Math.min(retry, 60000 - age); continue; }
				this.imports.delete(uri);
				if (request.reveal) {
					this.notifications.warn(this.t('Could not find this project in the library.', '未能在仓库中找到这个项目。'));
					this.load.schedule();
				}
				continue;
			}
			this.imports.delete(uri);
			const entries = workbenchEntries(project);
			const entry = entries.find(e => e.primary) ?? entries[0];
			if (!entry) { continue; }
			const source = this.sources.get(entry.type)!;
			const parent = this.joinParentFolder(project);
			if (parent) { changed.add(parent); }
			if (!source.isJoined(uri, project, entry.entryId)) {
				source.setJoined(uri, project, entry.entryId, true);
				if (entry.type === 'folder' && this.folderBotsAvailable) {
					// Batch imports can be opened individually, even after restarting Studio.
					this.actions.storage.store(this.folderPromptKey(project), true, StorageScope.PROFILE, StorageTarget.MACHINE);
				}
				changed.add(source);
			}
			if (request.reveal && this.contentVisible) {
				this.pending = { kind: entry.type, uri, entryId: entry.entryId };
			}
		}
		if (retry < Infinity) { this.retryImports.schedule(retry); }
		else { this.retryImports.cancel(); }
		for (const source of changed) { this.updateTargets(source); }
		if (changed.size) { this.membershipChanged(); }
		if (changed.size || this.pending) { this.load.schedule(); }
	}

	private readonly load = this._register(new RunOnceScheduler(() => {
		if (!this.visible) { return; }
		const refreshAll = this.refreshAll;
		this.refreshAll = false;
		// Start I/O before laying out the sidebar. Metadata-only updates can reuse completed catalogues.
		for (const source of this.sources.values()) {
			if (!source.refreshing && (refreshAll || !source.loaded || source.failed)) { this.refresh(source); }
		}
		this.reconcile();
	}, 0));

	private updateTargets(source: WorkbenchCatalogue): void {
		source.update([...this.projects].flatMap(([uri, project]) => workbenchEntries(project)
			.filter(entry => entry.type === source.kind && (source.isJoined(uri, project, entry.entryId) || this.temporary.has(this.temporaryKey(uri, project, entry))))
			.map(entry => ({ uri, projectId: project.projectId, entryId: entry.entryId }))));
	}

	isJoined(project: LaunchpadProject, entry: WorkbenchEntry): boolean {
		const uri = this.actions.localUri(project);
		return !!uri && !!this.sources.get(entry.type)?.isJoined(uri, project, entry.entryId);
	}

	actionLabel(project: LaunchpadProject, entry: WorkbenchEntry): string {
		if (!this.isJoined(project, entry)) { return this.addLabel; }
		return entry.type === 'folder' ? this.t('Browse folder', '浏览文件夹') : workbenchLabels(entry.type, this.t).open;
	}

	entryGlyph(kind: EntryKind): string { return kind === 'folder' ? 'folder' : entryWorkbenches[kind].glyph; }

	private temporaryKey(uri: string, project: LaunchpadProject, entry: WorkbenchEntry): string {
		return JSON.stringify([uri, project.projectId, entry.type, entry.entryId]);
	}

	private navigate(from: Selection, navigation: EntryNavigation): Promise<number | undefined> | undefined {
		const group = this.groups.find(g => g.key === from.key && g.uris.includes(from.uri));
		const project = this.projects.get(from.uri);
		const kind = navigation.runId ? 'workflow' : navigation.conversationId ? 'bot' : 'kanban';
		const entry = project && workbenchEntries(project).find(item => item.type === kind && item.entryId === navigation.entryId);
		if (!project || !entry || !group || group.projectId !== navigation.projectId) { return undefined; }
		this.back = { group, uri: from.uri, id: from.id };
		return new Promise(resolve => {
			const timer = mainWindow.setTimeout(() => {
				if (this.pending?.navigation === navigation) { this.pending = undefined; this.empty(); }
				resolve(undefined);
			}, 30000);
			this.openTemporary(project, entry, navigation, result => { mainWindow.clearTimeout(timer); resolve(result); });
		});
	}

	openTemporary(project: LaunchpadProject, entry: WorkbenchEntry, navigation?: EntryNavigation, complete?: (result?: number) => void): void {
		const uri = this.actions.localUri(project);
		const current = uri && this.projects.get(uri);
		if (!this.visible || !uri || !current || current.projectId !== project.projectId ||
			!workbenchEntries(current).some(item => item.type === entry.type && item.entryId === entry.entryId)) { complete?.(); return; }
		const source = this.sources.get(entry.type)!;
		if (!source.isJoined(uri, current, entry.entryId)) {
			this.temporary.add(this.temporaryKey(uri, current, entry));
			this.updateTargets(source);
		}
		this.cancelReveal();
		this.pending?.complete?.();
		this.pending = { kind: entry.type, uri, entryId: entry.entryId, navigation, complete };
		this.expansion.set('entries:' + uri, true);
		if (source.loaded && !source.failed && !navigation) { this.reconcile(); }
		else { this.beginSwitch(); this.refresh(source); }
	}

	joinAndReveal(project: LaunchpadProject, entry: WorkbenchEntry, newTask = false): void {
		const uri = this.actions.localUri(project);
		const current = uri && this.projects.get(uri);
		const { type: kind, entryId } = entry;
		if (!this.visible || !uri || !current || current.projectId !== project.projectId ||
			!workbenchEntries(current).some(e => e.type === kind && e.entryId === entryId)) { return; }
		const source = this.sources.get(kind)!;
		this.cancelReveal();
		this.temporary.delete(this.temporaryKey(uri, current, entry));
		this.pending = { kind, uri, entryId, newTask };
		const parent = this.joinParentFolder(current);
		if (parent) { this.updateTargets(parent); }
		const added = !source.isJoined(uri, current, entryId);
		if (added) {
			source.setJoined(uri, current, entryId, true);
			this.updateTargets(source);
		}
		if (parent || added) { this.membershipChanged(); }
		if (source.loaded && !source.failed) { this.reconcile(); }
		else {
			if (!this.load.isScheduled()) { this.refresh(source); }
			this.beginSwitch();
		}
	}

	refreshActivity(): void {
		for (const source of this.sources.values()) {
			if (hasHistory(source.kind)) { this.refresh(source); }
		}
	}

	private refresh(source: WorkbenchCatalogue): void {
		if (!this.visible || this._store.isDisposed) { return; }
		const navigation = this.navigation;
		const protectedIds = [...this.frames.keys()].flatMap(target => target.kind === source.kind && !target.standby && target.id ? [target.id] : []);
		// The selected conversation is still open for archive purposes between runtimes.
		const waiting = this.selected;
		if (waiting?.waitingForInstall && waiting.kind === source.kind && waiting.id && !this.frames.has(waiting)) { protectedIds.push(waiting.id); }
		void source.refresh(this.commands, changed => {
			if (!this.visible || this._store.isDisposed || this.sources.get(source.kind) !== source) { return; }
			if (!source.failed) { this.trimFrames(navigation); }
			if (changed) { this.commandCenter.update(); }
			if (changed || this.pending?.kind === source.kind || (this.selected?.waitingForInstall && this.selected.kind === source.kind)) { this.reconcile(source); }
		}, protectedIds);
	}

	private get selectionKey(): string { return 'studio.launchpad.selection:' + JSON.stringify(this.owner); }

	private remember(target: Selection, group: Group): void {
		if (this.selected !== target || target.pending || this._store.isDisposed || !this.sources.get(group.kind)?.isJoined(target.uri, this.projects.get(target.uri)!, this.projects.get(target.uri)?.entries?.length ? group.entryId : undefined)) { return; }
		const selection: WorkbenchLocation = { kind: target.kind, uri: target.uri, projectId: group.projectId, entryId: group.entryId, id: target.id, shortcut: target.shortcut };
		const value = JSON.stringify(selection);
		if (this.actions.storage.get(this.selectionKey, StorageScope.PROFILE) === value) { return; }
		this.actions.storage.store(this.selectionKey, value, StorageScope.PROFILE, StorageTarget.MACHINE);
		this.persist.schedule();
	}

	private saveSnapshot(): void {
		if (this.scope && !this.suspended && !this.incomplete && this.loaded && ![...this.sources.values()].some(s => s.failed)) {
			const copies = this.copies().filter(copy => !this.temporary.has(this.temporaryKey(copy.hostUri, copy, { type: copy.group.kind, entryId: copy.group.entryId, name: copy.name })));
			const variants = libraryVariants(copies, this.t);
			writeWorkbenchSnapshot(this.actions.storage, this.scope, copies.map(copy => {
				const variant = variants.get(copy.uri);
				const project = this.projects.get(copy.hostUri)!;
				const entries = workbenchEntries(project);
				const aggregate = !copy.managed && entries.length > 1 && !copy.pinnedAt ? {
					name: project.name.slice(0, 160),
					available: entries.filter(item => !this.isJoined(project, item)).slice(0, 64).map(item => item.name.slice(0, 160)),
				} : undefined;
				return { ...copy, aggregate, name: aggregate ? (copy.entries?.[0]?.name ?? copy.name) : [copy.name, variant?.edition, variant?.location].filter(Boolean).join(' · ') };
			}), this.selected);
		}
	}

	override dispose(): void {
		if (this.persist.isScheduled()) { this.saveSnapshot(); }
		super.dispose();
	}

	private previewAction(item: PreviewEntry, id?: string, shortcut = false): void {
		if (!this.preview.includes(item)) { return; }
		this.showProjectArea();
		this.cancelReveal();
		this.pending = undefined;
		this.leaveProject();
		this.restoring = true;
		this.intent = { kind: item.kind, uri: item.uri, projectId: item.projectId, entryId: item.entryId, id, shortcut };
		this.showTransition(item.kind, item.name, item.avatarUrl);
		this.reconcile();
	}

	private renderPreview(): void {
		const t = this.t;
		const target = this.home.element.hidden ? this.previewTarget : undefined;
		this.updateCurrentName(this.home.element.hidden ? target?.name : undefined, true);
		const updateSelection = () => {
			const selected = target ? this.preview.indexOf(target) : -1;
			const location = this.intent ?? this.selected ?? target;
			const id = location?.id;
			const shortcut = !!location?.shortcut || !!target?.history.find(chat => chat.id === id)?.pinnedAt;
			for (const row of this.tree.querySelectorAll<HTMLElement>('[data-preview-index]')) {
				const current = Number(row.dataset.previewIndex) === selected && row.dataset.previewId === id
					&& row.hasAttribute('data-preview-shortcut') === shortcut;
				if (row.dataset.previewId) { row.setAttribute('aria-current', String(current)); }
				else if (current) { row.setAttribute('aria-current', 'page'); }
				else { row.removeAttribute('aria-current'); }
			}
		};
		if (this.previewRendered) { updateSelection(); return; }
		this.previewRendered = true;
		const rows = this.preview;
		const history = rows.flatMap(item => item.history.map(chat => ({ item, chat })));
		const recent = history.filter(({ chat }) => !chat.pinnedAt)
			.sort((a, b) => b.chat.updatedAt - a.chat.updatedAt);
		const nodes = document.createDocumentFragment();
		const project = (item: PreviewEntry): LaunchpadProject => ({
			name: item.name, uri: item.uri, path: item.managed ? t('Bot instance', 'Bot 分身') : '', kind: 'folder',
			managed: item.managed, avatarUrl: item.avatarUrl, projectType: item.kind === 'folder' ? undefined : item.kind,
		});
		const section = (key: string, title: string, items: HTMLElement[]) => {
			if (!items.length) { return; }
			const section = LaunchpadLibrary.section(key, title, items, this.expansion, false, 'lp-workbench-');
			section.querySelector('.lp-section-toggle')?.classList.add('lp-preview-caption');
			nodes.append(section);
		};
		const positions = new Map(rows.map((item, index) => [item, index]));
		const entry = (item: PreviewEntry) => {
			const line = element('div', 'lp-index-line');
			const row = LaunchpadLibrary.indexRow(project(item), t, item.workbenchPinnedAt ? 'shortcut' : 'root', () => this.previewAction(item), { showType: false });
			row.classList.add('lp-preview-row');
			row.dataset.previewIndex = String(positions.get(item));
			line.append(row);
			if (item.selected && !item.shortcut && hasHistory(item.kind) && item.history.length) {
				const records = item.history.filter(chat => !chat.pinnedAt);
				if (!records.length) { return line; }
				const history = element('div', 'lp-chat-history');
				history.append(...this.historyRows(historyKey(item, item.uri), records, chat => {
					const link = button('', '', () => this.previewAction(item, chat.id), 'lp-chat-link lp-preview-record');
					link.dataset.previewIndex = row.dataset.previewIndex;
					link.dataset.previewId = chat.id;
					const title = element('span', 'lp-chat-text');
					title.append(element('span', '', chat.title || item.name));
					link.append(title);
					renderHistoryResult(link, chat.result, t);
					const entry = createHistoryRow(link, title);
					entry.classList.add('lp-chat-row');
					return entry;
				}));
				line.append(history);
			}
			return line;
		};
		const shortcut = ({ item, chat }: typeof history[number]) => {
			const open = button('', '', () => this.previewAction(item, chat.id, true), 'lp-chat-link lp-preview-row');
			open.dataset.previewIndex = String(positions.get(item));
			open.dataset.previewId = chat.id;
			open.dataset.previewShortcut = 'true';
			const title = chat.title || item.name;
			const text = element('span', 'lp-chat-text');
			text.append(element('span', '', title));
			open.append(projectMark(project(item)), text);
			if (chat.pinnedAt) {
				text.append(element('small', '', item.name));
				renderHistoryResult(open, chat.result, t);
			} else {
				const details = [item.name, historyResult(chat.result, t)].filter(Boolean).join(' · ');
				open.title = `${title} · ${details}`;
				open.setAttribute('aria-description', details);
			}
			const row = createHistoryRow(open, text);
			row.classList.add('lp-chat-row');
			return row;
		};
		section('pinned-chats', t('Pinned history', '已固定记录'), history.filter(i => i.chat.pinnedAt).sort((a, b) => b.chat.pinnedAt! - a.chat.pinnedAt!).map(shortcut));
		section('pinned', t('Pinned projects', '已固定项目'), rows.filter(row => row.workbenchPinnedAt).sort((a, b) => b.workbenchPinnedAt! - a.workbenchPinnedAt!).map(entry));
		const entries: HTMLElement[] = [];
		const aggregates = new Set<string>();
		for (const item of rows) {
			if (!item.aggregate || aggregates.has(item.uri)) { continue; }
			aggregates.add(item.uri);
			const branch = element('div', 'lp-index-branch');
			const header = element('div', 'lp-index-header');
			const title = button('', '', () => { children.hidden = !children.hidden; }, 'lp-variants-toggle');
			title.append(icon('chevron-down'), projectMark(project(item)), element('span', 'lp-project-name lp-ellipsis', item.aggregate.name));
			header.append(title);
			const children = element('div', 'lp-index-children');
			children.append(...rows.filter(row => row.uri === item.uri && row.aggregate).map(entry));
			for (const name of item.aggregate.available) { children.append(element('span', 'lp-entry-available', name)); }
			branch.append(header, children); entries.push(branch);
		}
		entries.push(...rows.filter(row => !row.workbenchPinnedAt && !row.aggregate).map(entry));
		section('projects', t('Workbench projects', '工作台项目'), entries);
		section('recent', t('Recents', '最近'), this.historyRows('recent', recent, shortcut));
		this.tree.replaceChildren(nodes);
		updateSelection();
	}

	private showInstallation(target: Selection): boolean {
		const installation = storeInstallation(target.uri);
		if (!installation) { return false; }
		target.waitingForInstall = true;
		target.pending = undefined;
		this.frames.get(target)?.setVisible(false);
		this.updateToolsToggle();
		const version = installation.version;
		const message = version ? this.t(`Installing update v${version}…`, `正在安装更新 v${version}…`) : this.t('Installing update…', '正在安装更新…');
		this.showProjectTransition(target.uri, target.kind, this.groups.find(group => group.key === target.key)?.entryId, message);
		return true;
	}

	private showProjectTransition(uri: string, kind: EntryKind, entryId?: string, message?: string): void {
		const project = this.projects.get(uri);
		if (!project) { this.showTransition(kind, basename(URI.parse(uri)), undefined, message); return; }
		const avatar = project.entries?.find(e => e.type === kind && e.entryId === entryId)?.avatarUrl ?? project.avatarUrl;
		this.showTransition(kind, this.entryName(project, kind, entryId), avatar, message);
	}

	private showTransition(kind?: EntryKind, name?: string, avatarUrl?: string, message?: string): void {
		const t = this.t;
		const title = name || 'SteamHarness Studio';
		const status = kind === 'bot' ? t('Opening conversation…', '正在打开对话…')
			: kind === 'workflow' ? t('Opening workflow…', '正在打开工作流…')
			: kind === 'kanban' ? t('Opening board…', '正在打开看板…')
			: kind === 'folder' ? t('Opening folder…', '正在打开文件夹…')
			: name ? t('Opening project…', '正在打开项目…') : t('Restoring workbench…', '正在恢复工作台…');
		const source = kind ? projectAvatarSource(avatarUrl, kind) : STEAMHARNESS_ICON_DATA_URI;
		const transition = this.transition.update(title, message ?? status, source ?? kind ?? 'folder',
			() => projectMark({ name: title, uri: '', path: '', kind: 'folder', avatarUrl: source, projectType: kind }));
		if (this.placeholder.firstChild !== transition) { this.placeholder.replaceChildren(transition); }
		this.placeholder.hidden = false;
	}

	private restore(groups: Group[]): boolean {
		if (!this.restoring && !this.intent) { return false; }
		const explicit = !!this.intent?.id;
		const saved = this.intent ?? this.actions.storage.getObject<WorkbenchLocation>(this.selectionKey, StorageScope.PROFILE);
		if (!saved) { return false; }
		const group = groups.find(g => g.kind === saved.kind && !g.unavailable && g.uris.includes(saved.uri)
			&& g.projectId === saved.projectId && g.entryId === saved.entryId);
		const chat = group?.sessions.find(item => item.id === saved.id);
		if (!group || !this.sources.get(group.kind)?.loaded || saved.id && !chat) { return false; }
		this.intent = undefined;
		void this.open(group, saved.uri, chat, undefined, saved.shortcut, explicit);
		return true;
	}

	/** A replacement can temporarily remove an entry. Never fall back to another copy or the latest chat. */
	private resumeInstallation(target: Selection, refreshed?: WorkbenchCatalogue): void {
		const source = this.sources.get(target.kind)!;
		if (!this.contentVisible || storeInstallation(target.uri) || !source.loaded || (source.refreshing && refreshed !== source)) { return; }
		const group = source.groups.find(g => g.key === target.key && g.uris.includes(target.uri));
		if (!group || group.unavailable || !this.projects.has(target.uri) || source.failed) {
			if ((!this.incomplete || source.failed) && target.kind !== 'folder') {
				this.showRetry(workbenchLabels(target.kind, this.t).failed, () => {
					this.refresh(source);
					if (source.refreshing) { this.showProjectTransition(target.uri, target.kind, group?.entryId); }
				});
			}
			return;
		}
		target.waitingForInstall = false;
		this.showProjectTransition(target.uri, target.kind, group.entryId);
		const frame = this.frames.get(target);
		if (frame) {
			// The installer can stop before closing the runtime (e.g. unsaved files).
			frame.setVisible(true);
			this.placeholder.hidden = frame.connected;
		} else {
			if (target.kind === 'workflow' && target.id) { target.pending = { action: 'open', id: target.id }; }
			this.mount(target, group);
		}
		this.render();
	}

	private reconcile(refreshed?: WorkbenchCatalogue): void {
		if (this.selected?.waitingForInstall && !this.intent && !this.pending) {
			this.resumeInstallation(this.selected, refreshed);
			return;
		}
		const groups = this.groups;
		// Opening a verified entry and replacing the sidebar have different readiness requirements.
		// A folder, for instance, is ready before the Bot and Workflow providers have replied.
		if (this.preview.length && this.visible) {
			if (this.loaded && !this.incomplete) {
				this.preview = [];
				this.fallback.cancel();
			} else if (!this.fallback.isScheduled()) { this.fallback.schedule(); }
		}
		if (this.visible && this.loaded && !this.incomplete && this.scope) { this.persist.schedule(); }
		if (this.visible && this.loaded && !this.prepare.isScheduled()) { this.prepare.schedule(); }
		for (const target of this.frames.keys()) {
			if (!groups.some(g => g.key === target.key && g.uris.includes(target.uri))) { this.frames.deleteAndDispose(target); }
		}
		if (this.selected && !groups.some(g => g.key === this.selected?.key && g.uris.includes(this.selected.uri))) {
			this.navigation++; this.selected = undefined;
		}
		if (this.intent && this.contentVisible && !this.pending && this.selected) {
			if (this.restore(groups)) { return; }
			if (!this.preview.length) { this.intent = undefined; }
		}
		const target = this.pending;
		if (target) {
			const source = this.sources.get(target.kind)!;
			if (target.navigation && (!refreshed || refreshed !== source)) { this.render(); return; }
			if (source.failed && target.navigation) {
				this.pending = undefined; target.complete?.(); this.empty(); return;
			}
			if (source.loaded && !source.failed) {
				this.pending = undefined;
				const group = source.groups.find(g => g.uris.includes(target.uri) && (!target.entryId || g.entryId === target.entryId));
				if (group && !group.unavailable) {
					if (target.navigation) {
						const nav = target.navigation;
						const id = nav.runId ?? nav.conversationId;
						const chat = id && group.sessions.find(item => item.id === id && !item.im && (!item.executingUri || item.executingUri === target.uri));
						if (group.projectId !== nav.projectId || id && !chat) { target.complete?.(); this.empty(); return; }
						void this.open(group, target.uri, chat || undefined, undefined, false, true).then(async () => {
							const active = this.selected;
							const frame = active && this.frames.get(active);
							const ok = active?.key === group.key && active.uri === target.uri && frame instanceof BotChatFrame && await frame.navigate(nav);
							target.complete?.(ok && this.selected === active ? 1 : undefined);
						}).catch(() => target.complete?.());
						return;
					}
					this.selectEntry(group, target.uri, target.newTask); return;
				}
				target.complete?.();
				if (target.kind !== 'folder') { this.notifications.warn(workbenchLabels(target.kind, this.t).check); }
			}
		} else if (!this.selected && (this.home.element.hidden || this.intent) && this.contentVisible && ![...this.imports.values()].some(request => request.reveal)) {
			if (this.restore(groups)) { return; }
			if (this.restoring && !this.fallback.isScheduled()) { this.fallback.schedule(); }
			if (!this.loaded || this.incomplete && this.restoring && (this.intent || this.actions.storage.get(this.selectionKey, StorageScope.PROFILE))) {
				this.render(); this.empty(); return;
			}
			this.restoring = false;
			this.intent = undefined;
			this.preview = [];
			const latest = latestChat(groups);
			if (latest) {
				const { group, chat } = latest;
				const uri = group.uris.reduce((a, b) => (this.projects.get(b)?.lastOpened ?? 0) > (this.projects.get(a)?.lastOpened ?? 0) ? b : a);
				void this.open(group, uri, chat, undefined, false, false);
				return;
			}
			const first = this.copies().find(copy => !hasHistory(copy.group.kind) && !copy.group.unavailable);
			if (first) { this.selectEntry(first.group, first.hostUri); return; }
		}
		this.render();
		if (!this.selected) { this.empty(); }
	}

	private entryName(project: LaunchpadProject, kind: EntryKind, entryId?: string, showSingleEntry = false): string {
		const entry = project.entries?.find(e => e.entryId === entryId && e.type === kind);
		if (!entry || project.managed || !showSingleEntry && project.entries?.length === 1) { return project.name; }
		const name = entry.name.trim() && entry.name.trim() !== project.name.trim() ? `${project.name} · ${entry.name}` : project.name;
		const duplicate = project.entries?.some(e => e.entryId !== entryId && e.name === entry.name);
		return duplicate ? `${name} · ${entryId}` : name;
	}

	private empty(): void {
		if (!this.home.element.hidden) { return; }
		this.placeholder.hidden = false;
		if (this.pending) {
			const { kind, uri, entryId } = this.pending;
			const source = this.sources.get(kind)!;
			if (kind !== 'folder' && source.failed) {
				this.showRetry(workbenchLabels(kind, this.t).failed, () => {
					this.showProjectTransition(uri, kind, entryId);
					this.refresh(source);
				});
			} else { this.showProjectTransition(uri, kind, entryId); }
			return;
		}
		for (const [uri, request] of this.imports) {
			if (request.reveal) { this.showTransition(undefined, this.projects.get(uri)?.name || basename(URI.parse(uri))); return; }
		}
		if (!this.visible || !this.loaded || this.restoring && (this.incomplete || this.preview.length)) {
			if (this.visible && !this.loaded && !this.intent && !this.preview.length && this.projects.size) {
				if (this.placeholder.querySelector('.lp-chat-choices')) { return; }
				if (!this.offerChoices.isScheduled()) { this.offerChoices.schedule(); }
			}
			const item = this.previewTarget;
			this.showTransition(item?.kind, item?.name, item?.avatarUrl);
			return;
		}
		this.offerChoices.cancel();
		this.showChoices();
	}

	private leaveProject(): void {
		this.offerChoices.cancel();
		this.intent = undefined;
		this.restoring = false;
		this.navigation++;
		if (this.selected) { this.park(this.selected); this.selected = undefined; }
		this.updateToolsToggle();
	}

	// Hide the old page as soon as an explicit switch needs to wait for metadata or history.
	private beginSwitch(): void {
		this.showProjectArea();
		this.leaveProject();
		this.render();
		this.empty();
	}

	showHome(newTask = false): void {
		this.activate();
		this.cancelReveal();
		this.pending = undefined;
		this.leaveProject();
		this.newTask = newTask;
		this.area.hidden = true;
		this.home.element.hidden = false;
		this.home.element.scrollTop = 0;
		this.updateHomeButton();
		this.render();
	}

	private updateHomeButton(): void {
		if (this.contentVisible && !this.home.element.hidden) { this.homeButton.setAttribute('aria-current', 'page'); }
		else { this.homeButton.removeAttribute('aria-current'); }
	}

	private renderHome(): void {
		const projects = this.projectEntries(true);
		const variants = libraryVariants(projects, this.t);
		const items: WorkbenchHomeItem[] = [];
		for (const project of projects) {
			const { type, entryId } = project.entry;
			const source = this.sources.get(type)!;
			const uri = this.actions.localUri(project)!;
			const blocked = source.blocked.some(item => item.uri === uri && (!item.entryId || item.entryId === entryId));
			const location = variants.get(project.uri)?.location;
			const detail = [typeLabel(type, this.t), project.builtin ? this.t('Built-in', '内置项目') : project.distribution && edition(project, this.t),
				displayVersion(project.version), location || (!project.builtin && project.path)].filter(Boolean).join(' · ');
			items.push({
				project, detail, blocked, key: JSON.stringify([project.uri, project.projectId, type, entryId]), pinnedAt: source.pinnedAt(uri, project, entryId),
				bindMenu: row => this.bindProjectMenu(row, type, uri, entryId),
				open: () => {
					if (this.sources.get(type) !== source || !this.contentVisible || this.home.element.hidden || !this.isJoined(project, project.entry)) { return; }
					if (blocked) { this.actions.workspace(project, entryId); return; }
					this.joinAndReveal(project, project.entry, this.newTask);
				},
			});
		}
		this.home.update(items.sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0)), this.newTask, !this.suspended, this.incomplete);
	}

	private showChoices(): void {
		this.placeholder.replaceChildren(element('h2', '', this.t('Choose a project', '选择项目')), this.projectChoices());
	}

	/** The home screen and Library picker use the same metadata, even before history is ready. */
	private projectEntries(joined: boolean) {
		return [...this.projects.values()].flatMap(project => workbenchEntries(project).flatMap(entry => {
			if (this.isJoined(project, entry) !== joined) { return []; }
			const item = project.entries?.find(e => e.type === entry.type && e.entryId === entry.entryId);
			return [{ ...project, projectType: entry.type, entry, entries: item ? [item] : undefined,
				name: this.entryName(project, entry.type, entry.entryId, !joined), avatarUrl: item?.avatarUrl ?? project.avatarUrl }];
		}));
	}

	async searchMessages(query: string): Promise<readonly HistoryHit[]> {
		if (query && (!this.visible || !this.sources.get('bot')?.groups.some(group => group.sessions.length))) { return []; }
		return await this.commands.executeCommand<HistoryHit[]>('studio.internalSearchBotChats', this.owner, query).catch(() => undefined) ?? [];
	}

	searchOptions(query: string, hits: readonly HistoryHit[]) {
		const actions: LaunchpadSearchOption[] = [], options: LaunchpadSearchOption[] = [];
		if (!this.visible || this.suspended) { return { actions, options }; }
		const t = this.t, membership = this.sources;
		const copies = this.copies().filter(copy => !copy.group.unavailable);
		const current = (copy: EntryCopy) => this.visible && this.sources === membership
			? this.sources.get(copy.group.kind)?.groups.find(g => g.key === copy.group.key && !g.unavailable && g.uris.includes(copy.hostUri)) : undefined;
		if (!query) {
			const start = (copy: EntryCopy) => {
				const group = current(copy);
				if (group) { void this.open(group, copy.hostUri, undefined, 'new'); }
			};
			for (const kind of ['bot', 'workflow'] as const) {
				const entries = copies.filter(copy => copy.group.kind === kind);
				if (!entries.length) { continue; }
				const selected = entries.find(copy => this.isSelected(copy)) ?? (entries.length === 1 ? entries[0] : undefined);
				const workflow = kind === 'workflow';
				actions.push({ id: workflow ? 'new-run' : 'new-chat', label: newTaskLabel(kind, t)!, description: selected?.name, glyph: 'new-session', run: () => {
					if (selected) { start(selected); return; }
					this.commandCenter.show(false, {
						origin: this.addButton,
						placeholder: workflow ? t('Choose a workflow', '选择工作流') : t('Choose a Bot', '选择 Bot'),
						empty: workflow ? t('No available workflows', '暂无可用的工作流') : t('No available Bots', '暂无可用的 Bot'),
						options: () => entries.map(copy => ({ id: this.entryKey(copy.group, copy.hostUri), label: copy.name, description: copy.path,
							glyph: workflow ? this.entryGlyph(kind) : studioBotIcon, avatarUrl: copy.avatarUrl, run: () => start(copy) })),
					});
				} });
			}
		}
		const needle = query.toLocaleLowerCase();
		const excerpts = new Map(hits.map(hit => [JSON.stringify([hit.key, hit.id]), hit.excerpt]));
		const history = [...this.historyCopies(copies)].sort(([a], [b]) => b.updatedAt - a.updatedAt);
		const chats: LaunchpadSearchOption[] = [], runs: LaunchpadSearchOption[] = [];
		for (const [chat, copy] of history) {
			const workflow = copy.group.kind === 'workflow';
			const label = chat.title || (workflow ? t('Untitled run', '未命名运行') : t('New conversation', '新建对话'));
			const id = JSON.stringify([copy.group.historyKey, chat.id]);
			const detail = excerpts.get(id);
			if (query && !detail && ![label, copy.name, chat.id, copy.group.entryId].some(value => value.toLocaleLowerCase().includes(needle))) { continue; }
			const results = workflow ? runs : chats;
			if (!query && results.length >= 5) { continue; }
			results.push({ id: JSON.stringify([copy.group.key, chat.id, copy.hostUri]), label, glyph: workflow ? 'history' : 'comment',
				section: workflow ? t('Workflow runs', '工作流运行记录') : t('Chats', '对话'), description: copy.name, detail, alwaysShow: true,
				run: () => {
					const group = current(copy), record = group?.sessions.find(s => s.id === chat.id);
					if (group && record) { void this.open(group, copy.hostUri, record, undefined, false, true); }
				},
			});
		}
		options.push(...chats, ...runs);
		for (const copy of copies) {
			const entry = copy.entries?.[0];
			const description = [entry && !copy.name.includes(entry.name) ? entry.name : undefined, copy.path].filter(Boolean).join(' · ');
			options.push({ id: this.entryKey(copy.group, copy.hostUri), section: t('Workbench projects', '工作台项目'),
				label: copy.name, description, glyph: this.entryGlyph(copy.group.kind), avatarUrl: projectAvatarSource(copy.avatarUrl, copy.projectType),
				alwaysShow: !!query && [copy.group.entryId, copy.group.kind, typeLabel(copy.group.kind, t), copy.projectId, copy.version, edition(copy, t)].some(value => value?.toLocaleLowerCase().includes(needle)),
				run: () => { const group = current(copy); if (group) { this.selectEntry(group, copy.hostUri); } },
			});
		}
		for (const source of this.sources.values()) {
			for (const blocked of source.blocked) {
				const project = this.projects.get(blocked.uri);
				if (!project) { continue; }
				options.push({ id: JSON.stringify(['blocked', source.kind, blocked.uri, blocked.entryId]), glyph: 'lock',
					section: t('Workbench projects', '工作台项目'), label: this.entryName(project, source.kind, blocked.entryId), description: project.path,
					run: () => { if (this.sources === membership && source.blocked.includes(blocked)) { this.actions.workspace(project, blocked.entryId); } },
				});
			}
		}
		return { actions, options };
	}

	showAdd(origin = this.addButton): void {
		if (!this.visible || this._store.isDisposed) { return; }
		const membership = this.sources, t = this.t;
		const newTask = this.contentVisible && this.newTask;
		this.commandCenter.show(false, {
			origin,
			placeholder: t('Add a project or folder by name or path', '按名称或路径添加项目或文件夹'), empty: t('No projects to add', '暂无可加入的项目'),
			options: () => this.projectEntries(false).map(project => ({
				id: JSON.stringify([project.entry.type, project.uri, project.projectId, project.entry.entryId]), label: project.name,
				description: [typeLabel(project.entry.type, t), project.builtin ? t('Built-in', '内置项目') : project.distribution && edition(project, t), displayVersion(project.version), project.path].filter(Boolean).join(' · '),
				glyph: this.entryGlyph(project.entry.type), avatarUrl: projectAvatarSource(project.avatarUrl, project.entry.type),
				run: () => { if (this.sources === membership && !this.isJoined(project, project.entry)) { this.joinAndReveal(project, project.entry, newTask); } },
			})),
		});
	}

	private projectChoices(): HTMLElement {
		const t = this.t, membership = this.sources;
		const choices = element('div', 'lp-chat-choices');
		const list = element('div', 'lp-chat-options lp-index lp-scroll');
		const joined = this.copies().filter(copy => !copy.group.unavailable);
		const candidates = this.projectEntries(false);
		const variants = libraryVariants([...joined, ...candidates], t);
		const section = <P extends LaunchpadProject>(label: string, projects: P[], joining: boolean, select: (project: P) => void) => {
			let first = true;
			for (const project of projects) {
				const location = variants.get(project.uri)?.location;
				const detail = [typeLabel(project.projectType, t), project.builtin ? t('Built-in', '内置项目') : project.managed ? project.path : project.distribution && edition(project, t), displayVersion(project.version), location].filter(Boolean).join(' · ');
				if (first) { list.append(element('small', 'lp-chat-option-heading', label)); }
				first = false;
				const row = button('', '', () => {
					if (this.sources !== membership || !this.visible || !row.isConnected) { return; }
					select(project);
				}, 'lp-index-row');
				const caption = element('span', 'lp-chat-option-caption');
				caption.append(element('span', 'lp-ellipsis', project.name), element('small', 'lp-ellipsis', detail));
				row.append(projectMark(project), caption, joining ? element('span', 'lp-chat-join', t('Add', '加入')) : icon('chevron-right'));
				row.title = [project.name, detail, project.path].filter(Boolean).join('\n');
				list.append(row);
			}
		};
		section(t('Added', '已加入'), joined, false, copy => this.selectEntry(copy.group, copy.hostUri));
		section(t('Available', '可加入'), candidates, true, project => this.joinAndReveal(project, project.entry));
		if (!list.childElementCount) { list.append(element('p', 'lp-chat-none', t('No available projects or folders', '暂无可用的项目或文件夹'))); }
		choices.append(list);
		return choices;
	}

	/** Each leaf is a concrete runtime target, even if several leaves share the same history. */
	private copies(): EntryCopy[] {
		const copies: EntryCopy[] = [];
		const order = new Map([...this.projects.keys()].map((uri, index) => [uri, index]));
		for (const group of this.groups) {
			const uris = group.uris.filter(uri => order.has(uri)).sort((a, b) => order.get(a)! - order.get(b)!);
			if (!uris.length) { continue; }
			const name = this.entryName(this.projects.get(uris[0])!, group.kind, group.entryId);
			for (const hostUri of uris) {
				const project = this.projects.get(hostUri)!;
				const entry = project.entries?.find(e => e.type === group.kind && e.entryId === group.entryId);
				const pinnedAt = this.sources.get(group.kind)!.pinnedAt(hostUri, project, entry?.entryId);
				copies.push({ ...project, group, hostUri, name, pinnedAt,
					avatarUrl: entry?.avatarUrl ?? project.avatarUrl, projectType: group.kind === 'folder' ? undefined : group.kind, entries: entry ? [entry] : undefined, entryTypes: [group.kind] });
			}
		}
		return copies.sort((a, b) => order.get(a.hostUri)! - order.get(b.hostUri)!);
	}

	private historyCopies(copies: EntryCopy[]): Map<Chat, EntryCopy> {
		const selection = copies.find(p => this.isSelected(p));
		// Copies in one group share the same session objects, including their persisted pins.
		const shortcuts = new Map<Chat, EntryCopy>();
		for (const copy of copies) {
			if (copy.group.unavailable) { continue; }
			for (const chat of copy.group.sessions) {
				if (chat.executingUri && chat.executingUri !== copy.hostUri) { continue; }
				const previous = shortcuts.get(chat);
				if (!previous || copy === selection || previous !== selection && (copy.lastOpened ?? 0) > (previous.lastOpened ?? 0)) {
					shortcuts.set(chat, copy);
				}
			}
		}
		return shortcuts;
	}

	private isSelected(copy: EntryCopy): boolean {
		return this.selected?.key === copy.group.key && this.selected.uri === copy.hostUri;
	}

	async remove(expected: LaunchpadProject, kind: EntryKind, entryId?: string): Promise<void> {
		const uri = this.actions.localUri(expected);
		const source = this.sources.get(kind);
		if (!source || !uri) { return; }
		const currentProject = () => this.projects.get(uri);
		const stillJoined = () => {
			const current = currentProject();
			return this.visible && !this._store.isDisposed && this.sources.get(kind) === source
				&& !!current && current.projectId === expected.projectId && source.isJoined(uri, current, entryId);
		};
		const project = currentProject();
		if (!project || !stillJoined()) { return; }
		const name = this.entryName(project, kind, entryId);
		const confirmRemove = await this.picker.message({
			message: this.t(`Remove “${name}” from Workbench?`, `将「${name}」从工作台移除？`),
			detail: this.t('This removes only the Workbench entry, not the files on disk.', '仅从工作台移除，不会删除本机文件。'),
			buttons: [this.t('Remove', '移除'), this.t('Cancel', '取消')],
			cancelId: 1, defaultId: 1,
		});
		if (confirmRemove.response !== 0 || !stillJoined()) { return; }

		const findLive = () => {
			const group = source.groups.find(g => g.uris.includes(uri) && (!entryId || g.entryId === entryId));
			const targets = [...this.frames.keys()].filter(item => item.kind === kind && item.uri === uri && (group ? item.key === group.key : !entryId));
			const target = group && this.cached(group, uri);
			if (target && !targets.includes(target)) { targets.push(target); }
			return { group, targets };
		};
		const isRunning = ({ group, targets }: ReturnType<typeof findLive>) =>
			!!group?.sessions.some(s => active(s) && (!s.executingUri || s.executingUri === uri))
			|| targets.some(item => {
				const frame = this.frames.get(item);
				return frame instanceof BotChatFrame && frame.running;
			});

		let live = findLive();
		if (!isRunning(live)) {
			// Best-effort draft save on connected frames; a flush receipt can also reveal a run that just started.
			for (const item of live.targets) {
				const frame = this.frames.get(item);
				if (frame instanceof BotChatFrame && frame.connected) {
					await frame.flush().catch(() => false);
					if (!stillJoined()) { return; }
				}
			}
			live = findLive();
		}
		if (isRunning(live)) {
			const confirmClose = await this.picker.message({
				message: this.t(`“${name}” has running tasks. Close and remove it from Workbench?`, `「${name}」有正在运行中的任务，确认关闭并从工作台移除？`),
				detail: this.t('Active Workbench views will be closed before removing. Files on disk will not be deleted.', '确认后将先关闭工作台中的运行视图再移除，不会删除本机文件。'),
				buttons: [this.t('Close and remove', '关闭并移除'), this.t('Cancel', '取消')],
				cancelId: 1, defaultId: 1,
			});
			if (confirmClose.response !== 0 || !stillJoined()) { return; }
			live = findLive();
		}

		const latest = currentProject()!;
		for (const item of live.targets) {
			this.frames.deleteAndDispose(item);
			if (this.selected === item) { this.selected = undefined; this.navigation++; }
		}
		if (this.selected && this.selected.kind === kind && this.selected.uri === uri && (live.group ? this.selected.key === live.group.key : !entryId)) {
			this.selected = undefined; this.navigation++;
		}
		source.setJoined(uri, latest, entryId, false);
		if (kind === 'folder') { this.actions.storage.remove(this.folderPromptKey(latest), StorageScope.PROFILE); }
		if (this.pending?.uri === uri && this.pending.kind === kind && this.pending.entryId === entryId) { this.pending = undefined; }
		this.membershipChanged();
		this.updateTargets(source);
		this.reconcile();
		this.refresh(source);
	}

	private updateCurrentName(name = '', preview = false): void {
		if (this.currentLabel.textContent !== name) { this.currentLabel.textContent = this.currentName.title = name; }
		this.currentName.hidden = !name;
		this.currentName.disabled = preview;
		this.currentName.ariaLabel = preview ? name : `${name} · ${this.t('Project actions', '项目操作')}`;
	}

	private selectedFolderPath(): string | undefined {
		const target = this.selected;
		if (target?.kind !== 'bot') { return; }
		const project = this.projects.get(target.uri);
		const group = this.groups.find(group => group.key === target.key);
		if (!project || !group?.uris.includes(target.uri)) { return; }
		return this.chatFolderPath(project, group.sessions.find(item => item.id === target.id));
	}

	private chatFolderPath(project: LaunchpadProject, chat?: Chat): string | undefined {
		if (!this.actions.localUri(project)) { return; }
		return project.managed ? (project.path || chat?.workdir) : chat?.workdir;
	}

	private showCurrentMenu(): void {
		const target = this.selected;
		if (!target || this.currentName.disabled || !this.projects.has(target.uri)) { return; }
		// The runtime can supply a default entry ID that is absent from the joined project.
		const copy = this.copies().find(item => this.isSelected(item));
		if (copy) { this.projectMenu(this.currentName, copy.group.kind, copy.hostUri, copy.entries?.[0]?.entryId).menu(); }
	}

	private bindMenuKeys(row: HTMLButtonElement, menu: (point?: { x: number; y: number }) => void): void {
		row.setAttribute('aria-keyshortcuts', 'Shift+F10');
		row.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); menu(e.button === 2 ? { x: e.clientX, y: e.clientY } : undefined); });
		row.addEventListener('keydown', e => {
			if (e.ctrlKey || e.metaKey || e.altKey) { return; }
			if (!e.shiftKey && (e.key === 'ContextMenu' || row === this.currentName && e.key === 'ArrowDown') || e.shiftKey && e.key === 'F10') {
				e.preventDefault(); e.stopPropagation(); menu();
			}
		});
	}

	private bindProjectMenu(row: HTMLButtonElement, kind: EntryKind, uri: string, entryId?: string, more?: HTMLButtonElement) {
		const actions = this.projectMenu(row, kind, uri, entryId, more);
		this.bindMenuKeys(row, actions.menu);
		return actions;
	}

	private projectMenu(row: HTMLButtonElement, kind: EntryKind, uri: string, entryId?: string, more?: HTMLButtonElement) {
		const source = this.sources.get(kind)!;
		const owner = this.owner;
		const project = this.projects.get(uri)!;
		const pinned = !!source.pinnedAt(uri, project, entryId);
		const label = pinned ? this.t('Unpin project', '取消固定项目') : this.t('Pin project', '固定项目');
		const focusKey = JSON.stringify(['project', kind, uri, entryId]);
		if (more) { row.dataset.chatFocus = focusKey; }
		const inTitlebar = row === this.currentName;
		const visit = this.navigation;
		const active = () => inTitlebar ? this.contentVisible && !row.disabled && !row.hidden && visit === this.navigation
			: !!more || this.contentVisible && !this.home.element.hidden;
		const current = () => this.visible && owner === this.owner && row.isConnected && this.sources.get(kind) === source &&
			active() && source.isJoined(uri, project, entryId);
		const toggle = () => {
			if (!current() || pinned !== !!source.pinnedAt(uri, project, entryId)) { return; }
			source.setPinned(uri, project, entryId, !pinned);
			const section = pinned ? 'projects' : 'pinned';
			this.expansion.set(section, true);
			this.render();
			if (inTitlebar) {
				row.focus({ preventScroll: true });
			} else if (row.dataset.project) {
				this.home.focusProject(row.dataset.project);
			} else {
				const next = this.tree.querySelector<HTMLElement>(`[data-chat-focus="${CSS.escape(focusKey)}"]`);
				if (next) {
					this.revealRow(next);
					next.focus({ preventScroll: true });
				}
			}
			this.persist.schedule();
		};
		const details = () => { this.tips.hide(); if (current()) { this.library(project.uri); } };
		const menu = (point?: { x: number; y: number }) => {
			if (!current()) { return; }
			this.tips.hide();
			const remove = toAction({ id: kind === 'workflow' ? 'studio.projectRuns.remove' : `studio.${kind === 'bot' ? 'botChat' : kind}.remove${kind === 'folder' ? 'Folder' : entryWorkbenches[kind].name}`, label: this.t('Remove from Workbench', '从工作台移除'), class: 'codicon codicon-close', run: async () => {
				if (current()) { await this.remove(project, kind, entryId); }
			} });
			const actions: IAction[] = [
				toAction({ id: 'studio.workbench.togglePin', label, class: 'codicon codicon-' + (pinned ? 'pinned' : 'pin'), run: toggle }),
				toAction({ id: 'studio.workbench.details', label: this.t('Project details', '项目详情'), class: 'codicon codicon-settings-gear', run: details }),
				new Separator(),
				toAction({ id: 'studio.workbench.reveal', label: this.reveal ? this.t('Show in file manager', '在文件管理器中显示') : this.t('Copy path', '复制路径'),
					class: 'codicon codicon-folder-opened', run: () => { if (current()) { (this.reveal ?? this.copyPath)(project); } } }),
			];
			// Home rows survive history refreshes. Resolve the live entry when the menu opens.
			const group = hasHistory(kind) && source.groups.find(g => g.uris.includes(uri) && (!entryId || g.entryId === entryId));
			if (group) {
				actions.push(new Separator(), toAction({ id: 'studio.workbench.archive', class: 'codicon codicon-archive',
					label: kind === 'workflow' ? this.t('Archive runs', '存档运行记录') : this.t('Archive chats', '存档对话'),
					enabled: !group.unavailable && group.sessions.some(chat => this.archivable(chat) && !chat.pinnedAt),
					run: async () => { if (current()) { await this.archive({ group, hostUri: uri, name: this.entryName(project, kind, entryId) }); } } }));
			}
			actions.push(new Separator(), remove);
			if (inTitlebar) { row.setAttribute('aria-expanded', 'true'); }
			this.contextMenu.showContextMenu({
				getAnchor: () => {
					if (!inTitlebar) { return point ?? more ?? row; }
					const { x, y, width, height } = row.getBoundingClientRect();
					return { x, y, width, height: height + 5 };
				},
				getMenuClassName: () => 'studio-workbench-menu', getActions: () => actions,
				autoSelectItem: !point && (!inTitlebar || row.matches(':focus-visible')),
				onHide: () => { if (inTitlebar) { row.setAttribute('aria-expanded', 'false'); } },
			});
		};
		return { menu, details, pinned, label, toggle, focusKey };
	}

	private bindProjectActions(line: HTMLElement, row: HTMLButtonElement, kind: EntryKind, uri: string, entryId?: string, copy?: EntryCopy): void {
		const more = this.tool(this.t('Project actions', '项目操作'), 'ellipsis', () => menu());
		const { menu, details, pinned, label, toggle, focusKey } = this.bindProjectMenu(row, kind, uri, entryId, more);
		const pin = button('', pinned ? 'pinned' : 'pin', toggle, 'lp-index-pin');
		pin.title = pin.ariaLabel = `${label}: ${row.ariaLabel || row.textContent}`;
		pin.dataset.chatFocus = 'pin:' + focusKey;
		const tools = element('div', 'lp-row-tools');
		more.setAttribute('aria-haspopup', 'menu');
		tools.append(more);
		const start = newTaskLabel(kind, this.t);
		if (start && copy && !copy.group.unavailable) {
			tools.append(this.tool(start, 'new-session', () => void this.open(copy.group, uri, undefined, 'new')));
		}
		line.append(row, tools);
		const project = this.projects.get(uri)!;
		const title = copy?.name || project.name;
		this.tips.bind(row, card => {
			const heading = tipLine(this.entryGlyph(kind), title);
			heading.append(pin);
			card.append(heading);
			if (copy && hasHistory(kind)) {
				const count = copy.group.sessions.length;
				card.append(tipLine('comment-discussion', kind === 'bot' ? this.t(`${count} chats`, `${count} 条对话`) : this.t(`${count} runs`, `${count} 条运行记录`)));
			}
			card.append(tipLine('folder', project.path), button(this.t('Project details', '项目详情'), 'settings-gear', details, 'lp-tip-details'));
		});
	}

	private status(row: HTMLButtonElement, copies: EntryCopy[]): void {
		const statuses = element('span', 'lp-index-status');
		const dot = (state: string, label: string) => {
			const mark = element('span', `lp-index-dot lp-index-dot-${state}`); mark.title = label; statuses.append(mark);
		};
		const live = copies.flatMap(copy => copy.group.sessions.filter(chat => active(chat) && (!chat.executingUri || chat.executingUri === copy.hostUri)));
		if (live.some(chat => chat.status === 'waiting')) { dot('waiting', this.t('Waiting for input', '待处理')); }
		if (live.some(chat => chat.status === 'running' || chat.status === 'background')) { dot('running', this.t('Task running', '任务正在运行')); }
		else if (copies.some(p => p.windowId !== undefined)) { dot('open', this.t('Open', '已打开')); }
		if (copies.some(p => p.group.kind === 'bot' && this.linked.has(p.uri))) { dot('linked', this.t('Bot linked to chat', 'Bot 已加入对话')); }
		if (statuses.childElementCount) {
			row.setAttribute('aria-description', Array.from(statuses.children, e => e.getAttribute('title')).join(' · ')); row.append(statuses);
		}
	}

	private entryKey(group: Group, uri: string): string { return JSON.stringify([group.key, uri]); }

	private historyRows<T>(key: string, records: readonly T[], renderRow: (record: T) => HTMLElement): HTMLElement[] {
		const initial = key === 'recent' ? recentHistoryCount : historyPageSize;
		const limit = this.historyLimits.get(key) ?? initial;
		const rows = records.slice(0, limit).map(renderRow);
		if (records.length <= initial) { return rows; }

		const focusKey = 'history-page:' + key;
		const controls = historyPager(initial, limit, records.length, this.t, count => {
			if (count === initial) { this.historyLimits.delete(key); }
			else { this.historyLimits.set(key, count); }
			this.previewRendered = false;
			this.render();
			const next = this.tree.querySelector<HTMLElement>(`[data-chat-focus="${CSS.escape(focusKey)}"]`);
			next?.focus({ preventScroll: true });
			next?.scrollIntoView({ block: 'nearest' });
		}, key === 'recent' ? this.t('Show more', '显示更多') : undefined);
		if (controls) {
			controls.querySelectorAll('button').forEach((action, index) => {
				action.dataset.chatFocus = index ? 'history-less:' + key : focusKey;
			});
			rows.push(controls);
		}
		return rows;
	}

	private indexLine(copy: EntryCopy, layout: 'root' | 'child' | 'shortcut' | 'entry', variant?: LibraryVariant, parent?: LaunchpadProject, location?: string): HTMLElement {
		const line = element('div', 'lp-index-line');
		const key = this.entryKey(copy.group, copy.hostUri);
		const collapsible = hasHistory(copy.group.kind) && copy.group.sessions.some(chat => !chat.pinnedAt);
		const row = LaunchpadLibrary.indexRow(copy, this.t, layout, event => {
			if (!collapsible || copy.group.unavailable) { this.selectEntry(copy.group, copy.hostUri); return; }
			const selection = event.detail > 0 ? row.ownerDocument.getSelection() : null;
			if (selection && !selection.isCollapsed && row.contains(selection.anchorNode)) { return; }
			this.tips.hide();
			if (this.expandedProjects.has(key)) { this.expandedProjects.delete(key); } else { this.expandedProjects.add(key); }
			updateHistory();
		}, { parent, variant, location, showType: false });
		if (collapsible) {
			// Repeated clicks toggle the list. Keep ordinary drag selection available for copying.
			row.addEventListener('mousedown', event => {
				if (event.button === 0 && event.detail > 1) { event.preventDefault(); }
			});
		}
		row.dataset.uri = copy.hostUri; row.dataset.entry = copy.group.entryId;
		row.dataset.kind = copy.group.kind;
		this.watchIntent(row, copy);
		const project = this.projects.get(copy.hostUri)!;
		const entry = workbenchEntries(project).find(item => item.type === copy.group.kind && item.entryId === copy.group.entryId);
		const temporary = entry && this.temporaryKey(copy.hostUri, project, entry);
		if (temporary && entry && this.temporary.has(temporary)) {
			row.dataset.temporary = 'true';
			row.append(element('small', 'lp-entry-temporary', this.t('Temporary', '临时')));
			const tools = element('div', 'lp-row-tools');
			tools.append(this.tool(this.addLabel, 'add', () => this.joinAndReveal(project, entry)),
				this.tool(this.t('Close', '关闭'), 'close', () => {
					this.temporary.delete(temporary);
					const source = this.sources.get(entry.type)!;
					this.updateTargets(source); this.reconcile(); this.refresh(source);
				}));
			line.append(row, tools);
		} else { this.bindProjectActions(line, row, copy.group.kind, copy.hostUri, copy.entries?.[0]?.entryId, copy); }
		const selected = this.isSelected(copy);
		if (selected) {
			row.dataset.selected = 'true';
			if (!copy.group.sessions.some(chat => chat.id === this.selected?.id)) { row.setAttribute('aria-current', 'page'); }
		}
		this.status(row, [copy]);
		let history: HTMLElement | undefined;
		const updateHistory = () => {
			const expanded = this.expandedProjects.has(key);
			if (collapsible) { row.setAttribute('aria-expanded', String(expanded)); }
			if (!expanded) { history?.remove(); return; }
			history ??= this.projectHistory(copy);
			line.append(history);
		};
		if (hasHistory(copy.group.kind) && (collapsible || !copy.group.sessions.length || copy.group.unavailable)) { updateHistory(); }
		return line;
	}

	private projectHistory(copy: EntryCopy): HTMLElement {
		const workflow = copy.group.kind === 'workflow';
		const history = element('div', 'lp-chat-history'); history.setAttribute('role', 'group'); history.ariaLabel = workflow ? this.t('Runs', '运行记录') : this.t('Conversations', '对话');
		const records = copy.group.sessions.filter(chat => !chat.pinnedAt);
		if (copy.group.unavailable) { history.append(button(this.t('Retry', '重试'), 'refresh', () => this.refresh(this.sources.get(copy.group.kind)!))); }
		else if (!records.length) { history.append(element('small', 'lp-chat-none', workflow ? this.t('No runs yet', '暂无运行记录') : this.t('No conversations yet', '暂无对话'))); }
		history.append(...this.historyRows(historyKey(copy.group, copy.hostUri), records, chat => this.row(copy, chat)));
		return history;
	}

	private branch(group: LibraryGroup<EntryCopy>): HTMLElement {
		const members = group.projects.slice(), expansion = this.expansion;
		const first = group.roots[0];
		const variants = libraryVariants(group.projects, this.t);
		const key = `copies:${first.group.kind}:${group.title}`;
		const branch = element('div', 'lp-index-branch'), header = element('div', 'lp-index-header');
		const children = element('div', 'lp-index-children');
		const title = button('', '', () => toggle.click(), 'lp-variants-toggle');
		title.append(projectMark(first), element('span', 'lp-project-name lp-ellipsis', group.title));
		title.title = group.title; title.ariaLabel = group.title; title.dataset.chatFocus = key;
		const selected = members.some(p => this.isSelected(p));
		const highlight = selected && !members.some(p => this.isSelected(p) && p.group.sessions.some(chat => chat.id === this.selected?.id));
		const toggle = button('', '', () => {
			const expanded = !!children.hidden;
			expansion.set(key, expanded);
			update(expanded);
		}, 'lp-index-toggle');
		const update = (expanded: boolean) => {
			children.hidden = !expanded;
			toggle.replaceChildren(icon(expanded ? 'chevron-down' : 'chevron-right'));
			toggle.title = `${expanded ? this.t('Collapse', '收起') : this.t('Expand', '展开')}: ${group.title}`;
			toggle.ariaLabel = toggle.title;
			for (const b of [title, toggle]) { b.setAttribute('aria-expanded', String(expanded)); }
			if (!expanded && highlight) { title.setAttribute('aria-current', 'page'); } else { title.removeAttribute('aria-current'); }
			title.querySelector('.lp-index-status')?.remove(); title.removeAttribute('aria-description');
			if (!expanded) { this.status(title, members); }
		};
		update(expansion.get(key) ?? selected);
		const identity = (p: EntryCopy) => p.managed ? p.name : `${edition(p, this.t)}:${displayVersion(p.version) ?? ''}`;
		for (const copy of members.sort(compareLibraryRows)) {
			const variant = variants.get(copy.uri);
			const ambiguous = group.projects.some(other => other !== copy && identity(copy) === identity(other));
			const parent = copy.managed ? group.roots.find(p => p.uri === copy.parentUri) : undefined;
			children.append(this.indexLine(copy, 'child', variant, parent, ambiguous ? variant?.location ?? copy.path : undefined));
		}
		header.append(title, toggle); branch.append(header, children); return branch;
	}

	private updateFolderBot(): void {
		const project = this.selected && this.projects.get(this.selected.uri);
		this.folderBot.hidden = !this.folderBotsAvailable || !project || (this.selected?.kind !== 'folder' && !(project.managed && project.parentUri));
		if (this.folderBot.hidden) { return; }
		this.folderBot.title = project?.managed
			? this.t('Continue with another instance or choose a different Bot for this folder.', '切换已有分身，或为这个文件夹选择其他 Bot 并新建分身。')
			: this.t('Recommended for folders. Ask a Bot to organize files, summarize documents or review code.', '推荐用 Bot 打开普通文件夹，帮你整理文件、总结文档或审查代码。');
		this.folderBot.setAttribute('aria-description', this.folderBot.title);
	}

	private folderPromptKey(project: LaunchpadProject): string {
		return 'studio.launchpad.folders.prompt:' + JSON.stringify([this.owner, project.uri]);
	}

	private async offerFolderBot(target: Selection): Promise<void> {
		const project = this.projects.get(target.uri);
		if (!project || !this.contentVisible || this.folderBot.hidden || this.folderBot.disabled || this.picker.dialog.open || this.commandCenter.isOpen) { return; }
		const key = this.folderPromptKey(project);
		if (!this.actions.storage.getBoolean(key, StorageScope.PROFILE)) { return; }
		this.actions.storage.remove(key, StorageScope.PROFILE);
		const visit = this.navigation;
		const { response } = await this.picker.message({
			message: this.t(`Open “${project.name}” with a Bot?`, `要用 Bot 打开「${project.name}」吗？`),
			detail: this.t('Choose a Bot to help you organize files or summarize documents. You can also choose one later.', '选择一个 Bot，帮你整理文件或总结文档。也可以先浏览，稍后再选。'),
			buttons: [this.t('Open with Bot', '用 Bot 打开'), this.t('Browse folder', '直接浏览')], cancelId: 1,
		});
		if (response === 0 && !this._store.isDisposed && this.contentVisible && this.selected === target && this.navigation === visit) {
			this.chooseFolderBot();
		}
	}

	private chooseFolderBot(): void {
		const selected = this.selected;
		const project = selected && this.projects.get(selected.uri);
		if (!project || this.folderBot.hidden || this.folderBot.disabled) { return; }
		const parent = project.managed ? project.parentUri : project.uri;
		if (!parent) { return; }
		const existing = [...this.projects].filter(([, p]) => p.managed && p.parentUri === parent);
		const create = async () => {
			if (this.selected !== selected || this.folderBot.disabled) { return; }
			this.folderBot.disabled = true;
			try { await this.createFolderBot(project); }
			catch (error) { this.notifications.error(error); }
			finally { this.folderBot.disabled = false; }
		};
		if (!existing.length) { void create(); return; }
		const t = this.t;
		this.commandCenter.show(false, {
			origin: this.folderBot, placeholder: t('Choose a Bot for this folder', '为这个文件夹选择 Bot'), empty: t('No matching Bots', '没有匹配的 Bot'),
			options: () => [
				{ label: t('New instance or another Bot…', '新建分身或选择其他 Bot…'), glyph: 'add', run: () => void create() },
				...existing.map(([uri, p]) => ({ id: uri, label: p.name, glyph: studioBotIcon,
					description: uri === selected?.uri ? t('Current instance', '当前分身') : t('Continue chatting', '继续对话'),
					run: () => {
						if (selected === this.selected && this.projects.has(uri)) {
							this.addProjects([uri], true);
						}
					},
				})),
			],
		});
	}

	private render(): void {
		this.tips.hide();
		if (!this.home.element.hidden) { this.renderHome(); }
		if (this.preview.length && (this.incomplete || !this.loaded || this.suspended)) {
			this.folderBot.hidden = this.workspace.hidden = this.workingFolder.hidden = this.toolsDock.hidden = this.toolsToggle.hidden = true;
			this.renderPreview();
			return;
		}
		const t = this.t;
		const previous = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.chatFocus : undefined;
		const nodes = document.createDocumentFragment();
		for (const source of this.sources.values()) {
			if (source.failed && source.kind !== 'folder') {
				nodes.append(button(workbenchLabels(source.kind, t).retry, 'refresh', () => this.refresh(source)));
			}
		}
		const copies = this.copies();
		const selection = copies.find(p => this.isSelected(p));
		this.workspace.hidden = !selection;
		this.updateToolsToggle(!!selection);
		const folder = this.selectedFolderPath();
		this.workingFolder.hidden = !folder;
		if (folder) {
			const label = this.t('Open working folder', '打开工作文件夹');
			this.workingFolderName.textContent = basename(URI.file(folder)) || folder;
			this.workingFolder.title = this.workingFolder.ariaLabel = `${label} · ${folder}`;
		}
		if (this.selected) { this.frames.get(this.selected)?.refreshTools(); }
		this.updateFolderBot();
		this.updateCurrentName(selection?.name);
		this.element.dataset.kind = selection?.group.kind ?? '';
		const section = (key: string, title: string, entries: HTMLElement[]) => {
			if (entries.length) { nodes.append(LaunchpadLibrary.section(key, title, entries, this.expansion, false, 'lp-workbench-')); }
		};
		const mine = copies.filter(copy => !copy.pinnedAt);
		const grouped = new Map<string, EntryCopy[]>();
		for (const copy of mine) {
			const project = this.projects.get(copy.hostUri)!;
			if (!copy.managed && workbenchEntries(project).length > 1) {
				const members = grouped.get(copy.hostUri) ?? [];
				members.push(copy); grouped.set(copy.hostUri, members);
			}
		}
		const groups = libraryGroups(mine.filter(copy => !grouped.has(copy.hostUri)), copy => JSON.stringify([copy.group.kind, copy.name]));
		const shortcuts = this.historyCopies(copies);
		const recent = [...shortcuts].filter(([chat]) => !chat.pinnedAt).sort(([a], [b]) => b.updatedAt - a.updatedAt);
		section('pinned-chats', t('Pinned history', '已固定记录'), [...shortcuts].filter(([chat]) => chat.pinnedAt > 0)
			.sort(([a], [b]) => b.pinnedAt - a.pinnedAt || b.updatedAt - a.updatedAt)
			.map(([chat, copy]) => this.row(copy, chat, true)));
		const variants = libraryVariants(copies, t);
		const pinned = copies.filter(copy => copy.pinnedAt).map(copy => ({
			time: copy.pinnedAt!, line: this.indexLine(copy, 'shortcut', variants.get(copy.uri), undefined, variants.get(copy.uri)?.location),
		}));
		const entries: HTMLElement[] = [];
		if (this.back) {
			const back = this.back;
			const group = this.groups.find(item => item.key === back.group.key && item.uris.includes(back.uri));
			if (group) {
				entries.push(button(t('Back to source', '返回来源'), 'arrow-left', () => {
					this.back = undefined;
					void this.open(group, back.uri, group.sessions.find(item => item.id === back.id), undefined, false, true);
				}, 'lp-entry-return'));
			}
		}
		for (const [uri, members] of grouped) {
			const project = this.projects.get(uri)!;
			const key = 'entries:' + uri;
			const branch = element('div', 'lp-index-branch');
			const children = element('div', 'lp-index-children');
			const title = button('', '', () => toggle(), 'lp-variants-toggle');
			branch.dataset.projectCopy = uri;
			const update = (expanded: boolean) => {
				children.hidden = !expanded;
				title.setAttribute('aria-expanded', String(expanded));
				title.replaceChildren(icon(expanded ? 'chevron-down' : 'chevron-right'), projectMark(project), element('span', 'lp-project-name lp-ellipsis', project.name));
				if (copies.some(other => other.hostUri !== uri && this.projects.get(other.hostUri)?.name === project.name)) {
					title.append(element('small', 'lp-ellipsis', variants.get(project.uri)?.location ?? project.path));
				}
				if (!expanded) { this.status(title, members); }
			};
			const toggle = () => { this.expansion.set(key, !!children.hidden); update(!!children.hidden); };
			title.title = project.path; title.dataset.chatFocus = key;
			update(this.expansion.get(key) !== false);
			for (const entry of workbenchEntries(project)) {
				const copy = members.find(item => item.group.kind === entry.type && item.group.entryId === entry.entryId);
				if (copy) { children.append(this.indexLine({ ...copy, name: entry.name }, 'entry', undefined, undefined, variants.get(copy.uri)?.location)); }
				else if (!this.isJoined(project, entry)) {
					const action = button(entry.name, this.entryGlyph(entry.type), () => this.openTemporary(project, entry), 'lp-entry-available');
					action.title = this.t('Open temporarily', '临时打开') + ' · ' + entry.name;
					action.append(element('small', 'lp-entry-temporary', this.t('Not added', '未加入')));
					children.append(action);
				}
			}
			const header = element('div', 'lp-index-header');
			header.append(title); branch.append(header, children); entries.push(branch);
		}
		for (const group of groups) {
			entries.push(group.projects.length === 1 ? this.indexLine(group.projects[0], 'root') : this.branch(group));
		}
		for (const source of this.sources.values()) {
			if (source.kind === 'folder') { continue; }
			for (const item of source.blocked) {
				const p = this.projects.get(item.uri);
				if (!p) { continue; }
				const name = this.entryName(p, source.kind, item.entryId);
				const check = button(name, 'lock', () => this.actions.workspace(p, item.entryId), 'lp-chat-blocked');
				const line = element('div', 'lp-index-line');
				this.bindProjectActions(line, check, source.kind, item.uri, item.entryId);
				check.title = workbenchLabels(source.kind, t).blocked;
				const time = source.pinnedAt(item.uri, p, item.entryId);
				if (time) { pinned.push({ time, line }); } else { entries.push(line); }
			}
		}
		section('pinned', t('Pinned projects', '已固定项目'), pinned.sort((a, b) => b.time - a.time).map(item => item.line));
		section('projects', t('Workbench projects', '工作台项目'), entries);
		section('recent', t('Recents', '最近'), this.historyRows('recent', recent, ([chat, copy]) => this.row(copy, chat, true)));
		this.tree.replaceChildren(nodes);
		if (previous) { this.tree.querySelector<HTMLElement>(`[data-chat-focus="${CSS.escape(previous)}"]`)?.focus({ preventScroll: true }); }
		// The selected page can announce a new ID before the history provider lists it.
		if (this.selected?.revealRecord && selection?.group.sessions.some(chat => chat.id === this.selected?.id)) {
			this.selected.revealRecord = false;
			this.tree.querySelector<HTMLElement>('.lp-chat-link[aria-current=true]')?.scrollIntoView({ block: 'nearest' });
		}
	}


	private archivable(chat: Chat): boolean { return !chat.im && !chat.protected && !active(chat); }

	private async archive(copy: Pick<EntryCopy, 'group' | 'hostUri' | 'name'>, chat?: Chat): Promise<void> {
		const membership = this.sources, t = this.t;
		const group = this.groups.find(item => item.key === copy.group.key && item.uris.includes(copy.hostUri));
		if (!this.visible || !group || !hasHistory(group.kind) || group.unavailable || !group.historyKey) { return; }
		const workflow = group.kind === 'workflow';
		const ids = group.sessions.filter(item => this.archivable(item) && (chat ? item.id === chat.id : !item.pinnedAt)).map(item => item.id);
		if (!ids.length) { return; }
		if (!chat) {
			const confirm = await this.picker.message({ message: workflow
				? t(`Archive ${ids.length} runs in ${copy.name}?`, `将「${copy.name}」中的 ${ids.length} 条运行记录存档？`)
				: t(`Archive ${ids.length} chats in ${copy.name}?`, `将「${copy.name}」中的 ${ids.length} 条对话存档？`),
				buttons: [t('Archive', '存档'), t('Cancel', '取消')], cancelId: 1, defaultId: 1 });
			if (confirm.response !== 0 || membership !== this.sources) { return; }
		}
		try {
			for (const [target, frame] of this.frames) {
				if (target.key === group.key && target.id && ids.includes(target.id) && (frame.dirty || !await frame.flush() || frame.dirty)) {
					this.notifications.warn(workflow ? t('Wait for the workflow to finish before archiving.', '请等待工作流结束后再存档。') : t('Save the draft before archiving.', '请先保存草稿再存档。')); return;
				}
			}
			if (membership !== this.sources || !this.visible) { return; }
			const archived = await this.commands.executeCommand<string[]>(workflow ? 'studio.internalArchiveProjectRuns' : 'studio.internalArchiveBotChats', this.owner, group.historyKey, ids);
			if (membership !== this.sources) { return; }
			if (!Array.isArray(archived) || !archived.length) {
				this.notifications.warn(workflow ? t('The run changed. Try again.', '运行记录已更新，请重试。') : t('The conversation changed. Try again.', '对话已更新，请重试。'));
				return;
			}
			for (const [target, frame] of this.frames) {
				if (target.key !== group.key || !target.id || !archived.includes(target.id)) { continue; }
				const next = group.sessions.find(item => !archived.includes(item.id) && (!item.executingUri || item.executingUri === target.uri));
				if (target === this.selected && this.contentVisible && (next || !workflow)) {
					await this.open(group, target.uri, next, next ? undefined : 'new', false, false);
				} else if (!frame.dirty) {
					this.frames.deleteAndDispose(target);
					if (target === this.selected) { this.selected = undefined; this.navigation++; }
				}
			}
			this.refreshActivity();
		} catch (error) { this.notifications.warn(error instanceof Error ? error.message : String(error)); }
	}

	private row(copy: EntryCopy, chat: Chat, shortcut = false): HTMLElement {
		const group = copy.group;
		const workflow = group.kind === 'workflow';
		const recent = shortcut && !chat.pinnedAt;
		const t = this.t;
		const clicked = this.selected?.clickedCopy;
		const selectedUri = clicked?.id === chat.id ? clicked.uri : this.selected?.uri;
		// An unpinned record can appear in both lists. Only the opened row owns the selection.
		const selected = this.selected?.key === group.key && this.selected.id === chat.id
			&& shortcut === (!!chat.pinnedAt || !!this.selected.shortcut)
			&& (shortcut || copy.hostUri === selectedUri);
		const title = chat.title || (workflow ? t('Untitled run', '未命名运行') : t('New conversation', '新建对话'));
		const open = button('', '', () => void this.open(group, copy.hostUri, chat, undefined, shortcut, true), 'lp-chat-link');
		open.dataset.chatFocus = `${shortcut ? 'pin' : 'chat:' + copy.hostUri}:${group.key}:${chat.id}`;
		this.watchIntent(open, copy);
		open.setAttribute('aria-current', String(selected)); open.title = shortcut ? `${title} · ${copy.name}` : title;
		open.setAttribute('aria-haspopup', 'menu');
		const readOnly = chat.im ? t('IM · Read-only', 'IM · 只读') : undefined;
		const projectLabel = readOnly ? `${copy.name} · ${readOnly}` : copy.name;
		const folderPath = workflow ? undefined : this.chatFolderPath(copy, chat);
		const text = element('span', 'lp-chat-text');
		text.append(element('span', '', title));
		if (shortcut) {
			const mark = projectMark(copy);
			mark.classList.add('lp-chat-project-mark');
			open.append(mark);
			if (!recent) { text.append(element('small', '', projectLabel)); }
		}
		open.append(text);
		if (readOnly && !shortcut) { open.append(element('small', '', readOnly)); }
		const details = recent ? [projectLabel, historyResult(chat.status, t)].filter(Boolean).join(' · ') : copy.name;
		if (!recent) {
			renderHistoryResult(open, chat.status, t);
		}
		if (recent || folderPath) {
			open.ariaDescription = [recent ? details : undefined, folderPath].filter(Boolean).join(' · ');
		}
		const controls = chat.im ? undefined : element('div', 'lp-row-tools');
		const row = createHistoryRow(open, text, controls);
		row.classList.add('lp-chat-row');
		if (folderPath) {
			const folder = this.tool(`${t('Open working folder', '打开工作文件夹')} · ${folderPath}`, 'folder', () => this.openFolderInTools(folderPath));
			folder.removeAttribute('title');
			open.removeAttribute('title');
			folder.classList.add('lp-folder-link');
			folder.dataset.chatFocus = `folder:${open.dataset.chatFocus}`;
			row.classList.toggle('lp-chat-shortcut', shortcut);
			open.after(folder);
		}
		this.tips.bind(folderPath ? row : open, card => {
			card.append(tipLine(workflow ? 'history' : 'comment-discussion', title), tipLine(folderPath ? 'project' : 'folder', details));
			if (folderPath) { card.append(tipLine('folder', folderPath)); }
			const isActive = active(chat);
			const startedAt = validTimestamp(chat.createdAt) ? chat.createdAt : undefined;
			const endedAt = !isActive && validTimestamp(chat.endedAt) ? chat.endedAt
				: !isActive && validTimestamp(chat.updatedAt) ? chat.updatedAt : undefined;
			const baseDuration = typeof chat.durationMs === 'number' && Number.isFinite(chat.durationMs) && chat.durationMs >= 0 ? chat.durationMs : undefined;
			const liveAnchor = isActive ? (validTimestamp(chat.activeSince) ? chat.activeSince : validTimestamp(chat.updatedAt) ? chat.updatedAt : startedAt) : undefined;
			const durationMs = isActive
				? (liveAnchor !== undefined ? (baseDuration ?? 0) + Math.max(0, Date.now() - liveAnchor) : baseDuration)
				: baseDuration ?? (startedAt !== undefined && endedAt !== undefined && endedAt >= startedAt ? endedAt - startedAt : undefined);
			const rows: [string, string][] = [];
			const statusLabel = !recent ? hoverStatusLabel(chat.status, t) : undefined;
			if (statusLabel) { rows.push([t('Status', '状态'), statusLabel]); }
			if (startedAt !== undefined) { rows.push([t('Started', '开始时间'), formatHoverTimestamp(startedAt, t)]); }
			if (isActive) {
				rows.push([t('Ended', '结束时间'), t('In progress', '进行中')]);
			} else if (endedAt !== undefined) {
				rows.push([startedAt !== undefined ? t('Ended', '结束时间') : t('Updated', '更新时间'), formatHoverTimestamp(endedAt, t)]);
			}
			if (durationMs !== undefined) { rows.push([t('Duration', '运行时长'), formatHoverDuration(durationMs, t)]); }
			if (!workflow && typeof chat.messageCount === 'number' && Number.isFinite(chat.messageCount) && chat.messageCount > 0) {
				rows.push([t('Messages', '消息数'), t(`${chat.messageCount}`, `${chat.messageCount} 条`)]);
			}
			if (rows.length) {
				const meta = element('dl', 'lp-tip-meta');
				for (const [label, value] of rows) {
					const item = element('div', 'lp-tip-meta-row');
					item.append(element('dt', '', label), element('dd', '', value));
					meta.append(item);
				}
				card.append(meta);
			}
		});
		const membership = this.sources;
		const invoke = (id: ChatAction) => {
			if (this.sources !== membership || !row.isConnected) { return; }
			const target = this.cached(group, copy.hostUri);
			const frame = target && this.frames.get(target);
			if (id === 'pin' && target && frame instanceof BotChatFrame && frame.connected) {
				target.pinPending = true;
				frame.post({ action: 'pin', id: chat.id, pinned: !chat.pinnedAt });
				return;
			}
			void this.open(group, copy.hostUri, chat, id, shortcut, true);
		};
		const archiveLabel = workflow ? t('Archive run', '存档运行记录') : t('Archive conversation', '存档对话');
		const menu = (origin: HTMLElement, point?: { x: number; y: number }) => {
			this.tips.hide();
			const membership = this.sources, visit = this.navigation;
			const action = (id: ChatAction, label: string) => toAction({ id: `studio.${workflow ? 'workflowRun' : 'botChat'}.${id}`, label, class: 'codicon codicon-' + ({ rename: 'edit', pin: chat.pinnedAt ? 'pinned' : 'pin', export: 'export', new: 'new-session' }[id]), run: () => {
				const current = this.groups.find(g => g.key === group.key && !g.unavailable && g.uris.includes(copy.hostUri));
				const target = current?.sessions.find(item => item.id === chat.id);
				if (!this.visible || visit !== this.navigation || this.sources !== membership || !current || !target || target.im && id !== 'export') { return; }
				if (id === 'pin' && !!target.pinnedAt !== !!chat.pinnedAt) { return; }
				return this.open(current, copy.hostUri, target, id, shortcut, true);
			} });
			const download = action('export', workflow ? t('Export run', '导出运行记录') : t('Export conversation', '导出对话'));
			const items = chat.im ? [download] : [action('rename', t('Rename', '重命名')),
				action('pin', chat.pinnedAt ? t('Unpin', '取消置顶') : t('Pin to top', '置顶')), download,
				new Separator(), toAction({
					id: workflow ? 'studio.workflowRun.archive' : 'studio.botChat.archive', label: archiveLabel, class: 'codicon codicon-archive',
					enabled: this.archivable(chat), run: () => { if (this.sources === membership && visit === this.navigation) { return this.archive(copy, chat); } return undefined; }
				})];
			this.contextMenu.showContextMenu({ getAnchor: () => point ?? origin, getMenuClassName: () => 'studio-workbench-menu', getActions: () => items, autoSelectItem: !point });
		};
		bindHistoryMenu(row, event => {
			open.focus({ preventScroll: true });
			menu(open, event?.button === 2 ? { x: event.clientX, y: event.clientY } : undefined);
		});
		if (controls) {
			const pin = this.tool(chat.pinnedAt ? t('Unpin', '取消置顶') : t('Pin to top', '置顶'), chat.pinnedAt ? 'pinned' : 'pin', () => invoke('pin'));
			const archive = this.tool(archiveLabel, 'archive', () => void this.archive(copy, chat));
			archive.disabled = !this.archivable(chat);
			if (archive.disabled) {
				archive.title = workflow ? t('Only finished runs can be archived.', '只能存档已结束的运行记录。') : t('Finish pending work and clear drafts before archiving.', '请先完成待处理任务并清空草稿。');
			}
			controls.append(pin, archive);
		}
		return row;
	}

	private revealSelection(): void {
		this.render();
		const row = this.tree.querySelector<HTMLElement>('.lp-index-row[data-selected=true]');
		if (row) { this.revealRow(row); }
	}

	private revealRow(row: HTMLElement): void {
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

	private watchIntent(row: HTMLElement, copy: EntryCopy): void {
		const enter = () => {
			if (this.pointed?.key === copy.group.key && this.pointed.uri === copy.hostUri) { return; }
			this.pointed = { key: copy.group.key, uri: copy.hostUri };
			this.hover.schedule();
		};
		const leave = () => {
			if (this.pointed?.key === copy.group.key && this.pointed.uri === copy.hostUri) {
				this.hover.cancel();
				this.pointed = undefined;
			}
		};
		// Inserting live rows under a stationary pointer also fires pointerenter.
		row.addEventListener('pointermove', enter);
		row.addEventListener('pointerleave', leave);
	}

	private clearStandby(): void {
		this.prepare.cancel();
		this.hover.cancel();
		this.pointed = undefined;
		this.attempted.clear();
		for (const [target, frame] of this.frames) {
			if (target.standby && !frame.dirty) { this.frames.deleteAndDispose(target); }
		}
	}

	private prewarm(hint?: { key: string; uri: string }): void {
		if (!this.visible || this._store.isDisposed || !this.loaded || this.pending ||
			this.selected && !this.frames.get(this.selected)?.connected) { return; }
		const frames = [...this.frames.keys()];
		if (frames.some(target => target.standby && !this.frames.get(target)?.connected)) { return; }
		const idle = frames.filter(target => target !== this.selected);
		const standby = idle.filter(target => target.standby);
		const limit = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8;
		if (limit <= 2) { return; }
		const maxStandby = limit <= 4 ? 1 : 2;
		if (!hint && (this.failedStandby.size >= 2 || standby.length >= maxStandby || idle.length >= maxIdleFrames)) { return; }
		const candidates = this.copies().filter(copy => {
			const { group, hostUri } = copy;
			const key = JSON.stringify([group.key, hostUri]);
			return !storeInstallation(hostUri) && !(group.kind === 'bot' && group.archivedCount && !group.sessions.length) && !this.failedStandby.has(key) && !group.unavailable && !this.sources.get(group.kind)?.failed && !this.cached(group, hostUri)
				&& (hint ? group.key === hint.key && hostUri === hint.uri : !this.attempted.has(key));
		});
		const priority = (copy: EntryCopy) => Math.max(copy.pinnedAt ?? 0, copy.lastOpened ?? 0, latestChat([copy.group], copy.hostUri)?.chat.updatedAt ?? 0);
		const copy = candidates.sort((a, b) => priority(b) - priority(a))[0];
		if (!copy) { return; }
		if (idle.length >= maxIdleFrames || standby.length >= maxStandby) {
			const discard = standby.find(target => !this.frames.get(target)?.dirty);
			if (!discard || idle.length > maxIdleFrames) { return; }
			this.frames.deleteAndDispose(discard);
		}
		const { group, hostUri: uri } = copy;
		const chat = latestChat([group], uri)?.chat;
		this.attempted.add(JSON.stringify([group.key, uri]));
		const target: Selection = { kind: group.kind, key: group.key, uri, id: chat?.id, visit: 0, standby: true, saved: true };
		if (group.kind === 'workflow' && chat) { target.pending = { action: 'open', id: chat.id }; }
		this.mount(target, group);
	}

	/** Only a fresh catalogue can confirm that an inactive page is safe to retire. */
	private trimFrames(navigation: number): void {
		const idle: Selection[] = [];
		for (const target of this.frames.keys()) {
			const source = this.sources.get(target.kind)!;
			if (!source.loaded || source.failed) { continue; }
			const groups = source.groups;
			const group = groups.find(g => g.key === target.key && g.uris.includes(target.uri));
			if (!group) { this.frames.deleteAndDispose(target); continue; }
			if (target === this.selected || this.navigation !== navigation || !target.saved || group.unavailable || this.frames.get(target)?.dirty) { continue; }
			if (!group.sessions.some(chat => active(chat) && (!chat.executingUri || chat.executingUri === target.uri))) { idle.push(target); }
		}
		idle.sort((a, b) => b.visit - a.visit);
		for (const target of idle.slice(maxIdleFrames)) { this.frames.deleteAndDispose(target); }
	}

	private park(target: Selection): void {
		target.waitingForInstall = false;
		const frame = this.frames.get(target);
		if (!frame) { return; }
		const visit = target.visit;
		// A Workflow selects its initial run only after the form is ready. Never defer mutations off screen.
		if (target.kind !== 'workflow' || target.pending?.action !== 'open') { target.pending = undefined; }
		frame.setVisible(false);
		// Save in the background so the next entry appears immediately.
		void frame.flush(true).then(saved => {
			if (target.visit !== visit || this.frames.get(target) !== frame) { return; }
			target.saved = saved;
			if (!hasHistory(target.kind)) { this.trimFrames(this.navigation); }
			else if (this.visible) { this.reload.schedule(); }
		});
	}

	private selectEntry(group: Group, uri: string, newTask = false): void {
		this.pending = undefined;
		if (group.unavailable) { this.refresh(this.sources.get(group.kind)!); return; }
		if (newTask && hasHistory(group.kind)) { void this.open(group, uri, undefined, 'new'); return; }
		const previous = this.cached(group, uri);
		const chat = previous ? undefined : latestChat([group], uri)?.chat;
		if (!previous && !chat && hasHistory(group.kind) && this.temporary.has(this.temporaryKey(uri, this.projects.get(uri)!, { type: group.kind, name: '', entryId: group.entryId }))) {
			this.showProjectArea(); this.leaveProject();
			this.expandedProjects.add(this.entryKey(group, uri));
			this.render();
			const title = this.entryName(this.projects.get(uri)!, group.kind, group.entryId);
			const empty = group.kind === 'bot' ? this.t('No conversations yet', '暂无对话') : this.t('No runs yet', '暂无运行记录');
			this.placeholder.replaceChildren(element('strong', '', title), element('small', 'lp-chat-none', empty),
				button(newTaskLabel(group.kind, this.t)!, 'add', () => this.selectEntry(group, uri, true)));
			this.placeholder.hidden = false;
			return;
		}
		void this.open(group, uri, chat, !previous && !chat && group.kind === 'bot' && group.archivedCount ? 'new' : undefined, false, false);
	}

	private dispatchHistory(target: Selection, request: BotChatRequest): void {
		// An initial selection can finish in a parked page. Menu commands belong to one foreground visit.
		if (request.action !== 'open' && (!this.visible || this.selected !== target || this.navigation !== target.visit)) { return; }
		const group = this.groups.find(g => g.key === target.key && !g.unavailable && g.uris.includes(target.uri));
		if ((request.action === 'new' || request.action === 'avoid-occupied') && group && hasHistory(group.kind)) {
			const frame = this.frames.get(target);
			if (frame instanceof BotChatFrame) { frame.post(request); }
			return;
		}
		const chat = group?.sessions.find(item => item.id === request.id);
		if (!chat || chat.executingUri && chat.executingUri !== target.uri) { return; }
		if (request.action === 'open' && chat.id === target.id) { return; }
		if (chat.im && request.action !== 'open' && request.action !== 'export') { return; }
		if (request.action === 'pin' && !!chat.pinnedAt === request.pinned) { return; }
		const frame = this.frames.get(target);
		if (frame instanceof BotChatFrame) { frame.post(request); }
	}

	private showProjectArea(): void {
		this.activate();
		if (!this.home.element.hidden) {
			this.home.hide();
			this.area.hidden = false;
			this.newTask = false;
			this.updateHomeButton();
		}
	}

	private async open(group: Group, requested: string, chat?: Chat, action?: ChatAction, shortcut = false, explicit = false): Promise<void> {
		const uri = chat?.executingUri ?? requested;
		if (!this.visible || this._store.isDisposed || group.unavailable || !this.projects.has(uri) || !group.uris.includes(uri)) { return; }
		this.cancelReveal();
		this.showProjectArea();
		if (!this.preview.length || this.loaded && !this.incomplete) {
			this.fallback.cancel();
			this.preview = [];
		}
		this.intent = undefined;
		this.restoring = false;
		this.pending = undefined;
		const visit = ++this.navigation;
		const target = this.cached(group, uri) ?? { kind: group.kind, key: group.key, uri, id: chat?.id, visit };
		const frame = this.frames.get(target);
		const request: BotChatRequest = {
			action: action ?? 'open',
			id: chat?.id,
			pinned: action === 'pin' ? !chat?.pinnedAt : undefined,
			title: group.kind === 'workflow' && action === 'rename' ? chat?.title : undefined,
			...(!action && !explicit && group.kind === 'bot' ? { avoidOccupied: true } : {}),
		};
		target.explicit = explicit;
		target.shortcut = shortcut || undefined;
		target.revealRecord = false;
		target.clickedCopy = chat && !shortcut && requested !== uri ? { uri: requested, id: chat.id } : undefined;
		if (hasHistory(group.kind) && !shortcut) {
			this.expansion.set('entries:' + requested, true);
			this.expandedProjects.add(this.entryKey(group, requested));
			if (chat && !chat.pinnedAt) {
				const key = historyKey(group, requested);
				const index = group.sessions.filter(item => !item.pinnedAt).indexOf(chat);
				const limit = this.historyLimits.get(key) ?? historyPageSize;
				if (index >= limit) { this.historyLimits.set(key, historyLimitFor(index, limit)); }
			}
		}
		if (this.selected && this.selected !== target) { this.park(this.selected); }
		target.standby = false;
		this.selected = target;
		target.visit = visit; target.saved = false;
		if (shortcut || target.clickedCopy) { this.render(); } else { this.revealSelection(); }
		if (group.kind === 'folder') { void this.offerFolderBot(target); }
		if (group.kind !== 'folder' && this.showInstallation(target)) {
			if (chat) { target.id = chat.id; }
			return;
		}
		if (frame?.connected) {
			frame.setVisible(true);
			this.placeholder.hidden = true;
			if (!action && (!chat || chat.id === target.id)) {
				if (!explicit && group.kind === 'bot' && frame instanceof BotChatFrame) { frame.post({ action: 'avoid-occupied' }); }
				this.remember(target, group);
				return;
			}
			const saved = await frame.flush();
			if (visit !== this.navigation || this.frames.get(target) !== frame) { return; }
			if (!saved) { this.notifications.warn(this.t('The draft is not saved yet. Try again.', '草稿尚未保存，请稍后重试。')); return; }
			this.dispatchHistory(target, request);
			return;
		}
		if (action === 'new') { target.pending = request; }
		else if (chat) {
			target.pending = group.kind === 'workflow' || action || chat.id !== target.id || frame && explicit && group.kind === 'bot'
				? request
				: (frame && !explicit && group.kind === 'bot' ? { action: 'avoid-occupied' } : undefined);
		} else if (frame && !action && !explicit && group.kind === 'bot') { target.pending = { action: 'avoid-occupied' }; }
		else if (target.pending?.action !== 'open') { target.pending = undefined; }
		this.showProjectTransition(uri, group.kind, group.entryId);
		if (frame) { if (frame instanceof BotChatFrame) { frame.setVisible(true); } return; }
		this.mount(target, group);
	}

	private updateToolsToggle(hasSelection?: boolean): void {
		const selected = this.selected;
		const frame = selected ? this.frames.get(selected) : undefined;
		const available = (hasSelection ?? (!!selected && this.projects.has(selected.uri))) && this.home.element.hidden && !!frame && !selected?.waitingForInstall;
		const open = available && frame.toolsOpen;
		const showDock = available && !open;
		this.toolsDock.hidden = !showDock;
		this.toolsToggle.hidden = !showDock;
		this.toolsToggle.setAttribute('aria-expanded', 'false');
		const label = this.t('Show Tools', '显示工具');
		this.toolsToggle.title = this.toolsToggle.ariaLabel = label;
		this.toolsToggleIcon.className = 'codicon codicon-layout-sidebar-right-off';
		if (frame instanceof BotChatFrame) {
			frame.setToolsInset(showDock ? (this.toolsDock.offsetWidth || 36) : 0);
		}
	}

	private toggleActiveTools(): void {
		if (!this.contentVisible || !this.selected || !this.home.element.hidden) { return; }
		const frame = this.frames.get(this.selected);
		if (!frame) { return; }
		const focused = this.toolsToggle.ownerDocument.activeElement === this.toolsToggle;
		if (frame instanceof LaunchpadFolderFrame) {
			frame.toggleTools();
		} else {
			this.actions.instantiation.invokeFunction(accessor => frame.toggleTools(accessor, this.area));
		}
		this.updateToolsToggle();
		if (focused && frame.toolsOpen) { frame.focusToolsClose(); }
	}

	private openFolderInTools(directory: string): void {
		const target = this.selected;
		const frame = this.contentVisible && this.home.element.hidden && target ? this.frames.get(target) : undefined;
		if (!frame) {
			this.actions.openFolder(directory);
			return;
		}
		const project = this.projects.get(target!.uri);
		const baseUri = project ? URI.parse(project.uri) : undefined;
		const uri = baseUri?.scheme === Schemas.vscodeRemote
			? baseUri.with({ path: directory, query: '', fragment: '' })
			: URI.file(directory);
		const folder: BotChatToolsFolder = { uri, name: basename(uri) || directory, fsPath: directory };
		if (frame instanceof LaunchpadFolderFrame) {
			void frame.openFolder(folder);
		} else {
			void this.actions.instantiation.invokeFunction(accessor => frame.openFolder(accessor, this.area, folder));
		}
		this.updateToolsToggle();
	}

	private toolsFolderTarget(target: Selection): BotChatToolsFolder | undefined {
		const project = this.projects.get(target.uri);
		if (!project) { return undefined; }
		if (target.kind === 'bot') {
			const group = this.groups.find(g => g.key === target.key);
			const chat = group?.sessions.find(item => item.id === target.id);
			const folderPath = this.chatFolderPath(project, chat);
			if (folderPath) {
				const uri = URI.file(folderPath);
				return { uri, name: basename(uri) || folderPath, fsPath: folderPath };
			}
		}
		if (project.kind === 'folder' && !project.builtin) {
			const uri = URI.parse(project.uri);
			return { uri, name: project.name, fsPath: uri.scheme === 'file' ? uri.fsPath : project.path };
		}
		if (project.managed && project.path) {
			const uri = URI.file(project.path);
			return { uri, name: basename(uri) || project.name, fsPath: project.path };
		}
		return undefined;
	}

	private makeToolsContext(target: Selection, kind: EntryKind, id: string, label: string, entryId?: string): (accessor: ServicesAccessor) => BotChatToolsContext {
		return accessor => ({
			t: this.t,
			kind,
			label,
			id,
			projectUri: target.uri,
			entryId,
			isPlatform: () => this.platform,
			folderTarget: () => this.toolsFolderTarget(target),
			owner: () => this.owner,
			instantiation: this.actions.instantiation,
			contextMenu: this.contextMenu,
			notifications: this.notifications,
			commands: this.commands,
			groups: accessor.get(IEditorGroupsService),
			onDidChangeOpen: open => {
				if (this.selected === target) {
					this.updateToolsToggle();
				} else {
					const frame = this.frames.get(target);
					if (frame instanceof BotChatFrame) { frame.setToolsInset(open ? 0 : (this.toolsDock.offsetWidth || 36)); }
				}
			},
			onDidCollapseFromButton: () => {
				if (this.selected === target && !this.toolsToggle.hidden) {
					this.toolsToggle.focus({ preventScroll: true });
				}
			},
		});
	}

	private mount(target: Selection, group: Group): void {
		const { uri } = target;
		const project = this.projects.get(uri)!;
		if (group.kind === 'folder') {
			const folder = new LaunchpadFolderFrame(this.actions.instantiation, this.area, this.body, project, this.owner, this.t,
				this.makeToolsContext(target, 'folder', target.uri, this.t('File preview', '文件预览')));
			this.frames.set(target, folder);
			folder.setVisible(false);
			if (target === this.selected) { this.updateToolsToggle(); }
			void folder.ready.then(() => {
				if (this._store.isDisposed || this.frames.get(target) !== folder) { return; }
				if (target === this.selected) {
					this.placeholder.hidden = true; this.remember(target, group);
					folder.setVisible(this.contentVisible);
					this.updateToolsToggle();
				}
				if (this.visible) { this.prepare.schedule(); }
			});
			return;
		}
		const kind = group.kind;
		const requestContext = (frame: BotChatFrame) => this.makeToolsContext(target, kind, frame.request, workbenchLabels(kind, this.t).preview, group.entryId);
		let created!: BotChatFrame;
		created = new BotChatFrame(kind, this.actions, this.body, this.entryName(project, kind, group.entryId), {
			owner: this.owner, uri, projectId: group.projectId, entryId: group.entryId,
			conversationId: kind === 'bot' ? target.id : undefined,
			explicitConversation: kind === 'bot' ? (target.standby || target.explicit === true) : undefined,
		}, id => {
			if (target.waitingForInstall) { return; }
			const changed = target.id !== id;
			const firstRecord = !target.id && !!id;
			target.id = id;
			const pending = target.pending; target.pending = undefined;
			if (pending) { this.dispatchHistory(target, pending); }
			// A fresh Workflow is already on the form and may emit no second selection receipt.
			if (!pending || group.kind === 'workflow' && pending.action === 'new' && !id) {
				if (changed || !target.saved) { this.remember(target, group); }
			}
			if (this.selected === target) {
				this.placeholder.hidden = true;
				if (changed) {
					target.revealRecord = firstRecord && !pending && this.contentVisible;
					this.render();
				}
				this.updateToolsToggle();
			}
			if (this.visible && !this.prepare.isScheduled() && (changed || target.standby || this.selected === target)) { this.prepare.schedule(); }
			// Pinning from the rail can update an already warm page without activating it.
			if ((!target.standby || target.pinPending) && hasHistory(group.kind) && this.visible) { this.reload.schedule(); }
			target.pinPending = false;
		}, reason => this.failed(target, reason), !!target.standby, accessor => requestContext(created)(accessor));
		this.frames.set(target, created);
		if (target === this.selected) { this.updateToolsToggle(); }
	}

	private failed(target: Selection, reason: string): void {
		this.frames.deleteAndDispose(target);
		if (target === this.selected) { this.updateToolsToggle(); }
		if (target.waitingForInstall || storeInstallation(target.uri)) { return; }
		if (target.standby && this.visible && !this._store.isDisposed) {
			this.failedStandby.add(JSON.stringify([target.key, target.uri]));
			this.prepare.schedule();
		}
		if (target !== this.selected || target.kind === 'folder' || this._store.isDisposed) { return; }
		const t = this.t;
		const message = reason !== 'upgrade' || target.kind === 'kanban' ? workbenchLabels(target.kind, t).failed : target.kind === 'workflow'
			? t('Update this project’s CLI to open workflows in the workbench.', '请更新项目的 CLI 以在工作台打开工作流。')
			: t('Update this project’s CLI to chat in the launchpad.', '请更新项目的 CLI 以在启动台中对话。');
		this.showRetry(message, () => {
			const group = this.groups.find(g => g.key === target.key && g.uris.includes(target.uri));
			if (group) { void this.open(group, target.uri, group.sessions.find(chat => chat.id === target.id), undefined, target.shortcut, target.explicit); }
		});
	}

	private showRetry(message: string, retry: () => void): void {
		this.placeholder.hidden = false;
		this.placeholder.replaceChildren(element('p', '', message), button(this.t('Retry', '重试'), 'refresh', retry));
	}
}
