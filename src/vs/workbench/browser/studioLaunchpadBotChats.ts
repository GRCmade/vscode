/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/studioHistoryRow.css';
import './media/studioLaunchpadBotChats.css';
import { bindHistoryMenu, createHistoryRow, historyBusy, historyLimitFor, historyPager, historyPageSize, historyResult, renderHistoryResult, renderHistoryWorktree } from './studioHistoryRow.js';
import { type IAction, Separator, toAction } from '../../base/common/actions.js';
import { mainWindow } from '../../base/browser/window.js';
import { RunOnceScheduler } from '../../base/common/async.js';
import { groupByMap } from '../../base/common/collections.js';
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
import { entryKinds, workbenchEntries, WorkbenchCatalogue, type Chat, type EntryKind, type Group, type RefreshReason, type WorkbenchEntry } from './studioLaunchpadWorkbenchCatalogue.js';
import { StudioGitTitle } from './studioGitTitle.js';
import { LaunchpadFolderFrame } from './studioLaunchpadFolderFrame.js';
import { BotChatActions, BotChatFrame, entryWorkbenches, type BotChatRequest, type WorkbenchKind } from './studioLaunchpadBotChatFrame.js';
import type { EntryNavigation, BotChatPreview, BotChatToolsContext, BotChatToolsFolder } from './studioLaunchpadBotChatTools.js';
import { edition, isPlainFolder, LaunchpadProject, projectMark, typeLabel } from './studioLaunchpadCards.js';
import { STEAMHARNESS_ICON_DATA_URI } from '../common/studioBranding.js';
import { studioBotIcon } from '../common/studioProjectIcons.js';
import { WorkbenchHover, tipLine } from './studioWorkbenchHover.js';
import { WorkbenchOrder } from './studioWorkbenchOrder.js';
import { setActionLoading, StudioLoading } from './studioLoading.js';
import { newTaskLabel, WorkbenchHome, type WorkbenchHomeItem } from './studioLaunchpadHome.js';
import { LaunchpadLibrary } from './studioLaunchpadLibrary.js';
import { displayVersion, libraryVariants, type LibraryVariant } from './studioLaunchpadVariants.js';
import { button, element, icon, LaunchpadLabel, LaunchpadPicker, type LaunchpadSearch, type LaunchpadSearchOption, type HistoryHit } from './studioLaunchpadPicker.js';
import { onDidChangeStoreUpgrade, projectAvatarSource, storeInstallation, type StudioProjectEntry } from './studioProjectDetails.js';
import type { LaunchpadState } from './studioLaunchpadView.js';

import { readWorkbenchSnapshot, removeSnapshotEntry, writeWorkbenchSnapshot, type PreviewEntry, type WorkbenchLocation } from './studioWorkbenchSnapshot.js';

interface Selection {
	kind: EntryKind; key: string; uri: string; id?: string; visit: number; shortcut?: boolean;
	explicit?: boolean;
	waitingForInstall?: boolean;
	clickedCopy?: { uri: string; id: string };
	revealRecord?: boolean;
	saved?: boolean; standby?: boolean; pending?: BotChatRequest; pinPending?: boolean;
}
interface RowIdentity {
	role: 'folder' | 'workingProject' | 'project' | 'source' | 'entry' | 'instance';
	card: LaunchpadProject;
}
interface EntryCopy extends LaunchpadProject {
	group: Group;
	hostUri: string;
	orderKey: string;
	parentProject?: LaunchpadProject;
	identities: readonly RowIdentity[];
}
type ChatAction = 'rename' | 'pin' | 'export' | 'new';
type EntryOpenResult = 1 | 'cancelled' | undefined;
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

