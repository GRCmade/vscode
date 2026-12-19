/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { ProjectTransfer } from './studioLaunchpadTransfers.js';
import { addDisposableListener, AnimationFrameScheduler, DisposableResizeObserver, getWindow } from '../../base/browser/dom.js';
import { mainWindow } from '../../base/browser/window.js';
import { RunOnceScheduler } from '../../base/common/async.js';
import { Disposable } from '../../base/common/lifecycle.js';
import type { ICommandService } from '../../platform/commands/common/commands.js';
import type { INotificationService } from '../../platform/notification/common/notification.js';
import type { IQuickInputService } from '../../platform/quickinput/common/quickInput.js';
import { STEAMHARNESS_ICON_DATA_URI } from '../common/studioBranding.js';
import { glyph, LaunchpadProject, openProjectLabel, picture } from './studioLaunchpadCards.js';
import { LaunchpadLibrary, LibraryActions, LibraryProjectCategory } from './studioLaunchpadLibrary.js';
import { workbenchEntries, LaunchpadEntryWorkbench } from './studioLaunchpadBotChats.js';
import type { BotChatActions } from './studioLaunchpadBotChatFrame.js';
import { button, element, icon, LaunchpadLabel, LaunchpadOption, LaunchpadPicker, LaunchpadSearch } from './studioLaunchpadPicker.js';
import { avatar, InboxAction, LaunchpadAccount, LaunchpadInbox, LaunchpadProfile, ProfileActions, StudioNotice } from './studioLaunchpadProfile.js';
import { LaunchpadStore, StoreActions } from './studioLaunchpadStore.js';
import { StudioLaunchpadStoreFrame } from './studioLaunchpadStoreFrame.js';
import { StudioLaunchpadUpdate, type LaunchpadVersion } from './studioLaunchpadUpdate.js';
import { projectAvatarSource } from './studioProjectDetails.js';
import type { LibraryAppearance } from './studioPublishedProjects.js';

export type { LaunchpadProject, LaunchpadAccount, LaunchpadInbox };
export interface LaunchpadToolbar {
	key?: string;
	avatar?: Pick<LaunchpadAccount, 'name' | 'avatarUrl'>;
	unread: boolean;
}
export interface LaunchpadState {
	windows: LaunchpadProject[]; recent: LaunchpadProject[]; platform: boolean; canCreate: boolean;
	builtinProjects?: LaunchpadProject[];
	account?: LaunchpadAccount; inbox?: LaunchpadInbox; notices: StudioNotice[]; notificationUnread: boolean;
	dismissedSocialNoticeIds?: ReadonlySet<string>;
	libraryCategory?: LibraryProjectCategory;
	libraryLoading?: boolean;
	libraryPreview?: boolean;
	libraryAppearance?: LibraryAppearance;
	toolbar?: LaunchpadToolbar;
}
interface LaunchpadActions extends LibraryActions, StoreActions {
	botChats?: BotChatActions;
	rememberRemoteProjects?(owner: string, projects: LaunchpadProject[]): void;
	importLink(): void;
	open(): void; workspace(): void; settings(): void;
	account?(): void;
	profile?: ProfileActions & { readNotice(id: string): void };
	resource(id: 'docs' | 'github' | 'server'): void;
}
type Tab = 'store' | 'library' | 'community' | 'profile' | 'chats' | 'workflows';

export class StudioLaunchpadView extends Disposable {
	readonly element = element('div', 'studio-launchpad');
	private readonly drop = element('div', 'lp-project-drop');
	private readonly tabs = element('nav', 'lp-tabs');
	private readonly panels = element('main', 'lp-panels');
	private readonly commandCenter: HTMLButtonElement;
	private readonly settingsButton: HTMLButtonElement;
	private readonly accountButton: HTMLButtonElement;
	private avatarFace?: { key?: string; initial: string; src?: string };
	private readonly latestNotice: HTMLButtonElement;
	private readonly noticeContent = element('span');
	private readonly bell: HTMLButtonElement;
	private readonly consoleButton: HTMLButtonElement;
	private readonly picker: LaunchpadPicker;
	private readonly search: LaunchpadSearch;
	private readonly store: LaunchpadStore;
	private readonly storePage = element('div', 'lp-store-page');
	private readonly library: LaunchpadLibrary;
	private readonly chats?: LaunchpadEntryWorkbench;
	private readonly workflows?: LaunchpadEntryWorkbench;
	private readonly profile?: LaunchpadProfile;
	private readonly t: LaunchpadLabel;
	private active: Tab = 'library';
	private state?: LaunchpadState;
	private remoteProjects: LaunchpadProject[] = [];
	private remotePending = false;
	private remoteRevision = 0;
	private readonly remoteRefresh = this._register(new RunOnceScheduler(() => { void this.refreshRemoteProjects(); }, 100));

	constructor(language: string, private readonly actions: LaunchpadActions, quickInput: IQuickInputService,
		private readonly commands: ICommandService, private readonly notifications: INotificationService,
		private readonly onlineStore?: StudioLaunchpadStoreFrame, release?: LaunchpadVersion) {
		super();
		const zh = language.toLowerCase().startsWith('zh'), t = this.t = (en, cn) => zh ? cn : en;
		this.picker = new LaunchpadPicker(t);
		this.element.tabIndex = -1; this.element.setAttribute('aria-label', t('Studio Launchpad', 'Studio 启动台'));
		this.element.addEventListener('pointerdown', () => this.element.classList.add('lp-pointer'), true);
		this.element.addEventListener('keydown', () => this.element.classList.remove('lp-pointer'), true);
		const chrome = element('header', 'lp-titlebar');
		const brand = element('span', 'lp-brand'), wordmark = element('span', 'lp-wordmark');
		wordmark.append(element('strong', '', 'SteamHarness'), ' Studio'); brand.append(picture(STEAMHARNESS_ICON_DATA_URI), wordmark);
		const tool = (name: string, glyph: string, run: () => void) => { const b = button('', glyph, run, 'lp-tool'); b.title = name; b.setAttribute('aria-label', name); return b; };
		const resources = element('div', 'lp-resources lp-resources-compact'); resources.setAttribute('role', 'group'); resources.setAttribute('aria-label', t('Resources', '资源'));
		const resource = (id: 'docs' | 'github' | 'server', name: string, glyph: string) => {
			const b = tool(name, glyph, () => actions.resource(id)); b.append(element('span', 'lp-resource-label', name)); return b;
		};
		this.consoleButton = resource('server', t('Web console', 'Web 控制台'), 'link-external'); this.consoleButton.hidden = true;
		resources.append(resource('docs', t('Documentation', '文档'), 'book'), resource('github', 'GitHub', 'github'), this.consoleButton);
		const searchLabel = t('Search projects or commands', '搜索项目或命令');
		this.commandCenter = button('', 'search', () => this.search.show(false), 'lp-command-center');
		this.commandCenter.append(element('span', 'lp-command-label', searchLabel), element('span', 'lp-command-short', t('Search', '搜索')));
		this.commandCenter.title = searchLabel;
		this.commandCenter.setAttribute('aria-label', searchLabel);
		this.commandCenter.setAttribute('aria-haspopup', 'listbox');
		this.commandCenter.setAttribute('aria-expanded', 'false');
		this.search = this._register(new LaunchpadSearch(t, quickInput, this.commandCenter, commands => commands
			? [...this.fileOptions(), ...(this.active === 'chats' && this.chats ? [{ label: t('Add Bot', '添加 Bot'), glyph: 'add', run: () => this.chats?.showAdd() }] : []),
				...(this.active === 'workflows' && this.workflows ? [{ label: t('Add Workflow', '添加 Workflow'), glyph: 'add', run: () => this.workflows?.showAdd() }] : []),
				...(this.state?.platform && this.profile ? [{ label: t('View recent chats', '查看最近会话'), glyph: 'comment', run: () => this.showSocial('activity') }] : [])]
			: [...(this.state?.recent ?? []), ...this.remoteProjects].map(p => ({ id: p.uri, label: p.name, glyph: glyph(p), avatarUrl: projectAvatarSource(p.avatarUrl, p.projectType),
				description: p.path, run: () => this.select('library', p.uri) }))));
		this.bell = tool(t('Studio notifications', 'Studio 通知'), 'bell', () => { this.select('profile'); this.profile?.select('notifications'); });
		this.bell.hidden = !actions.profile;
		this.settingsButton = tool(t('Settings', '设置'), 'settings-gear', actions.settings);
		this.accountButton = tool(t('Studio account', 'Studio 账号'), 'account', actions.account ?? (() => this.select('profile')));
		this.accountButton.hidden = !actions.profile;
		this.accountButton.classList.add('lp-account');
		const utilities = element('div', 'lp-utilities'); utilities.append(resources, this.bell, this.settingsButton, this.accountButton);
		chrome.append(brand, this.commandCenter, utilities);
		const fitResourceLabels = this._register(new AnimationFrameScheduler(chrome, () => {
			if (!chrome.getClientRects().length) { return; }
			// Measure the full labels against the space left by search and the utility buttons.
			resources.classList.remove('lp-resources-compact');
			resources.classList.toggle('lp-resources-compact', resources.scrollWidth > resources.clientWidth);
		}));
		const resize = this._register(new DisposableResizeObserver('StudioLaunchpadView.resourceLabels', () => fitResourceLabels.schedule(), getWindow(chrome)));
		for (const node of [chrome, utilities, resources, this.consoleButton, this.accountButton]) { resize.observe(node); }
		this._register(addDisposableListener(chrome.ownerDocument.fonts, 'loadingdone', () => fitResourceLabels.schedule()));
		const navigation = element('div', 'lp-navigation'); this.tabs.setAttribute('role', 'tablist'); this.tabs.setAttribute('aria-label', t('Launchpad navigation', '启动台导航'));
		let storeTab: HTMLButtonElement | undefined;
		if (actions.botChats) {
			this.chats = this._register(new LaunchpadEntryWorkbench('bot', t, commands, this.picker, this.search, actions.contextMenu, actions.botChats, notifications));
			this.workflows = this._register(new LaunchpadEntryWorkbench('workflow', t, commands, this.picker, this.search, actions.contextMenu, actions.botChats, notifications));
		}
		for (const [id, name] of [['store', t('Store', '商店')], ['library', t('Library', '仓库')], ['community', t('Community', '社区')], ['profile', t('My Studio', '我的')], ['chats', t('Bot Workbench', 'Bot 工作台')], ['workflows', t('Workflow Workbench', 'Workflow 工作台')]] as const) {
			if (id === 'chats' && !this.chats || id === 'workflows' && !this.workflows) { continue; }
			if (id === 'profile' && !actions.profile) { continue; }
			const b = button(name, '', () => this.select(id)); b.id = `lp-tab-${id}`; b.dataset.tab = id; b.setAttribute('role', 'tab'); b.setAttribute('aria-controls', `lp-page-${id}`); this.tabs.append(b);
			if (id === 'store') { storeTab = b; }
		}
		this.tabs.addEventListener('keydown', e => {
			const buttons = Array.from(this.tabs.querySelectorAll('button')), i = buttons.indexOf(document.activeElement as HTMLButtonElement);
			if (i < 0 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) { return; }
			e.preventDefault(); const next = buttons[e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 : (i + (e.key === 'ArrowLeft' ? -1 : 1) + buttons.length) % buttons.length]; next.focus(); this.select(next.dataset.tab as Tab);
		});
		navigation.append(this.tabs);
		this.library = this._register(new LaunchpadLibrary(t, {
			...actions,
			workbenchActions: project => [this.chats, this.workflows].flatMap(workbench => {
				if (!workbench) { return []; }
				const entries = workbenchEntries(project, workbench.kind);
				if (!entries.length) { return []; }
				const workflow = workbench.kind === 'workflow';
				const action = (joined: boolean) => workflow
					? joined ? t('Open workflow', '打开 Workflow') : t('Add to Workflow Workbench', '加入 Workflow 工作台')
					: joined ? t('Open chat', '打开对话') : t('Add to Bot Workbench', '加入 Bot 工作台');
				const label = entries.length === 1 ? action(workbench.isJoined(project, entries[0].entryId))
					: workflow ? t('Workflow Workbench…', 'Workflow 工作台…') : t('Bot Workbench…', 'Bot 工作台…');
				const glyph = workflow ? 'type-hierarchy' : 'comment-discussion';
				const owner = this.state?.account?.workspaceOwner;
				const show = (entryId?: string) => {
					if (owner !== this.state?.account?.workspaceOwner || this.state?.libraryPreview || this.state?.libraryLoading) { return; }
					this.select(workflow ? 'workflows' : 'chats'); workbench.joinAndReveal(project, entryId);
				};
				return [{ id: workflow ? 'workflow' : 'chat', label, glyph, open: (origin: HTMLElement) => {
					if (entries.length === 1) { show(entries[0].entryId); return; }
					this.search.show(false, {
						origin, placeholder: workflow ? t('Choose a workflow', '选择 Workflow') : t('Choose a Bot', '选择 Bot'),
						empty: workflow ? t('No available workflows', '暂无可用的 Workflow') : t('No available Bots', '暂无可用的 Bot'),
						options: () => entries.map(entry => {
							const joined = workbench.isJoined(project, entry.entryId);
							const name = entries.some(other => other !== entry && other.name === entry.name) ? `${entry.name} (${entry.entryId})` : entry.name;
							return { id: entry.entryId, label: name, description: action(joined), glyph: joined ? glyph : 'add', run: () => show(entry.entryId) };
						}),
					});
				} }];
			}),
			openStore: () => { this.select('store'); storeTab?.focus({ preventScroll: true }); },
			readStoreUpdate: project => this.state?.platform ? commands.executeCommand<string>('studio.internalGetStoreProjectUpdate', { uri: project.uri }) : Promise.resolve(undefined),
			installStoreUpdate: (project, install) => commands.executeCommand('studio.upgradeStoreInstallation', { uri: project.uri, waitForInstall: true, install }),
			project: (project, entryId) => project.remote ? this.runRemoteAction('studio.internalOpenRemoteLibraryProject', project) : actions.project(project, entryId),
			openLabel: project => project.remote ? t('Open remote project', '打开远程项目') : actions.openLabel?.(project) ?? openProjectLabel(project, t),
			canRemove: project => project.remote ? !!this.remoteOwner() : actions.canRemove?.(project) ?? true,
			remove: project => project.remote ? this.runRemoteAction('studio.internalRemoveRemoteLibraryProject', project, true) : actions.remove(project),
			importProjects: () => {
				if (!this.state?.platform) { actions.importProjects(); return; }
				const choices = [
					{ label: t('Local import', '本地导入'), description: t('Choose a project folder', '选择项目文件夹'), run: actions.importProjects },
					{ label: t('Link import', '链接导入'), description: t('Paste a Store release link', '粘贴商店版本链接'), run: actions.importLink },
					{ label: t('Remote project', '远程项目'), description: t('Paste a project link or connection code', '粘贴项目链接或连接码'), run: () => this.importRemoteProject() },
				];
				void quickInput.pick(choices, { title: t('Import project', '导入项目') }).then(choice => choice?.run());
			},
		}));
		this._register(addDisposableListener(this.element.ownerDocument, 'visibilitychange', () => this.updateLibraryVisibility()));
		this._register(addDisposableListener(mainWindow, 'focus', () => { if (this.remoteOwner()) { this.remoteRefresh.schedule(); } }));
		this.store = this._register(new LaunchpadStore(t, actions));
		this.storePage.append(this.store.element);
		if (onlineStore) {
			this._register(onlineStore);
			onlineStore.element.hidden = true;
			this.storePage.append(onlineStore.element);
		}
		if (actions.profile) { this.profile = this._register(new LaunchpadProfile(t, actions.profile, actions.profile.readNotice, this.picker)); }
		const community = element('div', 'lp-community'); community.append(icon('organization'), element('h1', '', t('Community', '社区')), element('p', '', t('Coming soon', '暂未开放')));
		for (const [id, page] of [['store', this.storePage], ['library', this.library.element], ['community', community], ['profile', this.profile?.element], ['chats', this.chats?.element], ['workflows', this.workflows?.element]] as const) {
			if (!page) { continue; }
			page.id = `lp-page-${id}`; page.setAttribute('role', 'tabpanel'); page.setAttribute('aria-labelledby', `lp-tab-${id}`); this.panels.append(page);
		}
		const foot = element('footer', 'lp-statusbar'); const openLabel = t('Open project…', '打开项目…');
		const open = button('', 'folder-opened', () => this.openOptions(open), 'lp-status-open');
		open.append(element('span', '', openLabel)); open.title = openLabel; open.setAttribute('aria-label', openLabel);
		this.latestNotice = button('', 'bell', () => {
			const notice = this.state?.inbox?.latestNotice;
			if (notice?.conversation) { actions.profile?.inbox(notice.conversation, notice.title); }
		}, 'lp-latest-notice');
		this.latestNotice.hidden = true;
		this.latestNotice.append(this.noticeContent);
		if (release) { foot.append(this._register(new StudioLaunchpadUpdate(t, release)).element); }
		foot.append(open, this.latestNotice); this.drop.append(icon('folder-opened'), t('Drop folders to import projects', '松开以导入项目文件夹')); this.drop.hidden = true;
		this.element.append(chrome, navigation, this.panels, foot, this.drop, this.picker.dialog); this.select(this.active);
	}