// History follows the underlying record when the active copy changes. A new pin starts at the top.
function pinnedKey(group: Group, chat: Chat): string {
	return JSON.stringify([group.key, chat.id, chat.pinnedAt]);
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
	private get joinedGroups(): Group[] { return [...this.sources.values()].flatMap(source => source.joinedGroups); }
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
	private readonly order: WorkbenchOrder;
	private linked = new Set<string>();
	private readonly projects = new Map<string, LaunchpadProject>();
	readonly workspace: HTMLButtonElement;
	private readonly toolsDock = element('div', 'lp-chat-tools-dock');
	private readonly toolsToggle: HTMLButtonElement;
	private readonly toolsToggleIcon = icon('layout-sidebar-right-off');
	private readonly gitTitle: StudioGitTitle;
	get gitPreview(): HTMLElement { return this.gitTitle.element; }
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
	readonly returnToSource: HTMLButtonElement;
	private back?: { key: string; uri: string; id?: string; destination: string };
	private sourceRequest = 0;
	private pending?: { kind: EntryKind; uri: string; entryId?: string; newTask?: boolean; preview?: LaunchpadProject; navigation?: EntryNavigation; complete?(result?: EntryOpenResult): void };
	private readonly imports = new Map<string, { added: number; reveal: boolean; source?: 'folderImport' | 'signIn' }>();
	private readonly guestFolderImports = new Set<string>();
	private readonly retryImports = this._register(new RunOnceScheduler(() => this.applyImports(), 0));

	constructor(private readonly t: LaunchpadLabel, sidebarScroll: HTMLElement, private readonly commands: ICommandService, private readonly picker: LaunchpadPicker, private readonly commandCenter: LaunchpadSearch, private readonly contextMenu: IContextMenuService,
		private readonly actions: BotChatActions, private readonly notifications: INotificationService, private readonly activate: () => void, private readonly library: (uri?: string) => void, private readonly reveal: ((p: LaunchpadProject) => void) | undefined,
		private readonly copyPath: (p: LaunchpadProject) => void, private readonly membershipChanged: () => void,
		importProjects: (fromLibrary: () => void) => void,
		private readonly createFolderBot: (project: LaunchpadProject) => Promise<void>) {
		super();
		this.addLabel = t('Add to Workbench', '加入工作台');
		this.returnToSource = this.tool(t('Back to source', '返回来源'), 'arrow-left', () => {
			const back = this.back;
			const group = back && this.groups.find(item => item.key === back.key && item.uris.includes(back.uri));
			if (group) {
				this.back = undefined;
				void this.open(group, back.uri, group.sessions.find(item => item.id === back.id), undefined, false, true);
			}
		});
		this.returnToSource.classList.add('lp-entry-return');
		this.returnToSource.hidden = true;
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
		this.gitTitle = this._register(new StudioGitTitle(this.actions.instantiation, t, () => {
			const target = this.selected;
			const frame = target && this.frames.get(target);
			if (!this.contentVisible || !this.home.element.hidden) { return; }
			if (frame instanceof LaunchpadFolderFrame && frame.git) { void frame.openTool('git'); }
			else if (target?.kind === 'bot' && frame instanceof BotChatFrame) {
				if (frame.folderGit?.status || frame.git?.id === target.id && frame.git?.repository) {
					this.actions.instantiation.invokeFunction(accessor => frame.openGit(accessor, this.area));
				} else if (frame.git && frame.git.id === target.id) {
					// Older project CLIs own the comparison dialog.
					frame.post({ action: 'git-preview', id: target.id });
				}
			}
		}));
		this.gitPreview.classList.add('lp-chat-git');
		this.workingFolder = this.tool(t('Open working folder', '打开工作文件夹'), 'folder', () => {
			const folder = this.selectedChatFolder();
			if (folder) { this.openFolderInTools(folder.fsPath, folder.name); }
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
		this.order = this._register(new WorkbenchOrder(actions.storage, t, () => {
			this.render();
			this.saveSnapshot();
		}, active => {
			this.tips.setDragging(active);
			this.hover.cancel();
			this.pointed = undefined;
		}));
		this.order.listen(this.tree, sidebarScroll);
		this.order.listen(this.home.element, this.home.element);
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
			if (!(frame instanceof BotChatFrame)) { return false; }
			const group = this.groups.find(g => g.key === this.selected?.key);
			const activeKey = group?.entryId ? `${this.selected.uri}#entry=${group.entryId}` : this.selected.uri;
			// Embedded execution belongs to this board's dock, not the target's own workbench.
			if (this.selected.kind === 'kanban' && (!group || projectKey !== activeKey)) { return false; }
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
		if (!visible || suspended || this.contentVisible !== active) { this.order.cancel(); }
		this.order.setScope(owner, state.workbenchScope);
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
				this.guestFolderImports.clear();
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
					const order = new Map([...state.recent, ...state.builtinProjects ?? []].map((project, i) => [this.projectUri(project), i]));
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
			this.owner = owner; this.navigation++; this.frames.clearAndDisposeAll(); this.selected = undefined; this.cancelPending();
			this.back = undefined; this.projects.clear(); this.linked.clear(); this.expandedProjects.clear(); this.historyLimits.clear();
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
			this.gitTitle.update();
			this.cancelReveal(); this.navigation++; this.cancelPending(); this.fallback.cancel();
		}
		if (this.selected && !this.selected.waitingForInstall && wasActive !== this.contentVisible) { this.frames.get(this.selected)?.setVisible(this.contentVisible); }
		if (!wasActive && this.contentVisible && !this.selected) { this.load.schedule(); }
		if (!wasActive && this.contentVisible && this.selected) { this.updateToolsToggle(); }
		if (!this.visible) {
			if (before) {
				this.clearStandby();
				this.load.cancel(); this.reload.cancel(); this.navigation++; this.cancelPending();
				for (const source of this.sources.values()) { source.invalidate(); }
			}
			// Settings may remain open until shutdown. Persist a confirmed folder without mounting a hidden frame.
			if (!suspended && this.imports.size) { this.applyImports(state.recent); }
			return;
		}
		this.projects.clear();
		for (const project of [...state.recent, ...state.builtinProjects ?? [], ...state.windows]) {
			const uri = this.projectUri(project);
			if (uri && workbenchEntries(project).length && (project.builtin || !this.projects.has(uri))) { this.projects.set(uri, project); }
		}
		for (const uri of this.guestFolderImports) {
			const project = this.projects.get(uri);
			if (!project || !isPlainFolder(project)) { this.guestFolderImports.delete(uri); }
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

	/** Never recover a sign-in candidate from saved selection, history or a different window. */
	signInFolder(): string | undefined {
		const target = this.selected;
		if (this.owner !== 'local' || target?.kind !== 'folder' || this.pending || !this.guestFolderImports.has(target.uri)) { return undefined; }
		const project = this.projects.get(target.uri);
		return project && isPlainFolder(project) && this.sources.get('folder')?.isJoined(target.uri, project) ? target.uri : undefined;
	}

	/** Only explicit opens and committed imports can add projects. History refreshes never undo a removal. */
	addProjects(uris: readonly string[], reveal: boolean, source?: 'folderImport' | 'signIn'): void {
		if (!uris.length) { return; }
		if (source === 'signIn' && (this.selected || this.pending || this.intent || !this.restoring)) { reveal = false; }
		if (reveal) { this.cancelReveal(); this.cancelPending(); }
		for (const uri of new Set(uris)) {
			this.imports.set(uri, { added: Date.now(), reveal: reveal && uri === uris[0], source });
		}
		this.applyImports();
		if (reveal && this.contentVisible) {
			const source = this.pending && this.sources.get(this.pending.kind);
			if (this.pending && source?.ready(this.pending.uri, this.pending.entryId)) { this.reconcile(); }
			else if (this.pending || this.imports.get(uris[0])?.reveal) { this.beginSwitch(); }
		}
	}

	private cancelReveal(): void {
		for (const request of this.imports.values()) { request.reveal = false; }
	}

	/** A folder is context for its Bots, not an implicit Workbench member. */
	private instanceFolder(project: LaunchpadProject): LaunchpadProject | undefined {
		if (!project.managed || !project.parentUri) { return undefined; }
		const folder: LaunchpadProject = { kind: 'folder', uri: project.parentUri, path: project.path, name: basename(URI.parse(project.parentUri)) };
		const uri = this.actions.localUri(folder);
		const parent = uri && this.projects.get(uri);
		return parent && parent.kind === 'folder' ? parent : folder;
	}

	private dismissFolderPrompt(project: LaunchpadProject): void {
		const folder = this.instanceFolder(project);
		if (folder) { this.actions.storage.remove(this.folderPromptKey(folder), StorageScope.PROFILE); }
	}

	private applyImports(hiddenRecent?: readonly LaunchpadProject[]): void {
		if (!this.visible && !hiddenRecent) { return; }
		const changed = new Set<WorkbenchCatalogue>();
		const now = Date.now();
		let retry = Infinity;
		for (const [uri, request] of this.imports) {
			if (hiddenRecent && request.source !== 'signIn') { continue; }
			const project = hiddenRecent ? hiddenRecent.find(row => this.actions.localUri(row) === uri) : this.projects.get(uri);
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
			if (request.source === 'signIn' && (!isPlainFolder(project) || project.storeImported || project.projectId)) { continue; }
			const entries = workbenchEntries(project);
			const entry = entries.find(e => e.primary) ?? entries[0];
			if (!entry) { continue; }
			const source = this.sources.get(entry.type)!;
			if (request.source === 'folderImport' && this.owner === 'local' && entry.type === 'folder') { this.guestFolderImports.add(uri); }
			this.dismissFolderPrompt(project);
			if (!source.isJoined(uri, project, entry.entryId)) {
				source.setJoined(uri, project, entry.entryId, true);
				if (entry.type === 'folder' && this.folderBotsAvailable && request.source !== 'signIn') {
					// Batch imports can be opened individually, even after restarting Studio.
					this.actions.storage.store(this.folderPromptKey(project), true, StorageScope.PROFILE, StorageTarget.MACHINE);
				}
				changed.add(source);
			}
			if (request.reveal && this.contentVisible) {
				this.cancelPending();
				this.pending = { kind: entry.type, uri, entryId: entry.entryId };
			} else if (request.reveal && hiddenRecent) {
				this.saveSelection({ kind: 'folder', uri, projectId: '', entryId: '' });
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
			if (source.resolvingRemote || !source.refreshing && (refreshAll || !source.loaded || source.failed)) { this.refresh(source); }
		}
		this.reconcile();
	}, 0));

	private projectUri(project: LaunchpadProject): string | undefined {
		return project.remote ? project.uri : this.actions.localUri(project);
	}

	private updateTargets(source: WorkbenchCatalogue): void {
		// An explicit preview needs a runtime, not a membership. Keep it only while requested or mounted.
		const pending = this.pending;
		source.update([...this.projects].flatMap(([uri, project]) => workbenchEntries(project).flatMap(entry => {
			if (entry.type !== source.kind) { return []; }
			const joined = source.isJoined(uri, project, entry.entryId);
			const requested = pending?.preview && pending.uri === uri && pending.preview.projectId === project.projectId
				&& pending.kind === entry.type && pending.entryId === entry.entryId;
			if (!joined && !requested && !source.groups.some(group => group.uris.includes(uri) && group.entryId === entry.entryId
				&& group.projectId === project.projectId && this.cached(group, uri))) { return []; }
			return [{ uri, projectId: project.projectId, entryId: entry.entryId, joined }];
		})));
	}

	isJoined(project: LaunchpadProject, entry: WorkbenchEntry): boolean {
		const uri = this.projectUri(project);
		return !!uri && !!this.sources.get(entry.type)?.isJoined(uri, project, entry.entryId);
	}

	/** Only user-opened pages count. A running sibling entry wins over an idle one. */
	boardStates(): ReadonlyMap<string, 'open' | 'running'> {
		const states = new Map<string, 'open' | 'running'>();
		for (const [target, frame] of this.frames) {
			if (target.kind !== 'kanban' || target.standby || !(frame instanceof BotChatFrame) || !frame.connected) { continue; }
			const group = this.sources.get('kanban')?.groups.find(item => item.key === target.key);
			if (!group || group.unavailable) { continue; }
			const uri = this.projects.get(target.uri)?.uri;
			if (uri && states.get(uri) !== 'running') { states.set(uri, frame.running ? 'running' : 'open'); }
		}
		return states;
	}

	actionLabel(project: LaunchpadProject, entry: WorkbenchEntry): string {
		if (!this.isJoined(project, entry)) { return this.addLabel; }
		return entry.type === 'folder' ? this.t('Browse folder', '浏览文件夹') : workbenchLabels(entry.type, this.t).open;
	}

	entryGlyph(kind: EntryKind): string { return kind === 'folder' ? 'folder' : entryWorkbenches[kind].glyph; }

	private cancelPending(): void {
		this.pending?.complete?.('cancelled');
		this.pending = undefined;
	}

	private navigate(from: Selection, navigation: EntryNavigation): Promise<EntryOpenResult> | undefined {
		const group = this.groups.find(g => g.key === from.key && g.uris.includes(from.uri));
		const project = this.projects.get(from.uri);
		const kind = navigation.runId ? 'workflow' : navigation.conversationId ? 'bot' : 'kanban';
		const entry = project && workbenchEntries(project).find(item => item.type === kind && item.entryId === navigation.entryId);
		if (!project || !entry || !group || group.projectId !== navigation.projectId) { return undefined; }
		this.back = { key: group.key, uri: from.uri, id: from.id, destination: navigation.entryId };
		return new Promise(resolve => {
			const timer = mainWindow.setTimeout(() => {
				if (this.pending?.navigation === navigation) { this.pending = undefined; this.empty(); }
				resolve(undefined);
			}, 30000);
			this.openPreview(project, entry, navigation, result => { mainWindow.clearTimeout(timer); resolve(result); });
		});
	}

	openPreview(project: LaunchpadProject, entry: WorkbenchEntry, navigation?: EntryNavigation, complete?: (result?: EntryOpenResult) => void): void {
		const uri = this.projectUri(project);
		const current = uri && this.projects.get(uri);
		if (!this.visible || !uri || !current || current.projectId !== project.projectId ||
			!workbenchEntries(current).some(item => item.type === entry.type && item.entryId === entry.entryId)) { complete?.(); return; }
		const source = this.sources.get(entry.type)!;
		if (!navigation) { this.back = undefined; }
		this.cancelReveal();
		this.cancelPending();
		this.pending = { kind: entry.type, uri, entryId: entry.entryId, preview: current, navigation, complete };
		this.updateTargets(source);
		if (source.ready(uri, entry.entryId) && !navigation) { this.reconcile(); }
		else { this.beginSwitch(); this.refresh(source); }
	}

	joinAndReveal(project: LaunchpadProject, entry: WorkbenchEntry, newTask = false): void {
		const uri = this.projectUri(project);
		const current = uri && this.projects.get(uri);
		const { type: kind, entryId } = entry;
		if (!this.visible || !uri || !current || current.projectId !== project.projectId ||
			!workbenchEntries(current).some(e => e.type === kind && e.entryId === entryId)) { return; }
		const source = this.sources.get(kind)!;
		this.cancelReveal();
		this.cancelPending();
		this.pending = { kind, uri, entryId, newTask };
		this.dismissFolderPrompt(current);
		if (!source.isJoined(uri, current, entryId)) {
			source.setJoined(uri, current, entryId, true);
			this.updateTargets(source);
			this.membershipChanged();
		}
		if (source.ready(uri, entryId)) { this.reconcile(); }
		else {
			if (!this.load.isScheduled()) { this.refresh(source); }
			this.beginSwitch();
		}
	}

	refreshActivity(): void {
		for (const source of this.sources.values()) {
			if (source.kind !== 'folder') { this.refresh(source, 'activity'); }
		}
	}

	private refresh(source: WorkbenchCatalogue, reason: RefreshReason = 'load'): void {
		if (!this.visible || this._store.isDisposed) { return; }
		const navigation = this.navigation;
		const requested = this.pending?.navigation;
		const protectedIds = [...this.frames.keys()].flatMap(target => target.kind === source.kind && !target.standby && target.id ? [target.id] : []);
		// The selected conversation is still open for archive purposes between runtimes.
		const waiting = this.selected;
		if (waiting?.waitingForInstall && waiting.kind === source.kind && waiting.id && !this.frames.has(waiting)) { protectedIds.push(waiting.id); }
		void source.refresh(this.commands, changed => {
			if (!this.visible || this._store.isDisposed || this.sources.get(source.kind) !== source) { return; }
			if (!source.failed) { this.trimFrames(navigation); }
			if (changed) { this.commandCenter.update(); }
			if (changed || this.pending?.kind === source.kind || (this.selected?.waitingForInstall && this.selected.kind === source.kind)) { this.reconcile(source, requested); }
		}, protectedIds, reason);
	}

	private get selectionKey(): string { return 'studio.launchpad.selection:' + JSON.stringify(this.owner); }

	private isJoinedGroup(group: Group, uri: string): boolean {
		const project = this.projects.get(uri);
		return !!project && !!this.sources.get(group.kind)?.isJoined(uri, project, project.entries?.length ? group.entryId : undefined);
	}

	private remember(target: Selection, group: Group): void {
		if (this.selected !== target || target.pending || this._store.isDisposed || !this.isJoinedGroup(group, target.uri)) { return; }
		this.saveSelection({ kind: target.kind, uri: target.uri, projectId: group.projectId, entryId: group.entryId, id: target.id, shortcut: target.shortcut });
	}

	private saveSelection(selection: WorkbenchLocation): void {
		const value = JSON.stringify(selection);
		if (this.actions.storage.get(this.selectionKey, StorageScope.PROFILE) === value) { return; }
		this.actions.storage.store(this.selectionKey, value, StorageScope.PROFILE, StorageTarget.MACHINE);
		this.persist.schedule();
	}

	private saveSnapshot(): void {
		if (this.scope && !this.suspended && !this.incomplete && this.loaded && ![...this.sources.values()].some(s => s.failed || s.resolvingRemote)) {
			const copies = this.copies();
			const variants = this.copyVariants(copies);
			writeWorkbenchSnapshot(this.actions.storage, this.scope, copies.filter(copy => !copy.remote).map(copy => ({
				...copy, location: this.rowLocation(copy, variants.get(copy.uri)),
				position: this.order.position(copy.pinnedAt ? 'pinned' : 'projects', copy.orderKey),
			})), (group, chat) => this.order.position('pinned-chats', pinnedKey(group, chat)), this.selected);
		}
	}

	override dispose(): void {
		this.cancelPending();
		if (this.persist.isScheduled()) { this.saveSnapshot(); }
		super.dispose();
	}

	private previewAction(item: PreviewEntry, id?: string, shortcut = false): void {
		if (!this.preview.includes(item)) { return; }
		this.showProjectArea();
		this.cancelReveal();
		this.cancelPending();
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
			const parent: LaunchpadProject | undefined = item.parentProject && { ...item.parentProject, kind: 'folder', path: '', uri: '' };
			const row = LaunchpadLibrary.indexRow(project(item), t, 'entry',
				() => this.previewAction(item), { parent, location: item.location, showType: false });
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
					if (chat.gitWorktree) { renderHistoryWorktree(link, t('Git worktree', 'Git 工作树')); }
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
			if (chat.gitWorktree) { renderHistoryWorktree(open, t('Git worktree', 'Git 工作树')); }
			const row = createHistoryRow(open, text);
			row.classList.add('lp-chat-row');
			return row;
		};
		section('pinned-chats', t('Pinned history', '已固定记录'), history.filter(i => i.chat.pinnedAt)
			.sort((a, b) => (a.chat.position ?? -1) - (b.chat.position ?? -1) || b.chat.pinnedAt! - a.chat.pinnedAt!).map(shortcut));
		section('pinned', t('Pinned projects', '已固定项目'), rows.filter(row => row.workbenchPinnedAt)
			.sort((a, b) => (a.position ?? -1) - (b.position ?? -1) || b.workbenchPinnedAt! - a.workbenchPinnedAt!).map(entry));
		section('projects', t('Workbench projects', '工作台项目'), rows.filter(row => !row.workbenchPinnedAt)
			.sort((a, b) => (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER)).map(entry));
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
		const avatar = this.entryAvatar(project, project.entries?.find(e => e.type === kind && e.entryId === entryId));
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

	private restore(): boolean {
		if (!this.restoring && !this.intent) { return false; }
		const explicit = !!this.intent?.id;
		const saved = this.intent ?? this.actions.storage.getObject<WorkbenchLocation>(this.selectionKey, StorageScope.PROFILE);
		if (!saved) { return false; }
		const group = this.joinedGroups.find(g => g.kind === saved.kind && !g.unavailable && g.uris.includes(saved.uri)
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

	private reconcile(refreshed?: WorkbenchCatalogue, requested?: EntryNavigation): void {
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
			if (!groups.some(g => !g.denied && g.key === target.key && g.uris.includes(target.uri))) { this.frames.deleteAndDispose(target); }
		}
		if (this.selected && !groups.some(g => !g.denied && g.key === this.selected?.key && g.uris.includes(this.selected.uri))) {
			this.navigation++; this.selected = undefined;
		}
		if (this.intent && this.contentVisible && !this.pending && this.selected) {
			if (this.restore()) { return; }
			if (!this.preview.length) { this.intent = undefined; }
		}
		const target = this.pending;
		if (target) {
			const source = this.sources.get(target.kind)!;
			// A background read can predate the linked turn. Wait for the read queued by this click.
			if (target.navigation && (refreshed !== source || requested !== target.navigation)) { this.render(); return; }
			if (source.failed && target.navigation) {
				this.pending = undefined; target.complete?.(); this.empty(); return;
			}
			if (source.ready(target.uri, target.entryId)) {
				this.pending = undefined;
				const group = source.groups.find(g => g.uris.includes(target.uri) && (!target.entryId || g.entryId === target.entryId));
				if (group && !group.unavailable) {
					if (target.navigation) {
						const nav = target.navigation;
						const id = nav.runId ?? nav.conversationId;
						const chat = id && group.sessions.find(item => item.id === id && !item.im && (!item.executingUri || item.executingUri === target.uri));
						if (group.projectId !== nav.projectId || id && !chat) { target.complete?.(); this.empty(); return; }
						const opening = this.open(group, target.uri, chat || undefined, undefined, false, true);
						const visit = this.navigation;
						const complete = (ok: boolean) => target.complete?.(visit !== this.navigation ? 'cancelled' : ok ? 1 : undefined);
						void opening.then(async () => {
							if (visit !== this.navigation) { complete(false); return; }
							const active = this.selected;
							const frame = active && this.frames.get(active);
							const ok = active?.key === group.key && active.uri === target.uri && frame instanceof BotChatFrame && await frame.navigate(nav);
							complete(ok && this.selected === active);
						}).catch(() => complete(false));
						return;
					}
					this.selectEntry(group, target.uri, target.newTask); return;
				}
				target.complete?.();
				if (group?.remote) { this.remoteRetry(group, target.uri, target.newTask); return; }
				if (target.kind !== 'folder') { this.notifications.warn(workbenchLabels(target.kind, this.t).check); }
			}
		} else if (!this.selected && (this.home.element.hidden || this.intent) && this.contentVisible && ![...this.imports.values()].some(request => request.reveal)) {
			if (this.restore()) { return; }
			if (this.restoring && !this.fallback.isScheduled()) { this.fallback.schedule(); }
			if (!this.loaded || (this.incomplete || [...this.sources.values()].some(source => source.resolvingRemote)) && this.restoring && (this.intent || this.actions.storage.get(this.selectionKey, StorageScope.PROFILE))) {
				this.render(); this.empty(); return;
			}
			this.restoring = false;
			this.intent = undefined;
			this.preview = [];
			const latest = latestChat(this.joinedGroups);
			if (latest) {
				const { group, chat } = latest;
				const uri = group.uris.reduce((a, b) => (this.projects.get(b)?.lastOpened ?? 0) > (this.projects.get(a)?.lastOpened ?? 0) ? b : a);
				void this.open(group, uri, chat, undefined, false, false);
				return;
			}
			const first = this.copies().find(copy => !hasHistory(copy.group.kind) && !copy.group.unavailable);
			if (first) { this.selectEntry(first.group, first.hostUri); return; }
		}
		this.render(!!refreshed);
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
			if (kind !== 'folder' && source.failed && !this.projects.get(uri)?.remote) {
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

	get page(): 'workbench' | 'workbenchHome' | 'newTask' {
		if (this.home.element.hidden) { return 'workbench'; }
		return this.newTask ? 'newTask' : 'workbenchHome';
	}

	showHome(newTask = false): void {
		this.cancelReveal();
		this.cancelPending();
		this.leaveProject();
		this.back = undefined;
		this.newTask = newTask;
		this.area.hidden = true;
		this.home.element.hidden = false;
		this.home.element.scrollTop = 0;
		this.activate();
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
		const items: (WorkbenchHomeItem & { rank: number })[] = [];
		for (const project of projects) {
			const { type, entryId } = project.entry;
			const source = this.sources.get(type)!;
			const uri = this.projectUri(project)!;
			const blocked = source.blocked.some(item => item.uri === uri && (!item.entryId || item.entryId === entryId));
			const location = variants.get(project.uri)?.location;
			const group = project.remote ? source.groups.find(item => item.uris.includes(uri) && item.entryId === entryId) : undefined;
			const detail = [typeLabel(type, this.t), project.remote ? this.remoteLabel(group) : project.builtin ? this.t('Built-in', '内置项目') : project.distribution && edition(project, this.t),
				displayVersion(project.version), location || (!project.builtin && !project.remote && project.path)].filter(Boolean).join(' · ');
			const pinnedAt = source.pinnedAt(uri, project, entryId);
			const section = pinnedAt ? 'pinned' : 'projects';
			const orderKey = source.orderKey(uri, project, entryId);
			items.push({
				project, detail, blocked, key: JSON.stringify([project.uri, project.projectId, type, entryId]), pinnedAt, rank: this.order.rank(section, orderKey),
				bindMenu: row => {
					this.bindProjectMenu(row, type, uri, entryId);
					this.order.bind(row, section, orderKey);
				},
				open: () => {
					if (this.sources.get(type) !== source || !this.contentVisible || this.home.element.hidden || !this.isJoined(project, project.entry)) { return; }
					if (blocked) { this.actions.workspace(project, entryId); return; }
					this.joinAndReveal(project, project.entry, this.newTask);
				},
			});
		}
		this.home.update(items.sort((a, b) => Number(!!b.pinnedAt) - Number(!!a.pinnedAt) || a.rank - b.rank ||
			(b.pinnedAt ?? 0) - (a.pinnedAt ?? 0)), this.newTask, !this.suspended, this.incomplete);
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
				name: this.entryName(project, entry.type, entry.entryId, !joined), avatarUrl: this.entryAvatar(project, item) }];
		}));
	}

	async searchMessages(query: string): Promise<readonly HistoryHit[]> {
		if (query && (!this.visible || !this.sources.get('bot')?.joinedGroups.some(group => group.sessions.length))) { return []; }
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
							glyph: copy.remote ? 'remote' : workflow ? this.entryGlyph(kind) : studioBotIcon, avatarUrl: copy.remote ? undefined : copy.avatarUrl, run: () => start(copy) })),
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
			results.push({ id: JSON.stringify([copy.group.key, chat.id, copy.hostUri]), label, glyph: copy.remote ? 'remote' : workflow ? 'history' : 'comment',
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
				label: copy.name, description, glyph: copy.remote ? 'remote' : this.entryGlyph(copy.group.kind), avatarUrl: copy.remote ? undefined : projectAvatarSource(copy.avatarUrl, copy.projectType),
				alwaysShow: !!query && [copy.group.entryId, copy.group.kind, typeLabel(copy.group.kind, t), copy.projectId, copy.version, edition(copy, t)].some(value => value?.toLocaleLowerCase().includes(needle)),
				run: () => { const group = current(copy); if (group) { this.selectEntry(group, copy.hostUri); } },
			});
		}
		for (const source of this.sources.values()) {
			for (const blocked of source.joinedBlocked) {
				const project = this.projects.get(blocked.uri);
				if (!project) { continue; }
				options.push({ id: JSON.stringify(['blocked', source.kind, blocked.uri, blocked.entryId]), glyph: 'lock',
					section: t('Workbench projects', '工作台项目'), label: this.entryName(project, source.kind, blocked.entryId), description: project.path,
					run: () => { if (this.sources === membership && source.joinedBlocked.includes(blocked)) { this.actions.workspace(project, blocked.entryId); } },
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
				description: [typeLabel(project.entry.type, t), project.remote ? this.remoteLabel() : project.builtin ? t('Built-in', '内置项目') : project.distribution && edition(project, t), displayVersion(project.version), project.path].filter(Boolean).join(' · '),
				glyph: project.remote ? 'remote' : this.entryGlyph(project.entry.type), avatarUrl: project.remote ? undefined : projectAvatarSource(project.avatarUrl, project.entry.type),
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
				const detail = [typeLabel(project.projectType, t), project.remote ? this.remoteLabel() : project.builtin ? t('Built-in', '内置项目') : project.managed ? project.path : project.distribution && edition(project, t), displayVersion(project.version), location].filter(Boolean).join(' · ');
				if (first) { list.append(element('small', 'lp-chat-option-heading', label)); }
				first = false;
				const row = button('', '', () => {
					if (this.sources !== membership || !this.visible || !row.isConnected) { return; }
					select(project);
				}, 'lp-index-row');
				const caption = element('span', 'lp-chat-option-caption');
				caption.append(element('span', 'lp-ellipsis', project.name), element('small', 'lp-ellipsis', detail));
				row.append(project.remote ? icon('remote') : projectMark(project), caption, joining ? element('span', 'lp-chat-join', t('Add', '加入')) : icon('chevron-right'));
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
		for (const group of this.joinedGroups) {
			for (const hostUri of group.uris) {
				const project = this.projects.get(hostUri);
				if (!project) { continue; }
				const entry = project.entries?.find(e => e.type === group.kind && e.entryId === group.entryId);
				const name = this.entryName(project, group.kind, group.entryId);
				const identities = this.rowIdentities(project, group.kind, entry);
				const source = this.sources.get(group.kind)!;
				const pinnedAt = source.pinnedAt(hostUri, project, entry?.entryId);
				copies.push({ ...project, group, hostUri, name, pinnedAt, identities, orderKey: source.orderKey(hostUri, project, entry?.entryId),
					parentProject: identities.length > 1 ? identities[0].card : undefined, avatarUrl: identities.at(-1)!.card.avatarUrl,
					projectType: group.kind === 'folder' ? undefined : group.kind, entries: entry ? [entry] : undefined, entryTypes: [group.kind] });
			}
		}
		const position = (copy: EntryCopy) => copy.parentProject?.entries?.findIndex(entry => entry.entryId === copy.group.entryId) ?? 0;
		return copies.sort((a, b) => order.get(a.hostUri)! - order.get(b.hostUri)! || position(a) - position(b));
	}

	private entryAvatar(project: LaunchpadProject, entry?: StudioProjectEntry): string | undefined {
		if (project.managed && project.botSource) { return project.botSource.entryAvatarUrl; }
		return entry?.avatarUrl ?? project.avatarUrl;
	}

	/** Rows show the endpoints; the hover explains the entire path without creating new runtime targets. */
	private rowIdentities(project: LaunchpadProject, kind: EntryKind, entry?: StudioProjectEntry): RowIdentity[] {
		if (kind === 'folder') { return [{ role: 'folder', card: project }]; }
		if (project.managed) {
			const folder = this.instanceFolder(project) ?? { kind: 'folder', uri: '', path: '', name: basename(URI.file(project.path)) };
			const source = project.botSource;
			const trail: RowIdentity[] = [{ role: 'folder', card: folder }];
			if (!source) {
				trail.push({ role: 'instance', card: { ...project, avatarUrl: this.entryAvatar(project, entry) } });
				return trail;
			}
			const origin = { ...project, name: source.name, projectType: 'bot' };
			// Two copies can have identical names, IDs and icons. Only the host can confirm directory identity.
			if (source.sameDirectory) { trail[0] = { role: 'workingProject', card: origin }; }
			else { trail.push({ role: 'source', card: origin }); }
			trail.push({ role: 'entry', card: { ...origin, name: source.entryName, avatarUrl: source.entryAvatarUrl } });
			return trail;
		}
		if (entry && ((project.entries?.length ?? 0) > 1 || entry.avatarUrl && entry.avatarUrl !== project.avatarUrl)) {
			return [{ role: 'project', card: project }, { role: 'entry', card: { ...project, name: entry.name, projectType: kind, avatarUrl: entry.avatarUrl } }];
		}
		return [{ role: 'project', card: { ...project, projectType: kind, avatarUrl: this.entryAvatar(project, entry) } }];
	}

	private identityLabel(identity: RowIdentity): string {
		switch (identity.role) {
			case 'folder': return this.t('Working directory', '工作目录');
			case 'workingProject': return this.t('Working project', '工作项目');
			case 'project': return this.t('Project', '项目');
			case 'source': return this.t('Source project', '来源项目');
			case 'instance': return this.t('Bot instance', 'Bot 分身');
			case 'entry': {
				const type = typeLabel(identity.card.projectType, this.t);
				return this.t(`${type} entry`, `${type} 入口`);
			}
		}
	}

	private copyVariants(copies: EntryCopy[]): Map<string, LibraryVariant> {
		// Sibling entries share a location. Only different project copies need a disambiguating label.
		const projects = new Map(copies.map(copy => [copy.hostUri, copy.managed ? copy : copy.parentProject ?? copy]));
		const variants = libraryVariants([...projects.values()], this.t);
		// Two instances can share both their name and their directory. Never show their workspace UUIDs.
		for (const peers of groupByMap([...projects.values()], p => JSON.stringify([p.name, p.path])).values()) {
			if (peers.length < 2) { continue; }
			peers.sort((a, b) => a.uri.localeCompare(b.uri)).forEach((project, index) => {
				const variant = variants.get(project.uri)!;
				const label = this.instanceFolder(project)?.name ?? variant.version ?? variant.edition;
				variant.location = `${label} · ${index + 1}`;
			});
		}
		return variants;
	}

	private rowLocation(copy: EntryCopy, variant?: LibraryVariant): string | undefined {
		if (variant || !copy.managed) { return variant?.location; }
		const folder = copy.parentUri && copy.parentProject?.name;
		return folder && !copy.name.startsWith(folder + ' · ') ? folder : undefined;
	}

	private historyCopies(copies: EntryCopy[]): Map<Chat, EntryCopy> {
		const selection = copies.find(p => this.isSelected(p));
		// Copies in one group share the same session objects, including their persisted pins.
		const shortcuts = new Map<Chat, EntryCopy>();
		for (const copy of copies) {
			if (copy.group.unavailable && !copy.group.stale) { continue; }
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
		const uri = this.projectUri(expected);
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
			detail: project.remote ? this.t('The remote project and its tasks will stay in the library.', '远程项目及其任务仍会保留在项目仓库中。') : this.t('This removes only the Workbench entry, not the files on disk.', '仅从工作台移除，不会删除本机文件。'),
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
				return frame instanceof BotChatFrame && (frame.running || frame.canStopBoard);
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
		if (this.scope) {
			removeSnapshotEntry(this.actions.storage, this.scope, kind, uri, entryId);
			this.preview = [];
		}
		if (kind === 'folder') {
			this.guestFolderImports.delete(uri);
			this.actions.storage.remove(this.folderPromptKey(latest), StorageScope.PROFILE);
		}
		if (this.pending?.uri === uri && this.pending.kind === kind && this.pending.entryId === entryId) { this.cancelPending(); }
		this.membershipChanged();
		this.updateTargets(source);
		this.reconcile();
		this.refresh(source);
	}

	private remoteLabel(group?: Group): string {
		if (group?.stale) {
			return group.offline ? this.t('Host offline. Showing the last synced tasks.', '主机离线，显示上次同步的任务。')
				: this.t('Reconnecting. Showing the last synced tasks.', '正在重连，显示上次同步的任务。');
		}
		return group?.offline ? this.t('Remote host offline', '远程主机离线') : group?.unavailable
			? this.t('Remote project unavailable', '远程项目不可用') : this.t('Remote execution', '远程执行');
	}

	private remoteMark(group?: Group): HTMLElement {
		const mark = icon(group?.unavailable ? 'remote-explorer' : 'remote');
		mark.classList.add('lp-workbench-remote');
		mark.title = mark.ariaLabel = this.remoteLabel(group);
		return mark;
	}

	private updateCurrentName(name = '', preview = false, group?: Group): void {
		this.currentName.querySelector('.lp-workbench-remote')?.remove();
		if (group?.remote) { this.currentName.prepend(this.remoteMark(group)); }
		if (this.currentLabel.textContent !== name) { this.currentLabel.textContent = name; }
		this.currentName.title = group?.remote ? [name, this.remoteLabel(group)].join(' · ') : name;
		this.currentName.hidden = !name;
		this.currentName.disabled = preview;
		this.currentName.ariaLabel = preview ? this.currentName.title : `${this.currentName.title} · ${this.t('Project actions', '项目操作')}`;
	}

	private selectedChatFolder() {
		const target = this.selected;
		if (target?.kind !== 'bot') { return; }
		const project = this.projects.get(target.uri);
		const group = this.groups.find(group => group.key === target.key);
		if (!project || !group?.uris.includes(target.uri)) { return; }
		return this.chatFolder(project, group.sessions.find(item => item.id === target.id));
	}

	private chatFolder(project: LaunchpadProject, chat?: Chat) {
		if (project.remote || !this.actions.localUri(project)) { return; }
		const fsPath = project.managed && !chat?.gitWorktree ? (project.path || chat?.workdir) : chat?.workdir;
		if (!fsPath) { return; }
		const uri = URI.file(fsPath);
		// A worktree borrows only the source folder's name. All operations use the checkout.
		const worktree = chat?.gitWorktree && chat.worktreeName;
		return { uri, fsPath, name: worktree || basename(uri) || fsPath, linked: !!worktree };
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
				toAction({ id: 'studio.workbench.reveal', label: project.remote ? this.t('Copy project link', '复制项目链接') : this.reveal ? this.t('Show in file manager', '在文件管理器中显示') : this.t('Copy path', '复制路径'),
					class: project.remote ? 'codicon codicon-link' : 'codicon codicon-folder-opened', run: () => { if (current()) { (project.remote ? this.copyPath : this.reveal ?? this.copyPath)(project); } } }),
			];
			// Home rows survive history refreshes. Resolve the live entry when the menu opens.
			const group = source.groups.find(g => g.uris.includes(uri) && (!entryId || g.entryId === entryId));
			if (group && kind === 'kanban') {
				const target = this.cached(group, uri);
				const frame = target && !target.standby && this.frames.get(target);
				if (target && frame instanceof BotChatFrame && frame.connected) {
					if (frame.canStopBoard) {
						actions.push(new Separator(), toAction({ id: 'studio.kanban.stop', class: 'codicon codicon-debug-stop',
							label: this.t('Stop Kanban', '停止看板'), run: () => {
								if (current() && this.frames.get(target) === frame) { frame.stopBoard(); }
							} }));
					} else if (!frame.dirty) {
						actions.push(new Separator(), toAction({ id: 'studio.kanban.close', class: 'codicon codicon-close',
							label: this.t('Close Kanban', '关闭看板'), run: () => {
								if (!current() || this.frames.get(target) !== frame || frame.dirty) { return; }
								this.frames.deleteAndDispose(target);
								if (this.selected === target) { this.showHome(); } else { this.render(); }
							} }));
					}
				}
			}
			if (group && !project.remote && hasHistory(kind)) {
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

	/** Resolve the registered copy on click, never by a display name or an ID shared by multiple installations. */
	private async openBotSource(uri: string, row: HTMLButtonElement, openEntry: boolean): Promise<void> {
		if (row.ariaBusy === 'true') { return; }
		const membership = this.sources, visit = this.navigation, request = ++this.sourceRequest;
		setActionLoading(row, true);
		const target = await this.commands.executeCommand<{ projectId: string; entryId: string; projectDirectory?: string } | undefined>(
			'studio.internalResolveFolderBotUsage', uri).catch(() => undefined).finally(() => setActionLoading(row, false));
		if (!this.visible || this._store.isDisposed || membership !== this.sources || visit !== this.navigation || request !== this.sourceRequest) { return; }
		const instance = this.projects.get(uri);
		if (!instance?.managed || !instance.botSource || !membership.get('bot')?.isJoined(uri, instance)) { return; }
		const project = target && (typeof target.projectDirectory === 'string' && target.projectDirectory
			? this.projects.get(URI.file(target.projectDirectory).toString())
			: [...this.projects.values()].find(p => p.builtin && p.projectId === target.projectId));
		const entry = project && workbenchEntries(project).find(item => item.type === 'bot' && item.entryId === target?.entryId);
		if (!target || !project || !entry || project.managed || project.projectId !== target.projectId ||
			(instance.projectId && instance.projectId !== target.projectId)) {
			this.notifications.warn(this.t('This Bot source is unavailable. Check the project in Library.', '此 Bot 的来源不可用，请在仓库中检查项目。'));
			return;
		}
		if (openEntry) { this.openPreview(project, entry); }
		else { this.library(project.uri); }
	}

	private revealHistory(copy: EntryCopy, row: HTMLButtonElement): void {
		const { group, hostUri } = copy;
		const first = group.sessions[0];
		if (!first || group.unavailable) { this.selectEntry(group, hostUri); return; }
		if (!group.sessions.some(chat => !chat.pinnedAt)) {
			const pinned = this.tree.querySelector<HTMLElement>(`[data-chat-focus="${CSS.escape('pin:' + group.key + ':' + first.id)}"]`);
			if (pinned) { this.revealRow(pinned); pinned.focus({ preventScroll: true }); }
			return;
		}
		if (row.getAttribute('aria-expanded') !== 'true') { row.click(); }
		const history = row.parentElement?.querySelector<HTMLElement>('.lp-chat-history');
		const record = history?.querySelector<HTMLElement>('[aria-current=true]') ?? history?.querySelector<HTMLElement>('.lp-chat-link');
		record?.focus({ preventScroll: true });
		record?.scrollIntoView({ block: 'nearest' });
	}

	private bindProjectActions(line: HTMLElement, row: HTMLButtonElement, kind: EntryKind, uri: string, entryId: string | undefined, identities: readonly RowIdentity[], copy?: EntryCopy): void {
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
		const labels = identities.map(identity => this.identityLabel(identity));
		const blocked = !copy && kind !== 'folder' ? workbenchLabels(kind, this.t).blocked : undefined;
		const description = identities.map(({ card }, i) => `${labels[i]}: ${card.name}`);
		if (blocked) { description.push(blocked); }
		row.ariaDescription = description.join(' · ');
		const open = () => copy ? this.selectEntry(copy.group, uri) : this.actions.workspace(project, entryId);
		const openIdentity = (role: RowIdentity['role']) => {
			switch (role) {
				case 'project': return details();
				case 'source': case 'workingProject': return void this.openBotSource(uri, row, false);
				case 'folder': {
					const folder = this.instanceFolder(project);
					const entry = folder && workbenchEntries(folder).find(e => e.type === 'folder');
					if (!project.managed) { open(); }
					else if (folder && entry && this.isJoined(folder, entry) && this.projects.get(this.actions.localUri(folder)!) === folder) { this.openPreview(folder, entry); }
					else { this.openFolderInTools(project.path); }
					return;
				}
				case 'entry': if (project.managed) { void this.openBotSource(uri, row, true); return; }
			}
			open();
		};
		this.tips.bind(row, card => {
			const heading = element('div', 'lp-tip-heading');
			card.append(heading);
			if (project.managed && project.botSource) {
				const title = button('', '', () => { this.tips.hide(); open(); }, 'lp-tip-line lp-tip-action');
				title.append(element('span', '', project.name));
				heading.append(title);
			}
			for (const [index, identity] of identities.entries()) {
				const line = button('', '', () => { this.tips.hide(); openIdentity(identity.role); }, 'lp-tip-line lp-tip-identity lp-tip-action');
				line.dataset.identity = identity.role;
				line.append(projectMark(identity.card), element('span', '', identity.card.name), element('small', '', labels[index]));
				(heading.firstChild ? card : heading).append(line);
			}
			heading.append(pin);
			if (blocked) { card.append(tipLine('lock', blocked, () => { this.tips.hide(); open(); })); }
			if (copy && hasHistory(kind)) {
				const count = copy.group.sessions.length;
				card.append(tipLine('comment-discussion', kind === 'bot' ? this.t(`${count} chats`, `${count} 条对话`) : this.t(`${count} runs`, `${count} 条运行记录`),
					() => { this.tips.hide(); this.revealHistory(copy, row); }));
			}
			if (project.path) { card.append(tipLine('folder', project.path, () => { this.tips.hide(); this.openFolderInTools(project.path); })); }
			card.append(button(this.t('Project details', '项目详情'), 'settings-gear', details, 'lp-tip-details'));
		});
	}

	private status(row: HTMLButtonElement, copy: EntryCopy): void {
		const statuses = element('span', 'lp-index-status');
		const dot = (state: string, label: string) => {
			const mark = element('span', `lp-index-dot lp-index-dot-${state}`); mark.title = label; statuses.append(mark);
		};
		const live = copy.group.sessions.filter(chat => active(chat) && (!chat.executingUri || chat.executingUri === copy.hostUri));
		const board = copy.group.kind === 'kanban' && this.cached(copy.group, copy.hostUri);
		const page = board && !board.standby && this.frames.get(board);
		if (live.some(chat => chat.status === 'waiting')) { dot('waiting', this.t('Waiting for input', '待处理')); }
		if (!copy.group.unavailable && (copy.group.kanbanRunning || page instanceof BotChatFrame && page.running)) { dot('running', this.t('Kanban running', '看板正在运行')); }
		else if (live.some(chat => chat.status === 'running' || chat.status === 'background')) { dot('running', this.t('Task running', '任务正在运行')); }
		else if (copy.windowId !== undefined || page && page.connected) { dot('open', this.t('Open', '已打开')); }
		if (copy.group.kind === 'bot' && this.linked.has(copy.uri)) { dot('linked', this.t('Bot linked to chat', 'Bot 已加入对话')); }
		if (statuses.childElementCount) {
			row.ariaDescription = [row.ariaDescription, ...Array.from(statuses.children, e => e.getAttribute('title'))].filter(Boolean).join(' · ');
			row.append(statuses);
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

	private indexLine(copy: EntryCopy, variant?: LibraryVariant): HTMLElement {
		const line = element('div', 'lp-index-line');
		const key = this.entryKey(copy.group, copy.hostUri);
		const collapsible = hasHistory(copy.group.kind) && copy.group.sessions.some(chat => !chat.pinnedAt);
		const row = LaunchpadLibrary.indexRow(copy, this.t, 'entry', event => {
			if (!collapsible || copy.group.unavailable && !copy.group.stale) { this.selectEntry(copy.group, copy.hostUri); return; }
			const selection = event.detail > 0 ? row.ownerDocument.getSelection() : null;
			if (selection && !selection.isCollapsed && row.contains(selection.anchorNode)) { return; }
			this.tips.hide();
			if (this.expandedProjects.has(key)) { this.expandedProjects.delete(key); } else { this.expandedProjects.add(key); }
			updateHistory();
		}, { parent: copy.parentProject, variant, location: this.rowLocation(copy, variant), showType: false });
		if (collapsible) {
			// Repeated clicks toggle the list. Keep ordinary drag selection available for copying.
			row.addEventListener('mousedown', event => {
				if (event.button === 0 && event.detail > 1) { event.preventDefault(); }
			});
		}
		row.dataset.uri = copy.hostUri; row.dataset.entry = copy.group.entryId;
		row.dataset.kind = copy.group.kind;
		this.watchIntent(row, copy);
		this.bindProjectActions(line, row, copy.group.kind, copy.hostUri, copy.entries?.[0]?.entryId, copy.identities, copy);
		const selected = this.isSelected(copy);
		if (selected) {
			row.dataset.selected = 'true';
			if (!copy.group.sessions.some(chat => chat.id === this.selected?.id)) { row.setAttribute('aria-current', 'page'); }
		}
		if (copy.remote) {
			const detail = this.remoteLabel(copy.group);
			const caption = row.querySelector('.lp-index-caption');
			caption?.append(this.remoteMark(copy.group));
			if (copy.group.unavailable) { caption?.append(element('small', 'lp-ellipsis', copy.group.offline ? this.t('Offline', '离线') : copy.group.stale ? this.t('Reconnecting', '重连中') : this.t('Unavailable', '不可用'))); }
			row.ariaDescription = [row.ariaDescription, detail].filter(Boolean).join(' · ');
		}
		this.status(row, copy);
		this.order.bind(row, copy.pinnedAt ? 'pinned' : 'projects', copy.orderKey);
		let history: HTMLElement | undefined;
		const updateHistory = () => {
			const expanded = this.expandedProjects.has(key);
			if (collapsible) { row.setAttribute('aria-expanded', String(expanded)); }
			if (!expanded) { history?.remove(); return; }
			history ??= this.projectHistory(copy);
			line.append(history);
		};
		if (hasHistory(copy.group.kind) && (collapsible || !copy.managed && !copy.group.sessions.length || copy.group.unavailable)) { updateHistory(); }
		return line;
	}

	private projectHistory(copy: EntryCopy): HTMLElement {
		const workflow = copy.group.kind === 'workflow';
		const history = element('div', 'lp-chat-history'); history.setAttribute('role', 'group'); history.ariaLabel = workflow ? this.t('Runs', '运行记录') : this.t('Conversations', '对话');
		const records = copy.group.sessions.filter(chat => !chat.pinnedAt);
		if (!copy.group.unavailable && !records.length) { history.append(element('small', 'lp-chat-none', workflow ? this.t('No runs yet', '暂无运行记录') : this.t('No conversations yet', '暂无对话'))); }
		history.append(...this.historyRows(historyKey(copy.group, copy.hostUri), records, chat => this.row(copy, chat)));
		if (copy.group.unavailable) {
			const retry = button(this.t('Retry', '重试'), 'refresh', () => this.refresh(this.sources.get(copy.group.kind)!, 'retry'));
			if (copy.group.stale) { retry.title = retry.ariaDescription = this.remoteLabel(copy.group); }
			history.append(retry);
		}
		return history;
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

	private render(refreshHover = false): void {
		if (!refreshHover || this.preview.length) { this.tips.hide(); }
		if (!this.home.element.hidden) { this.renderHome(); }
		this.returnToSource.hidden = !this.back || !this.home.element.hidden || !this.groups.some(group =>
			group.key === this.back?.key && group.uris.includes(this.back.uri));
		if (this.preview.length && (this.incomplete || !this.loaded || this.suspended)) {
			this.folderBot.hidden = this.workspace.hidden = this.workingFolder.hidden = this.toolsDock.hidden = this.toolsToggle.hidden = true;
			this.gitTitle.update();
			this.renderPreview();
			return;
		}
		const t = this.t;
		const previous = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.chatFocus : undefined;
		const nodes = document.createDocumentFragment();
		for (const source of this.sources.values()) {
			if (source.failed && source.hasMembers && source.kind !== 'folder') {
				nodes.append(button(workbenchLabels(source.kind, t).retry, 'refresh', () => this.refresh(source)));
			}
		}
		const copies = this.copies();
		const selection = copies.find(p => this.isSelected(p));
		const active = this.selected;
		const current = active && this.projects.get(active.uri);
		const target = active && this.groups.find(group => group.key === active.key && group.uris.includes(active.uri));
		this.workspace.hidden = !target;
		this.workspace.title = this.workspace.ariaLabel = current?.remote ? t('Open remote project', '打开远程项目') : t('Open workspace', '打开工作区');
		this.updateToolsToggle(!!target);
		const folder = this.selectedChatFolder();
		this.workingFolder.hidden = !folder;
		if (folder) {
			const label = this.t('Open working folder', '打开工作文件夹');
			this.workingFolder.classList.toggle('lp-worktree-folder', folder.linked);
			if (this.workingFolderName.textContent !== folder.name) {
				const suffix = folder.linked ? folder.name.lastIndexOf(' (') : -1;
				if (suffix > 0) {
					this.workingFolderName.replaceChildren(element('span', 'lp-worktree-base', folder.name.slice(0, suffix)),
						element('span', 'lp-worktree-suffix', folder.name.slice(suffix)));
				} else {
					this.workingFolderName.textContent = folder.name;
				}
			}
			this.workingFolder.title = this.workingFolder.ariaLabel = `${label} · ${folder.fsPath}`;
		}
		if (this.selected) { this.frames.get(this.selected)?.refreshTools(); }
		this.updateFolderBot();
		this.updateCurrentName(current && target ? this.entryName(current, target.kind, target.entryId) : undefined, !selection, target);
		this.element.dataset.kind = target?.kind ?? '';
		const section = (key: string, title: string, entries: HTMLElement[]) => {
			if (entries.length) { nodes.append(LaunchpadLibrary.section(key, title, entries, this.expansion, false, 'lp-workbench-')); }
		};
		const shortcuts = this.historyCopies(copies);
		const recent = [...shortcuts].filter(([chat]) => !chat.pinnedAt).sort(([a], [b]) => b.updatedAt - a.updatedAt);
		section('pinned-chats', t('Pinned history', '已固定记录'), [...shortcuts].filter(([chat]) => chat.pinnedAt > 0)
			.sort(([a, left], [b, right]) => this.order.rank('pinned-chats', pinnedKey(left.group, a)) - this.order.rank('pinned-chats', pinnedKey(right.group, b))
				|| b.pinnedAt - a.pinnedAt || b.updatedAt - a.updatedAt)
			.map(([chat, copy]) => this.row(copy, chat, true)));
		const variants = this.copyVariants(copies);
		const entries = copies.map(copy => ({ key: copy.orderKey, time: copy.pinnedAt, line: this.indexLine(copy, variants.get(copy.uri)) }));
		for (const source of this.sources.values()) {
			if (source.kind === 'folder') { continue; }
			for (const item of source.joinedBlocked) {
				const p = this.projects.get(item.uri);
				if (!p) { continue; }
				const name = this.entryName(p, source.kind, item.entryId);
				const check = button('', 'lock', () => this.actions.workspace(p, item.entryId), 'lp-chat-blocked');
				const entry = p.entries?.find(entry => entry.type === source.kind && entry.entryId === item.entryId);
				const identities = this.rowIdentities(p, source.kind, entry);
				if (identities.length > 1) { check.prepend(projectMark(identities[0].card), projectMark(identities.at(-1)!.card)); }
				check.append(element('span', 'lp-ellipsis', name));
				const line = element('div', 'lp-index-line');
				this.bindProjectActions(line, check, source.kind, item.uri, item.entryId, identities);
				const time = source.pinnedAt(item.uri, p, item.entryId);
				const key = source.orderKey(item.uri, p, item.entryId);
				this.order.bind(check, time ? 'pinned' : 'projects', key);
				entries.push({ key, time, line });
			}
		}
		for (const key of ['pinned', 'projects'] as const) {
			const title = key === 'pinned' ? t('Pinned projects', '已固定项目') : t('Workbench projects', '工作台项目');
			section(key, title, entries.filter(item => !!item.time === (key === 'pinned'))
				.sort((a, b) => this.order.rank(key, a.key) - this.order.rank(key, b.key) || (b.time ?? 0) - (a.time ?? 0)).map(item => item.line));
		}
		section('recent', t('Recents', '最近'), this.historyRows('recent', recent, ([chat, copy]) => this.row(copy, chat, true)));
		this.tree.replaceChildren(nodes);
		if (refreshHover) { this.tips.refresh(this.tree); }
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
		const open = button('', '', () => {
			if (group.stale) { this.refresh(this.sources.get(group.kind)!, 'retry'); return; }
			void this.open(group, copy.hostUri, chat, undefined, shortcut, true);
		}, 'lp-chat-link');
		open.dataset.chatFocus = `${shortcut ? 'pin' : 'chat:' + copy.hostUri}:${group.key}:${chat.id}`;
		this.watchIntent(open, copy);
		open.setAttribute('aria-current', String(selected)); open.title = shortcut ? `${title} · ${copy.name}` : title;
		if (!group.stale) { open.setAttribute('aria-haspopup', 'menu'); }
		const readOnly = chat.im ? t('IM · Read-only', 'IM · 只读') : undefined;
		const projectLabel = [copy.name, copy.remote && this.remoteLabel(), readOnly].filter(Boolean).join(' · ');
		const workingFolder = workflow ? undefined : this.chatFolder(copy, chat);
		const folderPath = workingFolder?.fsPath;
		const text = element('span', 'lp-chat-text');
		text.append(element('span', '', title));
		if (shortcut) {
			const mark = copy.remote && !recent ? this.remoteMark() : projectMark(copy);
			mark.classList.add('lp-chat-project-mark');
			open.append(mark);
			if (copy.remote && recent) { open.append(this.remoteMark()); }
			if (!recent) { text.append(element('small', '', projectLabel)); }
		}
		open.append(text);
		if (readOnly && !shortcut) { open.append(element('small', '', readOnly)); }
		const details = recent ? [projectLabel, historyResult(chat.status, t)].filter(Boolean).join(' · ') : copy.remote ? projectLabel : copy.name;
		if (!recent) {
			renderHistoryResult(open, chat.status, t);
		}
		const worktree = workingFolder && chat.gitWorktree ? t('Git worktree', 'Git 工作树') : undefined;
		if (worktree) { renderHistoryWorktree(open, worktree); }
		if (recent || folderPath) {
			open.ariaDescription = [recent ? details : undefined, worktree, folderPath].filter(Boolean).join(' · ');
		}
		const controls = chat.im || group.stale ? undefined : element('div', 'lp-row-tools');
		if (!group.stale && shortcut && chat.pinnedAt) { this.order.bind(open, 'pinned-chats', pinnedKey(group, chat)); }
		const row = createHistoryRow(open, text, controls);
		row.classList.add('lp-chat-row');
		if (group.stale) {
			open.ariaDescription = this.remoteLabel(group);
			open.title = [title, open.ariaDescription, t('Retry', '重试')].join(' · ');
			return row;
		}
		if (folderPath) {
			const folder = this.tool(`${t('Open working folder', '打开工作文件夹')} · ${folderPath}`, 'folder', () => this.openFolderInTools(folderPath, workingFolder?.name));
			folder.removeAttribute('title');
			open.removeAttribute('title');
			folder.classList.add('lp-folder-link');
			folder.dataset.chatFocus = `folder:${open.dataset.chatFocus}`;
			row.classList.toggle('lp-chat-shortcut', shortcut);
			open.after(folder);
		}
		this.tips.bind(folderPath ? row : open, card => {
			card.append(tipLine(workflow ? 'history' : 'comment-discussion', title, () => { this.tips.hide(); open.click(); }),
				tipLine(copy.remote ? 'remote' : folderPath ? 'project' : 'folder', details, () => { this.tips.hide(); this.library(copy.uri); }));
			if (folderPath) { card.append(tipLine('folder', folderPath, () => { this.tips.hide(); this.openFolderInTools(folderPath, workingFolder?.name); })); }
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
			const items: IAction[] = chat.im ? [download] : [action('rename', t('Rename', '重命名')),
				action('pin', chat.pinnedAt ? t('Unpin', '取消置顶') : t('Pin to top', '置顶')), download];
			if (!chat.im && !copy.remote) {
				items.push(new Separator(), toAction({
					id: workflow ? 'studio.workflowRun.archive' : 'studio.botChat.archive', label: archiveLabel, class: 'codicon codicon-archive',
					enabled: this.archivable(chat), run: () => { if (this.sources === membership && visit === this.navigation) { return this.archive(copy, chat); } return undefined; }
				}));
			}
			this.contextMenu.showContextMenu({ getAnchor: () => point ?? origin, getMenuClassName: () => 'studio-workbench-menu', getActions: () => items, autoSelectItem: !point });
		};
		bindHistoryMenu(row, event => {
			open.focus({ preventScroll: true });
			menu(open, event?.button === 2 ? { x: event.clientX, y: event.clientY } : undefined);
		});
		if (controls) {
			const pin = this.tool(chat.pinnedAt ? t('Unpin', '取消置顶') : t('Pin to top', '置顶'), chat.pinnedAt ? 'pinned' : 'pin', () => invoke('pin'));
			controls.append(pin);
			if (copy.remote) { return row; }
			const archive = this.tool(archiveLabel, 'archive', () => void this.archive(copy, chat));
			archive.disabled = !this.archivable(chat);
			if (archive.disabled) {
				archive.title = workflow ? t('Only finished runs can be archived.', '只能存档已结束的运行记录。') : t('Finish pending work and clear drafts before archiving.', '请先完成待处理任务并清空草稿。');
			}
			controls.append(archive);
		}
		return row;
	}

	private revealSelection(): void {
		this.render();
		const row = this.tree.querySelector<HTMLElement>('.lp-index-row[data-selected=true]');
		if (row) { this.revealRow(row); }
	}

	private revealRow(row: HTMLElement): void {
		const list = row.closest('.lp-index-list');
		if (list?.hasAttribute('hidden')) { list.previousElementSibling?.querySelector('button')?.click(); }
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
			if (row.closest('.lp-order-dragging')) { return; }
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
			// A project may still use a CLI which mounts its board on first paint.
			if (group.kind === 'kanban') { return false; }
			const key = JSON.stringify([group.key, hostUri]);
			return !copy.remote && !storeInstallation(hostUri) && !(group.kind === 'bot' && group.archivedCount && !group.sessions.length) && !this.failedStandby.has(key) && !group.unavailable && !this.sources.get(group.kind)?.failed && !this.cached(group, hostUri)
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
		const retired = idle.slice(maxIdleFrames);
		for (const target of retired) { this.frames.deleteAndDispose(target); }
		if (retired.some(target => target.kind === 'kanban' && !target.standby)) { this.render(true); }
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

	private remoteRetry(group: Group, uri: string, newTask = false): void {
		this.showProjectArea(); this.leaveProject(); this.render();
		this.showRetry(this.remoteLabel(group), () => {
			const current = this.groups.find(item => item.key === group.key);
			if (current) { this.selectEntry(current, uri, newTask); }
		});
	}

	private selectEntry(group: Group, uri: string, newTask = false): void {
		this.cancelPending();
		if (group.unavailable) {
			if (group.remote) {
				this.pending = { kind: group.kind, uri, entryId: group.entryId, newTask };
				this.beginSwitch();
			}
			this.refresh(this.sources.get(group.kind)!, 'retry');
			return;
		}
		if (newTask && hasHistory(group.kind)) { void this.open(group, uri, undefined, 'new'); return; }
		const previous = this.cached(group, uri);
		const chat = previous ? undefined : latestChat([group], uri)?.chat;
		if (!previous && !chat && hasHistory(group.kind) && !this.isJoinedGroup(group, uri)) {
			this.showProjectArea(); this.leaveProject();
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
		if (request.action === 'open' && chat.id === target.id && group?.kind !== 'bot') { return; }
		if (chat.im && request.action !== 'open' && request.action !== 'export') { return; }
		if (request.action === 'pin' && !!chat.pinnedAt === request.pinned) { return; }
		const frame = this.frames.get(target);
		if (frame instanceof BotChatFrame) { frame.post(request); }
	}

	private showProjectArea(): void {
		if (!this.home.element.hidden) {
			this.home.hide();
			this.area.hidden = false;
			this.newTask = false;
			this.updateHomeButton();
		}
		this.activate();
	}

	private async open(group: Group, requested: string, chat?: Chat, action?: ChatAction, shortcut = false, explicit = false): Promise<void> {
		const uri = chat?.executingUri ?? requested;
		if (!this.visible || this._store.isDisposed || group.unavailable || !this.projects.has(uri) || !group.uris.includes(uri)) { return; }
		if (this.back?.uri !== uri || this.back.destination !== group.entryId) { this.back = undefined; }
		this.cancelPending();
		this.cancelReveal();
		this.showProjectArea();
		if (!this.preview.length || this.loaded && !this.incomplete) {
			this.fallback.cancel();
			this.preview = [];
		}
		this.intent = undefined;
		this.restoring = false;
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
			const selecting = frame instanceof BotChatFrame && frame.selecting;
			if (!action && (!chat || chat.id === target.id) && !selecting) {
				if (!explicit && group.kind === 'bot' && frame instanceof BotChatFrame) { frame.post({ action: 'avoid-occupied' }); }
				this.remember(target, group);
				return;
			}
			if (group.kind === 'bot') {
				// The retained page owns all its drafts. Only parking, archiving and
				// closing need a durable flush. Navigation waits for rendering alone.
				if (chat || action) { this.dispatchHistory(target, request); }
				if (frame instanceof BotChatFrame && frame.selecting) {
					if (chat && !action) { target.id = chat.id; this.revealSelection(); }
					this.showProjectTransition(uri, group.kind, group.entryId);
				}
				return;
			}
			const saved = await frame.flush();
			if (visit !== this.navigation || this.frames.get(target) !== frame) { return; }
			if (!saved) { this.notifications.warn(this.t('Workflow parameters are still pending. Try switching runs again shortly.', '工作流参数仍在处理中，请稍后再切换运行记录。')); return; }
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

	private registeredChatFolder(target: Selection): URI | undefined {
		const chat = this.groups.find(group => group.key === target.key && group.uris.includes(target.uri))?.sessions.find(item => item.id === target.id);
		if (!chat?.workdir || chat.im || chat.gitWorktree) { return; }
		const uri = URI.file(chat.workdir);
		const project = this.projects.get(uri.toString());
		if (!project || project.remote || project.builtin || project.managed || project.kind !== 'folder') { return; }
		const registered = URI.parse(project.uri);
		return registered.scheme === Schemas.file && registered.toString() === uri.toString() ? registered : undefined;
	}

	private updateToolsToggle(hasSelection?: boolean): void {
		const selected = this.selected;
		const frame = selected ? this.frames.get(selected) : undefined;
		const project = selected && this.projects.get(selected.uri);
		const available = !project?.remote && (hasSelection ?? !!project) && this.home.element.hidden && !!frame && !selected?.waitingForInstall;
		const botGit = available && frame instanceof BotChatFrame && selected?.kind === 'bot' && frame.git?.id === selected.id ? frame.git : undefined;
		if (frame instanceof BotChatFrame && selected?.kind === 'bot') {
			frame.syncFolderGit(selected.id, available && !botGit ? this.registeredChatFolder(selected) : undefined);
		}
		const folderGit = available && (frame instanceof LaunchpadFolderFrame || frame instanceof BotChatFrame) ? frame.folderGit : undefined;
		const source = botGit?.repository && selected ? {
			repository: botGit.repository, folder: this.toolsFolderTarget(selected)?.uri, draftFolders: this.gitDraftFolders(selected),
			changed: () => {
				const target = this.selected;
				const current = target && this.frames.get(target);
				if (target?.id && current instanceof BotChatFrame && this.contentVisible && current.connected && !current.selecting &&
					current.git?.id === target.id && current.git.repository === botGit.repository) {
					current.post({ action: 'git-refresh', id: target.id });
				}
			},
		} : folderGit;
		this.gitTitle.update(this.contentVisible ? botGit ?? folderGit?.status : undefined, this.contentVisible ? source : undefined, !!botGit);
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

	private openFolderInTools(directory: string, name?: string): void {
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
		const folder: BotChatToolsFolder = { uri, name: name || basename(uri) || directory, fsPath: directory };
		if (frame instanceof LaunchpadFolderFrame) {
			void frame.openFolder(folder);
		} else {
			void this.actions.instantiation.invokeFunction(accessor => frame.openFolder(accessor, this.area, folder));
		}
		this.updateToolsToggle();
	}

	private toolsFolderTarget(target: Selection, assistant = false): BotChatToolsFolder | undefined {
		const project = this.projects.get(target.uri);
		if (!project || project.remote) { return undefined; }
		// Ordinary source projects own their assistant workspace. A linked checkout
		// is the active workspace for every tool, including the assistant.
		const folder = project.kind === 'folder' && !project.builtin && !project.managed;
		const useSource = assistant && folder && (!project.distribution || project.distribution === 'source');
		if (target.kind === 'bot') {
			const group = this.groups.find(g => g.key === target.key);
			const chat = group?.sessions.find(item => item.id === target.id);
			if (chat?.gitWorktree) { return this.chatFolder(project, chat); }
			const workingFolder = !useSource && this.chatFolder(project, chat);
			if (workingFolder) { return workingFolder; }
		}
		if (useSource || !assistant && folder) {
			const uri = URI.parse(project.uri);
			return { uri, name: project.name, fsPath: uri.scheme === 'file' ? uri.fsPath : project.path };
		}
		if (project.managed && project.path) {
			const uri = URI.file(project.path);
			return { uri, name: basename(uri) || project.name, fsPath: project.path };
		}
		return undefined;
	}

	private gitDraftFolders(target: Selection): URI[] {
		const session = this.groups.find(group => group.key === target.key)?.sessions.find(chat => chat.id === target.id);
		// The first send pins the folder. Until then a draft may select
		// another local folder already registered with this workbench.
		if (session?.workdir || session?.messageCount || this.projects.get(target.uri)?.managed) { return []; }
		return Array.from(this.projects.values()).filter(project => project.kind === 'folder' && !project.builtin && !project.managed)
			.map(project => URI.parse(project.uri)).filter(uri => uri.scheme === Schemas.file);
	}

	private makeToolsContext(target: Selection, kind: EntryKind, id: string, label: string, entryId?: string): (accessor: ServicesAccessor) => BotChatToolsContext {
		const project = this.projects.get(target.uri);
		// Built-in builds can move on upgrade. Other copies retain their own entry selection.
		const uri = project?.builtin && project.projectId ? undefined : target.uri;
		const assistantEntry = JSON.stringify([kind, uri, project?.projectId, entryId]);
		return accessor => ({
			t: this.t,
			kind,
			label,
			id,
			projectUri: target.uri,
			entryId,
			assistantEntry,
			isPlatform: () => this.platform,
			folderTarget: tool => this.toolsFolderTarget(target, tool === 'assistant'),
			gitDraftFolders: () => this.gitDraftFolders(target),
			owner: () => this.owner,
			storage: this.actions.storage,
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
				this.makeToolsContext(target, 'folder', target.uri, this.t('File preview', '文件预览')), () => {
					if (target === this.selected && this.frames.get(target) === folder) { this.updateToolsToggle(); }
				});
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
		const created: BotChatFrame = new BotChatFrame(kind, this.actions, this.body, this.entryName(project, kind, group.entryId), {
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
			if (created.selecting) { return; }
			if (kind === 'kanban' && !target.standby) { this.render(true); }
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
		}, reason => this.failed(target, reason), !!target.standby, project.remote ? undefined : accessor => requestContext(created)(accessor), project.remote ? undefined : turn => {
			if (target === this.selected && this.frames.get(target) === created) {
				if (turn && this.contentVisible && this.home.element.hidden && created.git?.id === target.id) {
					this.actions.instantiation.invokeFunction(accessor => created.openGit(accessor, this.area, turn));
				}
				this.updateToolsToggle();
			}
		});
		this.frames.set(target, created);
		if (target === this.selected) { this.updateToolsToggle(); }
	}

	private failed(target: Selection, reason: string): void {
		if (reason === 'selection') {
			// A failed selection must leave the draft-owning document alive.
			const frame = this.frames.get(target);
			if (this.selected === target && !this._store.isDisposed && frame instanceof BotChatFrame) {
				this.showRetry(this.t('The conversation did not open.', '对话未能打开。'), () => {
					if (this.selected !== target || this.frames.get(target) !== frame || !frame.selecting) { return; }
					this.showProjectTransition(target.uri, target.kind, this.groups.find(g => g.key === target.key)?.entryId);
					frame.retrySelection();
				});
			}
			return;
		}
		this.frames.deleteAndDispose(target);
		if (target.kind === 'kanban' && !target.standby && !this._store.isDisposed) { this.render(true); }
		if (target === this.selected) { this.updateToolsToggle(); }
		if (target.waitingForInstall || storeInstallation(target.uri)) { return; }
		if (target.standby && this.visible && !this._store.isDisposed) {
			this.failedStandby.add(JSON.stringify([target.key, target.uri]));
			this.prepare.schedule();
		}
		if (target !== this.selected || target.kind === 'folder' || this._store.isDisposed) { return; }
		const t = this.t;
		const message = this.projects.get(target.uri)?.remote ? t('Could not connect to the remote project.', '无法连接到远程项目。')
			: reason !== 'upgrade' || target.kind === 'kanban' ? workbenchLabels(target.kind, t).failed : target.kind === 'workflow'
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