	select(id: Tab, projectUri?: string): void {
		if (id !== 'library') { this.library.closeBotModal(); }
		this.active = id;
		for (const b of this.tabs.querySelectorAll('button')) { const selected = b.dataset.tab === id; b.setAttribute('aria-selected', String(selected)); b.tabIndex = selected ? 0 : -1; }
		for (const page of Array.from(this.panels.children) as HTMLElement[]) { page.hidden = page.id !== `lp-page-${id}`; }
		if (this.state) { this.update(this.state); }
		if (id === 'library') { this.library.show(projectUri); }
		if (id === 'store') { this.store.showCatalog(false); }
		this.updateLibraryVisibility();
	}

	private fileOptions(): LaunchpadOption[] { return [{ label: this.t('Open folder…', '打开文件夹…'), glyph: 'folder-opened', run: this.actions.open }, { label: this.t('Open workspace…', '打开工作区…'), glyph: 'project', run: this.actions.workspace }]; }
	private openOptions(origin: HTMLElement): void {
		this.search.close();
		this.picker.choices(this.t('Open project…', '打开项目…'), this.fileOptions(), origin);
	}
	shortcut(event: KeyboardEvent): void {
		if (this.element.hidden || this.library.hasBotModal || this.picker.dialog.open || event.defaultPrevented || event.isComposing || event.altKey || !(event.target instanceof Node)) { return; }
		// The native search widget is a sibling of the Launchpad, not a child.
		if (!this.search.isOpen && !this.element.contains(event.target) && event.target !== document.body) { return; }
		const key = event.key.toLowerCase(); if (key !== 'f1' && (!(event.ctrlKey || event.metaKey) || !['p', 'f', 'o'].includes(key) || (event.shiftKey && key !== 'p'))) { return; }
		event.preventDefault(); event.stopImmediatePropagation(); if (key === 'o') { this.openOptions(this.commandCenter); } else { this.search.show(key === 'f1' || event.shiftKey); }
	}
	get canDropProject(): boolean { return !this.element.hidden && !this.state?.libraryLoading && !this.state?.libraryPreview && !this.picker.dialog.open && !this.search.isOpen && !this.library.hasBotModal; }
	setProjectDropActive(active: boolean): void { this.drop.hidden = !active; }
	setVisible(visible: boolean): void {
		if (!visible) { this.library.closeBotModal(); }
		this.element.hidden = !visible;
		this.drop.hidden = true;
		this.updateLibraryVisibility();
		this.updateStoreVisibility();
	}
	private updateLibraryVisibility(): void {
		this.library.setVisible(this.active === 'library' && !this.element.hidden && !this.element.ownerDocument.hidden);
		if (this.state) {
			const visible = !this.element.hidden && !this.element.ownerDocument.hidden;
			this.chats?.update(this.state, visible && this.active === 'chats');
			this.workflows?.update(this.state, visible && this.active === 'workflows');
		}
	}
	private updateStoreVisibility(): void {
		const online = !!this.state?.platform;
		const visible = this.active === 'store' && !this.element.hidden && !!this.state;
		this.store.element.hidden = online;
		if (this.onlineStore) {
			this.onlineStore.element.hidden = !online;
			this.onlineStore.setVisible(visible && online);
		}
		this.store.update(visible && !online);
	}
	setInboxActionBusy(action: InboxAction, busy: boolean): void { this.profile?.setInboxActionBusy(action, busy); }
	focusSettings(): void { this.settingsButton.focus({ preventScroll: true }); }
	closePicker(): void { this.search.close(); this.picker.close(); }
	closeBotModal(): void { this.library.closeBotModal(); }
	projectTransfer(p: ProjectTransfer, reveal: boolean): void {
		if (this.state?.account?.scopeKey && p.scope !== this.state.account.scopeKey) { return; }
		if (reveal) { this.showImportedProjects(); }
		this.library.transfers.update(p);
	}
	refreshLibraryActivity(): void {
		if (this.active === 'chats') { void this.chats?.refresh(); }
		if (this.active === 'workflows') { void this.workflows?.refresh(); }
		if (this.active === 'library' && !this.element.hidden && !document.hidden) { void this.library.refreshActivity(); }
	}
	refreshSocial(): void { this.profile?.refresh(); }
	refreshDirectory(): void { this.profile?.refreshDirectory(); }
	showSocial(section: 'activity' | 'people' | 'favorites'): void { if (this.profile) { this.select('profile'); this.profile.select(section); } }
	showImportedProjects(singleUri?: string): void { this.library.resetFilters(); this.select('library', singleUri); }

	private remoteOwner(): string | undefined {
		return this.state?.platform && this.state.account?.signedIn ? this.state.account.workspaceOwner : undefined;
	}

	private async refreshRemoteProjects(): Promise<void> {
		const owner = this.remoteOwner();
		if (!owner) { return; }
		const revision = ++this.remoteRevision;
		const result = await this.commands.executeCommand<{ owner: string; projects: LaunchpadProject[] }>('studio.internalListRemoteLibraryProjects').catch(() => undefined);
		if (this._store.isDisposed || revision !== this.remoteRevision || owner !== this.remoteOwner()) { return; }
		this.remotePending = false;
		if (result?.owner !== owner) { this.updateLibrary(); return; }
		this.remoteProjects = result.projects;
		this.actions.rememberRemoteProjects?.(owner, result.projects);
		this.updateLibrary();
		this.search.update();
	}

	private async importRemoteProject(): Promise<void> {
		try {
			const owner = await this.commands.executeCommand<string>('studio.internalImportRemoteLibraryProject');
			if (!owner || owner !== this.remoteOwner() || this._store.isDisposed) { return; }
			await this.refreshRemoteProjects();
			if (owner === this.remoteOwner() && !this._store.isDisposed) { this.showImportedProjects(); }
		} catch (error) { this.notifications.error(error instanceof Error ? error : String(error)); }
	}

	private runRemoteAction(command: string, project: LaunchpadProject, refresh = false): void {
		const owner = this.remoteOwner();
		if (!owner) { return; }
		void this.commands.executeCommand(command, project.uri, owner).then(async () => {
			if (refresh && owner === this.remoteOwner()) { await this.refreshRemoteProjects(); }
		}, error => this.notifications.error(error));
	}

	private updateLibrary(): void {
		const state = this.state;
		if (!state) { return; }
		const restoringRemote = this.remotePending || !this.remoteOwner() && (state.libraryPreview || state.account?.status === 'checking');
		this.library.update([...state.recent, ...this.remoteProjects], state.windows, state.canCreate, state.platform && state.account?.signedIn ? state.account.scopeKey ?? 'signed-in' : '',
			state.libraryCategory, state.builtinProjects, state.libraryLoading, state.libraryPreview, state.account?.workspaceOwner, state.libraryAppearance,
			restoringRemote ? state.libraryAppearance?.remoteRows : undefined);
	}

	update(state: LaunchpadState): void {
		const previousOwner = this.remoteOwner();
		const previous = this.state; this.state = state;
		if (previousOwner !== this.remoteOwner()) {
			++this.remoteRevision;
			this.remoteProjects = [];
			this.remotePending = !!this.remoteOwner();
			if (this.remotePending) { this.remoteRefresh.schedule(0); } else { this.remoteRefresh.cancel(); }
		}
		this.library.transfers.setScope(state.account?.signedIn ? state.account.scopeKey : undefined);
		if (state.libraryLoading || state.libraryPreview) { this.setProjectDropActive(false); }
		this.consoleButton.hidden = !state.platform;
		this.accountButton.hidden = !this.profile && !(this.actions.account && state.platform);
		if (previous?.account?.scopeKey !== state.account?.scopeKey || previous?.account?.workspaceOwner !== state.account?.workspaceOwner || previous?.account?.signedIn !== state.account?.signedIn) { this.closePicker(); }
		const toolbar = state.toolbar ?? { key: state.account?.scopeKey, avatar: state.account, unread: state.notificationUnread };
		const initial = Array.from(toolbar.avatar?.name ?? '')[0] ?? '';
		const src = toolbar.avatar?.avatarUrl;
		if (!this.avatarFace || this.avatarFace.key !== toolbar.key || this.avatarFace.initial !== initial || this.avatarFace.src !== src) {
			this.accountButton.replaceChildren(avatar(initial, src));
			this.avatarFace = { key: toolbar.key, initial, src };
		}
		const notice = state.platform && state.account?.signedIn ? state.inbox?.latestNotice : undefined;
		this.latestNotice.hidden = !notice?.conversation;
		const preview = notice ? `${notice.title}${notice.detail ? `: ${notice.detail}` : ''}` : '';
		if (this.noticeContent.textContent !== preview) { this.noticeContent.textContent = this.latestNotice.title = preview; }
		this.bell.classList.toggle('lp-has-unread', toolbar.unread);
		this.updateLibraryVisibility();
		this.updateLibrary();
		this.updateStoreVisibility();
		this.profile?.update(this.active === 'profile', state.platform, state.account, state.inbox, state.notices, state.notificationUnread, state.dismissedSocialNoticeIds);
		this.picker.update();
		this.search.update();
	}
}
